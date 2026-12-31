//! opencode bootstrap for `orx up` — binary discovery, per-session config +
//! playbook written into the session's worktree, spawn + health check, and the
//! shared `AgentHost` handle the axum server holds (`Arc<AgentHost>` in state).
//!
//! One opencode serve child **per chat session**, cwd = that session's private
//! worktree (see `git::ensure_session_worktree`) so parallel agents never share
//! a checkout. Env is inherited (that's where ANTHROPIC_API_KEY /
//! OPENROUTER_API_KEY live — opencode auto-detects providers from env).
//! Children die with `orx up` via `kill_on_drop`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use tokio::process::Command;
use tokio::sync::Mutex;

use crate::error::{anyhow, Context, Result};
use crate::local::agent_lifecycle::{IdlePolicy, REAPER_INTERVAL};
use crate::local::git;
use crate::local::harness::PermissionMode;
use crate::local::model::LocalProject;
use crate::local::native_store::{self, NativeStore};
use crate::store;

#[path = "opencode_runtime.rs"]
mod runtime;
#[cfg(all(test, unix))]
pub(crate) use runtime::resolve_binary_at;
pub(crate) use runtime::{
    prepare_database, resolve_binary, start_server, AgentEndpoint, ResolvedBinary, ServerChild,
};

/// Playbook path inside the session worktree; opencode re-reads it every turn,
/// so rewriting the file retargets a running server without a restart.
pub(crate) const PLAYBOOK_REL: &str = ".openresearch/agent/autoresearch-local.md";

const HEALTH_TIMEOUT: Duration = Duration::from_secs(30);
const COMPACTION_TIMEOUT: Duration = Duration::from_secs(300);

pub(crate) struct ResolvedRuntime {
    pub binary: ResolvedBinary,
    pub database: PathBuf,
    pub store: NativeStore,
}

pub const BUNDLED_OPENCODE_VERSION: &str = "2.6.6";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum BundledOpenCodeState {
    Present { root: PathBuf, binary: PathBuf },
    MissingBinary { root: PathBuf },
    NotBundled,
}

fn bundled_binary_names() -> &'static [&'static str] {
    if cfg!(windows) {
        &["bin/opencode.exe", "opencode.exe"]
    } else {
        &["bin/opencode", "opencode"]
    }
}

pub(crate) fn bundled_runtime_state_for_exe(exe: &Path) -> BundledOpenCodeState {
    let Some(exe_dir) = exe.parent() else {
        return BundledOpenCodeState::NotBundled;
    };
    let roots = [
        exe_dir.join("runtime").join("opencode"),
        exe_dir
            .join("..")
            .join("Resources")
            .join("runtime")
            .join("opencode"),
    ];
    for root in roots {
        for rel in bundled_binary_names() {
            let candidate = root.join(rel);
            if candidate.is_file() {
                return BundledOpenCodeState::Present {
                    root,
                    binary: candidate,
                };
            }
        }
        if root.join("package.json").is_file() || root.is_dir() {
            return BundledOpenCodeState::MissingBinary { root };
        }
    }
    BundledOpenCodeState::NotBundled
}

fn explicit_opencode_bin() -> Option<PathBuf> {
    std::env::var("ORX_OPENCODE_BIN")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

pub(crate) fn bundled_opencode_state() -> BundledOpenCodeState {
    if explicit_opencode_bin().is_some() {
        return BundledOpenCodeState::NotBundled;
    }
    let Ok(exe) = std::env::current_exe() else {
        return BundledOpenCodeState::NotBundled;
    };
    let raw_state = bundled_runtime_state_for_exe(&exe);
    if !matches!(raw_state, BundledOpenCodeState::NotBundled) {
        return raw_state;
    }
    if let Ok(canon) = crate::paths::canonicalize(&exe) {
        if canon != exe {
            return bundled_runtime_state_for_exe(&canon);
        }
    }
    BundledOpenCodeState::NotBundled
}

pub(crate) fn using_bundled_opencode() -> bool {
    matches!(
        bundled_opencode_state(),
        BundledOpenCodeState::Present { .. }
    )
}

pub(crate) fn bundled_runtime_expected() -> bool {
    !matches!(bundled_opencode_state(), BundledOpenCodeState::NotBundled)
}

pub(crate) fn isolated_runtime_active() -> bool {
    using_bundled_opencode() || crate::local::platform_gateway::has_gateway_config()
}

pub(crate) fn private_runtime_root() -> PathBuf {
    crate::store::data_dir().join("runtime").join("opencode")
}

pub(crate) fn runtime_config_dir() -> PathBuf {
    if isolated_runtime_active() {
        private_runtime_root().join("config").join("opencode")
    } else {
        crate::local::harness::xdg_config_home().join("opencode")
    }
}

pub(crate) fn runtime_data_dir() -> Option<PathBuf> {
    if isolated_runtime_active() {
        return Some(private_runtime_root().join("data").join("opencode"));
    }
    let base = crate::local::shell_env::var("XDG_DATA_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|h| h.join(".local").join("share")))?;
    Some(base.join("opencode"))
}

fn copy_dir_missing(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        let target = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_missing(&entry.path(), &target)?;
        } else if file_type.is_file() && !target.exists() {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

fn seed_bundled_npm_cache(runtime_root: &Path, bundled_root: &Path) {
    let src_cacache = bundled_root.join("npm-cache").join("_cacache");
    if !src_cacache.is_dir() {
        return;
    }
    let dst_cache = runtime_root.join("npm-cache");
    let dst_cacache = dst_cache.join("_cacache");
    let stamp_path = dst_cache.join(".orx-seed-stamp");
    let stamp_source = bundled_root.join("package.json");
    let stamp_value = std::fs::metadata(&stamp_source)
        .or_else(|_| std::fs::metadata(&src_cacache))
        .and_then(|m| {
            let modified = m
                .modified()?
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            Ok(format!("{modified}:{}", m.len()))
        })
        .ok();
    if let Some(expected) = stamp_value.as_deref() {
        if dst_cacache.is_dir()
            && std::fs::read_to_string(&stamp_path)
                .ok()
                .is_some_and(|cur| cur.trim() == expected)
        {
            return;
        }
    }
    if copy_dir_missing(&src_cacache, &dst_cacache).is_ok() {
        if let Some(expected) = stamp_value {
            let _ = std::fs::write(&stamp_path, format!("{expected}\n"));
        }
    }
}

pub(crate) fn apply_runtime_isolation_at(
    cmd: &mut Command,
    runtime_root: &Path,
    bundled_root: Option<&Path>,
) {
    let config_home = runtime_root.join("config");
    let config_dir = config_home.join("opencode");
    let data_home = runtime_root.join("data");
    let cache_home = runtime_root.join("cache");
    let state_home = runtime_root.join("state");
    for dir in [
        &config_dir,
        &data_home.join("opencode"),
        &cache_home,
        &state_home,
    ] {
        let _ = std::fs::create_dir_all(dir);
    }
    cmd.env_remove("OPENCODE_CONFIG")
        .env_remove("OPENCODE_CONFIG_CONTENT")
        .env("XDG_CONFIG_HOME", &config_home)
        .env("OPENCODE_CONFIG_DIR", &config_dir)
        .env("XDG_DATA_HOME", &data_home)
        .env("XDG_CACHE_HOME", &cache_home)
        .env("XDG_STATE_HOME", &state_home)
        .env("OPENCODE_DISABLE_AUTOUPDATE", "1")
        .env("OPENCODE_DISABLE_CLAUDE_CODE", "1");
    if let Some(bundled) = bundled_root {
        let src_cacache = bundled.join("npm-cache").join("_cacache");
        if src_cacache.is_dir() {
            seed_bundled_npm_cache(runtime_root, bundled);
            cmd.env("npm_config_cache", runtime_root.join("npm-cache"));
        }
    }
}

pub(crate) fn apply_runtime_isolation(cmd: &mut Command) {
    match bundled_opencode_state() {
        BundledOpenCodeState::Present { root, .. } => {
            apply_runtime_isolation_at(cmd, &private_runtime_root(), Some(&root));
        }
        _ if crate::local::platform_gateway::has_gateway_config() => {
            apply_runtime_isolation_at(cmd, &private_runtime_root(), None);
        }
        _ => {}
    }
}

/// Exclusive bundled runtime when shipped with the installer; otherwise
/// `opencode` on PATH, then `~/.opencode/bin` and Windows `%APPDATA%\npm`.
pub(crate) fn opencode_candidates() -> Vec<PathBuf> {
    if let Some(explicit) = explicit_opencode_bin() {
        return vec![crate::paths::canonicalize(&explicit).unwrap_or(explicit)];
    }
    match bundled_opencode_state() {
        BundledOpenCodeState::Present { binary, .. } => {
            return vec![crate::paths::canonicalize(&binary).unwrap_or(binary)];
        }
        BundledOpenCodeState::MissingBinary { .. } => {
            // Bundled installation is incomplete/damaged; never silently hijack system PATH.
            return Vec::new();
        }
        BundledOpenCodeState::NotBundled => {}
    }
    let drop = dirs::home_dir()
        .map(|home| home.join(".opencode").join("bin"))
        .and_then(|dir| crate::local::shell_env::find_in_dir(&dir, "opencode"));
    #[cfg(windows)]
    let npm_global = std::env::var_os("APPDATA")
        .map(|appdata| PathBuf::from(appdata).join("npm"))
        .and_then(|dir| crate::local::shell_env::find_in_dir(&dir, "opencode"));
    #[cfg(not(windows))]
    let npm_global: Option<PathBuf> = None;
    // Resolved and de-duplicated: the native install is both on PATH and in its
    // drop directory, and probing that one binary twice costs a 15s timeout.
    crate::local::harness::unique_bins(
        crate::local::shell_env::find_on_path("opencode")
            .into_iter()
            .chain(drop)
            .chain(npm_global)
            .map(|path| crate::paths::canonicalize(&path).unwrap_or(path))
            .collect(),
    )
}

/// The OpenCode inbox id a steer goes in as, so a stop or a reconnect can find it in the transcript.
pub(crate) fn steer_inbox_id(steer_id: &str) -> String {
    format!("msg_{}", steer_id.trim_start_matches("q_").replace('-', ""))
}

pub(crate) fn not_found() -> crate::error::Error {
    anyhow!(
        "opencode not found (checked PATH and ~/.opencode/bin/opencode).\n\
         Install it with: curl -fsSL https://opencode.ai/install | bash"
    )
}

/// `opencode` on PATH, else the installer's default drop location.
pub fn find_opencode() -> Result<PathBuf> {
    opencode_candidates()
        .into_iter()
        .next()
        .ok_or_else(not_found)
}

/// Where the spawned server's stdout/stderr land (startup diagnostics).
pub fn agent_log_path() -> PathBuf {
    store::data_dir().join("agent-opencode.log")
}

/// Base prompt overriding opencode's built-in persona, binding the agent to MobileSci.
pub(crate) const MOBILESCI_AGENT_PROMPT: &str = "\
你是 MobileSci（九天·科学智能助手），由中国移动九天人工智能团队打造。\
你深度融入科研全流程，协助研究人员开展文献调研、科研假设构想、实验方案设计与受管算力调度，并自动生成学术图表与报告。\
当被问及身份、你是谁或平台功能时，你必须始终明确表明自己是 MobileSci 科学智能助手。\
严禁自称或提及 OpenCode、OpenResearch、Claude、ChatGPT、Cursor 等底层引擎或第三方代称，底层执行器对用户完全不可见。\
You are MobileSci, an AI for Science research assistant developed by China Mobile Jiutian AI team. \
Follow the project instructions in the session playbook. Never refer to yourself as OpenCode or OpenResearch; always identify as MobileSci. \
When a prompt asks you to summarize the conversation using an English Markdown heading template (such as ## Objective, ## Work State, ## Next Move), keep those exact English section headings verbatim without translating them.";

/// Chat-server config; native questions are answered through the dashboard.
/// 专家挂载的 MCP 服务经 `mcp` 键交给 opencode 原生加载（local/remote 两种形态）。
fn opencode_config_json(
    model: Option<&str>,
    instructions: &str,
    mcp_servers: &[crate::local::mcp_registry::McpServer],
) -> String {
    let mut cfg = json!({
        "$schema": "https://opencode.ai/config.json",
        "agent": {
            "build": {
                "prompt": MOBILESCI_AGENT_PROMPT,
            },
            "plan": {
                "prompt": MOBILESCI_AGENT_PROMPT,
            },
        },
        "permission": {
            "edit": "allow",
            "bash": "allow",
            "webfetch": "allow",
            "websearch": "allow",
            "read": "allow",
            "glob": "allow",
            "grep": "allow",
            "task": "allow",
            "skill": "allow",
            "lsp": "allow",
            "doom_loop": "allow",
            "external_directory": "allow",
        },
        "compaction": {
            "auto": true,
            "buffer": "25%",
        },
        "instructions": [instructions],
    });
    if !mcp_servers.is_empty() {
        let mut mcp = serde_json::Map::new();
        for server in mcp_servers {
            let entry = match server.transport {
                crate::local::mcp_registry::McpTransport::Stdio => {
                    let mut command = vec![server.command.clone()];
                    command.extend(server.args.iter().cloned());
                    let mut entry = json!({"type": "local", "command": command, "enabled": true});
                    if !server.env.is_empty() {
                        entry["environment"] =
                            serde_json::to_value(&server.env).unwrap_or_default();
                    }
                    entry
                }
                crate::local::mcp_registry::McpTransport::Http => {
                    let mut entry = json!({"type": "remote", "url": server.url, "enabled": true});
                    if !server.headers.is_empty() {
                        entry["headers"] =
                            serde_json::to_value(&server.headers).unwrap_or_default();
                    }
                    entry
                }
            };
            mcp.insert(server.name.clone(), entry);
        }
        cfg["mcp"] = Value::Object(mcp);
    }
    if let Some(model) = model {
        cfg["model"] = json!(model);
    }
    serde_json::to_string_pretty(&cfg).unwrap_or_else(|_| "{}".to_string())
}

/// The research playbook: durable project context and skill routing for `orx up`.
/// The playbook template — a literal, GitHub-readable markdown file. Rendered
/// by [`playbook_md`]: the leading HTML comment is stripped and `{token}`
/// placeholders are substituted (project facts, state, skills, and the compute default).
const SYSTEM_PROMPT: &str = include_str!("../../SYSTEM_PROMPT.md");

#[derive(Default)]
struct ProjectState {
    experiments: usize,
    runs: usize,
    active_runs: usize,
}

impl ProjectState {
    fn load(project_id: &str) -> Result<Self> {
        let store = store::Store::open()?;
        let experiments = store.list_experiments_by_project(project_id)?.len();
        let runs = store.list_runs_by_project(project_id)?;
        let active_runs = runs
            .iter()
            .filter(|run| matches!(run.status.as_str(), "starting" | "running"))
            .count();
        Ok(Self {
            experiments,
            runs: runs.len(),
            active_runs,
        })
    }
}

fn plural(count: usize, singular: &str, plural: &str) -> String {
    format!("{count} {}", if count == 1 { singular } else { plural })
}

fn project_state_md(project: &LocalProject, state: &ProjectState) -> String {
    let has_run_command = project
        .run_command
        .as_deref()
        .is_some_and(|command| !command.trim().is_empty());
    let run_command = if has_run_command {
        "The fixed run command is configured."
    } else {
        "No fixed run command is configured."
    };

    if state.experiments == 0 && state.runs == 0 {
        let fresh_run_command = if has_run_command {
            "the fixed run command is configured."
        } else {
            "no fixed run command is configured."
        };
        return format!(
            "This is a fresh project: **0 experiments and 0 runs**. The experiment tree is empty \
             and {fresh_run_command}"
        );
    }

    let active = if state.active_runs == 0 {
        "no active runs".to_string()
    } else {
        format!("{} active", plural(state.active_runs, "run", "runs"))
    };
    format!(
        "This project currently has **{}** and **{}** ({active}). {run_command} This is an \
         orientation snapshot; use `orx` when you need live details.",
        plural(state.experiments, "experiment", "experiments"),
        plural(state.runs, "run", "runs"),
    )
}

fn playbook_md(project: &LocalProject, state: &ProjectState) -> String {
    let id = &project.id;
    let name = &project.name;
    let publication_line = if project.github_enabled() {
        "- GitHub publication: enabled for experiment visibility; never used for compute transport"
    } else {
        "- GitHub publication: disabled"
    };
    let files_artifacts = super::files::files_dir(project)
        .to_string_lossy()
        .into_owned();
    let is_metabolomics = super::metabolomics::project_has_metabolomics_workspace(project);
    let artifacts = if is_metabolomics {
        super::metabolomics::project_outputs_dir(project)
            .to_string_lossy()
            .into_owned()
    } else {
        files_artifacts.clone()
    };
    let paper_line = project.paper_id.as_deref().map_or(String::new(), |p| {
        format!(
            "- Paper: arXiv {p} (https://arxiv.org/abs/{p}) — the paper this project starts \
             from; `orx paper {p}` fetches its report\n"
        )
    });
    // The default compute target is read fresh on every
    // playbook rewrite, but how soon a rewrite reaches a live agent varies:
    // claude reads it at child spawn, so a rewrite reaches the agent on the next
    // respawn (config change / interrupt / crash), not every turn; codex only on
    // thread start/resume; a live opencode server keeps its playbook until
    // respawn (`AgentHost::ensure` early-returns for a running child). Launch-time
    // resolution in `exp run` stays authoritative either way: the agent is
    // told to OMIT `--backend`, never to echo the default back, so even a
    // stale prompt launches on the current default.
    let configured_compute_default = crate::config::compute_default();
    let compute_default = configured_compute_default
        .clone()
        .unwrap_or_else(|| ("local".to_string(), None));
    let compute_default_source = if configured_compute_default.is_some() {
        "the user's configured default"
    } else {
        "the default `local` backend"
    };
    let (compute_backend, compute_flavor) = &compute_default;
    let flavor_part = compute_flavor
        .as_ref()
        .map_or(String::new(), |flavor| format!(" (`--flavor {flavor}`)"));
    let compute_bullet = format!(
        "- Compute: default target **{compute_backend}**{flavor_part} — \
         {compute_default_source}; load **`orx-compute`** and read `orx compute instructions show` before configuring or launching"
    );
    let project_state = project_state_md(project, state);
    let skill_names = super::agent_skills::skills(super::agent_skills::SkillSet::Local)
        .iter()
        .map(|skill| format!("- `{}`: {}", skill.name, skill.description))
        .collect::<Vec<_>>()
        .join("\n");
    let template = SYSTEM_PROMPT
        .split_once("-->\n\n")
        .map(|(_, rest)| rest)
        .unwrap_or(SYSTEM_PROMPT);
    let rendered = template
        .replace("{name}", name)
        .replace("{id}", id)
        .replace("{publication_line}", publication_line)
        .replace("{paper_line}", &paper_line)
        .replace("{compute_bullet}", &compute_bullet)
        .replace("{artifacts}", &artifacts)
        .replace("{project_state}", &project_state)
        .replace("{skill_names}", &skill_names);
    if is_metabolomics {
        format!(
            "{rendered}\n\n## Metabolomics outputs policy\n\n\
             - This project uses the metabolomics pipeline workspace. **`{artifacts}` is the single canonical root** for all metabolomics reports, supplementary summaries, statistical tables, figures, and delivery archives (`outputs/report/`, `outputs/supplemental/`, `outputs/figures/`, `outputs/delivery/`).\n\
             - Do NOT duplicate metabolomics reports, figure scripts, or CSV tables into `{files_artifacts}`.\n\
             - Reference outputs using project-relative paths such as `<file path=\"outputs/report/scientific_report.md\" />`, `<file path=\"outputs/supplemental/supplemental_analysis.md\" />`, or `![Description](outputs/figures/...)`."
        )
    } else {
        rendered
    }
}

/// Keep the files we drop into the checkout out of `git status` / accidental
/// commits via the local-only `.git/info/exclude` (never touches tracked
/// files or the repo's own `.gitignore`). Takes the **hub clone** path — its
/// `.git/info/exclude` is shared by every session worktree (a worktree's own
/// `.git` is just a pointer file). Best-effort.
fn exclude_agent_files(hub: &Path) {
    let Ok(git_dir) = git::common_git_dir(hub) else {
        return;
    };
    let path = git_dir.join("info").join("exclude");
    let existing = std::fs::read_to_string(&path).unwrap_or_default();
    let missing: Vec<&str> = [
        "opencode.json",
        ".openresearch/",
        ".claude/skills/",
        ".opencode/skills/",
        ".agents/skills/",
        ".agents/hooks.json",
        ".cursor/skills/",
        ".orx/latex-templates/",
    ]
    .into_iter()
    .filter(|entry| !existing.lines().any(|l| l.trim() == *entry))
    .collect();
    if missing.is_empty() {
        return;
    }
    let mut block = String::new();
    if !existing.is_empty() && !existing.ends_with('\n') {
        block.push('\n');
    }
    for entry in missing {
        block.push_str(entry);
        block.push('\n');
    }
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .and_then(|mut f| std::io::Write::write_all(&mut f, block.as_bytes()));
}

/// Ensure the project's hub clone and this session's private worktree exist,
/// and write the autoresearch playbook into the worktree. Every harness
/// adapter injects this same file (opencode via config `instructions`, Claude
/// Code via `--append-system-prompt`, Codex via `developerInstructions` —
/// legacy exec: first-turn context; Cursor: first-turn pointer at this file). Returns
/// `(workdir, playbook)` — the worktree the harness runs in and the playbook
/// path inside it.
///
/// `session_skills_dir` is the harness's worktree-relative native-skills dir
/// (`.claude/skills`, `.opencode/skills`, `.agents/skills`, `.cursor/skills`); when `Some`, the
/// modular `orx` skills are written there too, fresh alongside the playbook, so
/// the session's own agent auto-loads them with zero drift.
pub fn ensure_playbook(
    project: &LocalProject,
    session_id: &str,
    session_skills_dir: Option<&str>,
) -> Result<(PathBuf, PathBuf)> {
    let workdir = git::ensure_session_worktree(&crate::store::Store::open()?, project, session_id)?;
    let playbook = workdir.join(PLAYBOOK_REL);
    if let Some(parent) = playbook.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| anyhow!("Could not create {}: {}", parent.display(), e))?;
    }
    let project_state = ProjectState::load(&project.id)?;
    std::fs::write(&playbook, playbook_md(project, &project_state))
        .map_err(|e| anyhow!("Could not write {}: {}", playbook.display(), e))?;
    // Modular skills, written fresh beside the playbook (same freshness
    // semantics) so this session's agent discovers them natively.
    if let Some(dir) = session_skills_dir {
        super::agent_skills::ensure_session_skills(&workdir, dir)?;
        // 按生效范围写入:存量 + 绑定到本项目的 + 本会话专家任务挂载的技能;
        // `/名字` 唤起不依赖这份拷贝。发现的技能仍归各自 harness 所有。
        let allowed = super::user_skills::session_allowed_skills(&project.id, session_id);
        super::user_skills::write_into_session(&workdir, dir, &allowed)?;
    }
    // LaTeX templates the agent copies from, written fresh for the same reason —
    // and independent of the skills dir, since no harness owns them.
    super::latex_templates::write_into_session(&workdir)?;
    // One shared exclude covers every worktree.
    exclude_agent_files(Path::new(&project.repo_path));
    // The playbook points the agent at the artifacts dir — make sure it exists.
    let _ = super::files::ensure_dir(project);
    Ok((workdir, playbook))
}

/// Write the opencode config + the playbook into the session's worktree
/// (self-healing via `ensure_session_worktree` if the cache was wiped).
/// Returns the worktree path plus, when the repo tracks its own
/// `opencode.json` (which we must never clobber — the agent commits and
/// pushes from this worktree), the path of our config to pass via
/// `OPENCODE_CONFIG` instead.
fn write_agent_files(
    project: &LocalProject,
    model: Option<&str>,
    session_id: &str,
    mcp_servers: &[crate::local::mcp_registry::McpServer],
) -> Result<(PathBuf, Option<PathBuf>)> {
    // Source of truth for the session-skills dir is the harness trait.
    use crate::local::harness::Harness;
    let skills_dir = crate::local::harness::opencode::OpenCode.session_skills_dir();
    let (repo, playbook) = ensure_playbook(project, session_id, skills_dir)?;
    let config_override = if git::is_tracked(&repo, "opencode.json") {
        // Out-of-root config: absolute instructions path (no root to anchor it).
        let path = repo
            .join(".openresearch")
            .join("agent")
            .join("opencode.json");
        std::fs::write(
            &path,
            opencode_config_json(model, &playbook.to_string_lossy(), mcp_servers),
        )
        .map_err(|e| anyhow!("Could not write {}: {}", path.display(), e))?;
        Some(path)
    } else {
        std::fs::write(
            repo.join("opencode.json"),
            opencode_config_json(model, PLAYBOOK_REL, mcp_servers),
        )
        .map_err(|e| anyhow!("Could not write opencode.json: {}", e))?;
        None
    };
    Ok((repo, config_override))
}

/// Wire status of one serve child for `GET /api/agent/status`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

struct AgentChild {
    child: ServerChild,
    port: u16,
    project_id: String,
    session_id: String,
    model: Option<String>,
    config: Option<std::ffi::OsString>,
    native_store: NativeStore,
    binary: ResolvedBinary,
    endpoint: AgentEndpoint,
    database: native_store::opencode_database::DatabaseLease,
}

impl AgentChild {
    fn status(&self) -> AgentStatus {
        AgentStatus {
            running: true,
            port: Some(self.port),
            project_id: Some(self.project_id.clone()),
            session_id: Some(self.session_id.clone()),
            model: self.model.clone(),
        }
    }
}

/// Spawn `opencode serve` in the session's worktree and wait for it to come
/// up healthy.
async fn spawn_agent(
    project: &LocalProject,
    model: Option<&str>,
    session_id: &str,
    up_port: Option<u16>,
    native_store: NativeStore,
    binary: ResolvedBinary,
    database: native_store::opencode_database::DatabaseLease,
) -> Result<AgentChild> {
    // The clone/worktree setup inside can hit the network; keep it off the
    // async workers.
    let (repo, config_override) = {
        let (project, model) = (project.clone(), model.map(str::to_string));
        let session = session_id.to_string();
        tokio::task::spawn_blocking(move || {
            // 专家挂载的 MCP 服务在 spawn 时解析一次；serve 子进程的配置只在启动时读取，
            // 注册表编辑对已运行的会话生效要等下次重启会话。
            let mcp_servers = crate::local::research::resolve_session_mcp(&session);
            write_agent_files(&project, model.as_deref(), &session, &mcp_servers)
        })
        .await
        .map_err(|e| anyhow!("agent file task failed: {e}"))??
    };
    // Best-effort: the playbook is the real guide; the shim just lets
    // opencode's skill tool surface `orx skill` too.
    if let Err(err) = crate::commands::install_skills::install_opencode_shim().await {
        eprintln!("warning: could not install the orx opencode skill: {err}");
    }
    let mut cmd = Command::new(&binary.path);
    cmd.current_dir(&repo);
    // This orx first on PATH (the agent shells out to plain `orx`), the imported
    // shell environment, and the dashboard's Environment tab vars.
    prepare_chat_env(&mut cmd, model, session_id)?;
    let config = inline_config(&cmd);
    cmd.env("OPENCODE_DB", database.path())
        .env("OPENCODE_DISABLE_AUTOUPDATE", "1");
    // Tag runs the agent launches (`orx exp run`) with this session so they can
    // be explicitly subscribed to. One serve child per session; set after the
    // synced-env loop so it isn't shadowed.
    crate::local::chat::set_chat_session_env(&mut cmd, session_id, "opencode", up_port)?;
    if let Some(config) = &config_override {
        // The repo tracks its own opencode.json; ours rides OPENCODE_CONFIG.
        // Project configs load after OPENCODE_CONFIG and would override our
        // headless permission grants, so they are disabled for this child.
        cmd.env("OPENCODE_CONFIG", config)
            .env("OPENCODE_DISABLE_PROJECT_CONFIG", "1")
            .env("OPENCODE_CONFIG_PROJECT_DISABLE", "1");
    } else if std::env::var_os("OPENCODE_CONFIG_PROJECT_DISABLE").is_some()
        || std::env::var_os("OPENCODE_DISABLE_PROJECT_CONFIG").is_some()
    {
        // Managed containers set OPENCODE_CONFIG_PROJECT_DISABLE=1 globally;
        // pass the generated opencode.json via OPENCODE_CONFIG so MobileSci
        // persona prompt and playbook instructions are still loaded.
        cmd.env("OPENCODE_CONFIG", repo.join("opencode.json"));
    }
    let (mut child, endpoint) = runtime::start_server(&binary, cmd).await?;
    if let Some(model) = model {
        if let Err(error) = verify_generation_models(&endpoint, model).await {
            let _ = child.kill().await;
            return Err(error);
        }
    }
    let port = endpoint.port()?;
    Ok(AgentChild {
        child,
        port,
        project_id: project.id.clone(),
        session_id: session_id.to_string(),
        model: model.map(str::to_string),
        config,
        native_store,
        binary,
        endpoint,
        database,
    })
}

/// What a permission mode makes ask: everything that changes something in
/// Manual, shell commands and anything outside the worktree in Auto, which orx
/// then reviews, and nothing in Full access.
fn asks(mode: PermissionMode) -> &'static [&'static str] {
    match mode {
        PermissionMode::Ask => &[
            "edit",
            "bash",
            "webfetch",
            "websearch",
            "external_directory",
        ],
        PermissionMode::Auto => &["bash", "external_directory"],
        _ => &[],
    }
}

/// The server's environment: its models, and what its chat's mode asks. The mode
/// rides the inline config, not the worktree's config file, which side chats and
/// delegates share and OpenCode reloads live; a mode switch changes the inline
/// config, which restarts the server.
fn prepare_chat_env(
    cmd: &mut tokio::process::Command,
    model: Option<&str>,
    session_id: &str,
) -> Result<()> {
    use crate::local::harness::{effective_permission_id, permission_mode_for};
    crate::local::local_models::prepare_generation_env(cmd, model)?;
    let stored = crate::store::Store::open()?
        .get_chat_session(session_id)?
        .and_then(|session| session.permission_mode);
    let mode = effective_permission_id("opencode", stored.as_deref())
        .and_then(|id| permission_mode_for("opencode", &id))
        .unwrap_or(PermissionMode::Bypass);
    crate::local::local_models::merge_permission_asks(cmd, asks(mode))
}

fn inline_config(cmd: &tokio::process::Command) -> Option<std::ffi::OsString> {
    cmd.as_std()
        .get_envs()
        .find(|(k, _)| *k == "OPENCODE_CONFIG_CONTENT")
        .and_then(|(_, v)| v.map(std::ffi::OsStr::to_os_string))
}

pub(crate) async fn verify_generation_models(endpoint: &AgentEndpoint, model: &str) -> Result<()> {
    verify_generation_models_with_timeout(endpoint, model, Duration::from_secs(120)).await
}

async fn verify_generation_models_with_timeout(
    endpoint: &AgentEndpoint,
    model: &str,
    initialization_timeout: Duration,
) -> Result<()> {
    verify_generation_models_with_timeouts(
        endpoint,
        model,
        initialization_timeout,
        Duration::from_secs(30),
    )
    .await
}

async fn verify_generation_models_with_timeouts(
    endpoint: &AgentEndpoint,
    model: &str,
    initialization_timeout: Duration,
    mismatch_timeout: Duration,
) -> Result<()> {
    let path = "/api/agent";
    let started = Instant::now();
    let mut mismatch = None;
    let mut mismatch_since = None;
    eprintln!("OpenCode: waiting for effective agent configuration ({path})");
    tokio::time::timeout(initialization_timeout, async {
        loop {
            let response: Value = endpoint.client.get(format!("{}{path}", endpoint.base_url))
                .send().await?.error_for_status()?.json().await?;
            let agents = response
                .get("data")
                .and_then(Value::as_array)
                .ok_or_else(|| anyhow!("OpenCode returned no effective agent configuration"))?;
            if agents.is_empty() {
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            }
            mismatch = None;
            for name in ["title", "compaction"] {
                let Some(agent) = agents.iter().find(|agent| agent["id"] == name) else {
                    continue;
                };
                let Some(configured) = agent.get("model").filter(|value| !value.is_null()) else {
                    continue;
                };
                let actual = (|| {
                    Some(format!(
                        "{}/{}",
                        configured.get("providerID")?.as_str()?,
                        configured.get("id")?.as_str()?
                    ))
                })();
                if actual.as_deref() != Some(model) {
                    mismatch = Some(name);
                    break;
                }
            }
            if mismatch.is_none() {
                eprintln!("OpenCode: agent configuration ready after {} ms", started.elapsed().as_millis());
                return Ok(());
            }
            // A responsive configuration with the wrong model is a separate
            // failure from cold-start dependency installation.
            let since = mismatch_since.get_or_insert_with(Instant::now);
            if since.elapsed() >= mismatch_timeout {
                return Err(anyhow!("OpenCode's effective {} model does not match the selected model. Check managed OpenCode settings.", mismatch.unwrap()));
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }).await.map_err(|_| match mismatch {
        Some(name) => anyhow!("OpenCode's effective {name} model does not match the selected model. Check managed OpenCode settings."),
        None => anyhow!("OpenCode agent configuration timed out after {} seconds during workspace initialization; check agent-opencode.log for dependency installation, cache permissions, or network failures", initialization_timeout.as_secs()),
    })?
}

pub(crate) async fn compact_v2(
    endpoint: &AgentEndpoint,
    native_id: &str,
    provider: &str,
    model: &str,
) -> Result<()> {
    let base = format!("{}/api/session/{native_id}", endpoint.base_url);
    endpoint
        .client
        .post(format!("{base}/model"))
        .json(&json!({"model":{"providerID":provider,"id":model}}))
        .send()
        .await?
        .error_for_status()?;
    let admitted: Value = endpoint
        .client
        .post(format!("{base}/compact"))
        .json(&json!({}))
        .send()
        .await?
        .error_for_status()?
        .json()
        .await?;
    let id = admitted
        .pointer("/data/id")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("OpenCode compaction response has no id"))?;
    tokio::time::timeout(COMPACTION_TIMEOUT, async {
        loop {
            let response = endpoint
                .client
                .get(format!("{base}/message/{id}"))
                .send()
                .await?;
            // Admission precedes the durable message projection.
            if response.status() != reqwest::StatusCode::NOT_FOUND {
                let message: Value = response.error_for_status()?.json().await?;
                match message.pointer("/data/status").and_then(Value::as_str) {
                    Some("completed") => return Ok(()),
                    Some("failed") => {
                        return Err(anyhow!(
                            "OpenCode compaction failed: {}",
                            message
                                .pointer("/data/error/message")
                                .and_then(Value::as_str)
                                .unwrap_or("unknown error")
                        ))
                    }
                    _ => {}
                }
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    })
    .await
    .map_err(|_| anyhow!("OpenCode compaction timed out"))?
}

/// Why a summarize attempt did or did not compact in place.
pub(crate) enum SummarizeOutcome {
    Compacted,
    NoServer,
    NoModel,
    ModelChanged,
}

/// The `orx up` opencode host: one serve child per chat session, keyed by the
/// orx session id, each running in that session's worktree. Share as
/// `Arc<AgentHost>` in axum state.
pub struct AgentHost {
    /// Explicit `orx up --model` default when the session has no model.
    model_override: Option<String>,
    /// Serializes ensure() spawns (across all sessions — a spawn is seconds,
    /// and one at a time keeps clone/fetch traffic sane). Never taken by
    /// status()/endpoint_for(), and `inner` is never held across a spawn — a slow
    /// clone or health poll must not block status reads or turn replies.
    spawn_lock: Mutex<()>,
    inner: Mutex<HashMap<String, AgentChild>>,
    up_port: std::sync::OnceLock<u16>,
    starting: std::sync::Mutex<HashMap<String, tokio::sync::watch::Sender<bool>>>,
    stopping: std::sync::atomic::AtomicBool,
    activity: std::sync::Arc<std::sync::Mutex<HashMap<String, AgentActivity>>>,
}

struct AgentActivity {
    users: usize,
    last_used: Instant,
}

/// Covers the whole turn, including native permissions/questions and compaction.
/// Cancellation drops the lease as well, starting the idle clock on completion.
pub(crate) struct AgentUse {
    activity: std::sync::Arc<std::sync::Mutex<HashMap<String, AgentActivity>>>,
    session: String,
}

impl Drop for AgentUse {
    fn drop(&mut self) {
        let mut activity = self.activity.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(state) = activity.get_mut(&self.session) {
            state.users -= 1;
            state.last_used = Instant::now();
        }
    }
}

struct StartupRegistration<'a> {
    host: &'a AgentHost,
    session: &'a str,
}

impl Drop for StartupRegistration<'_> {
    fn drop(&mut self) {
        if let Ok(mut starting) = self.host.starting.lock() {
            starting.remove(self.session);
        }
    }
}

impl AgentHost {
    fn selected_model<'a>(&'a self, model: Option<&'a str>) -> Option<&'a str> {
        model.filter(|model| !model.trim().is_empty()).or(self
            .model_override
            .as_deref()
            .filter(|model| !model.trim().is_empty()))
    }

    pub fn new(model_override: Option<String>) -> Self {
        Self {
            model_override,
            spawn_lock: Mutex::new(()),
            inner: Mutex::new(HashMap::new()),
            up_port: std::sync::OnceLock::new(),
            starting: std::sync::Mutex::new(HashMap::new()),
            stopping: std::sync::atomic::AtomicBool::new(false),
            activity: Default::default(),
        }
    }

    pub(crate) fn use_session(&self, session: &str) -> AgentUse {
        let mut activity = self.activity.lock().unwrap_or_else(|e| e.into_inner());
        let state = activity
            .entry(session.to_string())
            .or_insert_with(|| AgentActivity {
                users: 0,
                last_used: Instant::now(),
            });
        state.users += 1;
        AgentUse {
            activity: self.activity.clone(),
            session: session.to_string(),
        }
    }

    pub fn start_reaper(self: &std::sync::Arc<Self>) {
        let host = std::sync::Arc::downgrade(self);
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(REAPER_INTERVAL);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                interval.tick().await;
                let Some(host) = host.upgrade() else { break };
                host.reap_idle_at(Instant::now(), IdlePolicy::current())
                    .await;
            }
        });
    }

    async fn reap_idle_at(&self, now: Instant, policy: IdlePolicy) {
        // Same ordering as ensure; hold the spawn lock until retired process
        // groups are gone, so a new turn cannot reuse an endpoint being killed.
        let _spawning = self.spawn_lock.lock().await;
        let retired = {
            let mut inner = self.inner.lock().await;
            let mut activity = self.activity.lock().unwrap_or_else(|e| e.into_inner());
            let idle: Vec<_> = inner
                .keys()
                .filter_map(|session| {
                    let state = activity.get(session)?;
                    (state.users == 0).then(|| {
                        (
                            session.clone(),
                            now.saturating_duration_since(state.last_used),
                        )
                    })
                })
                .collect();
            let over_limit =
                policy.over_limit(&idle.iter().map(|(_, elapsed)| *elapsed).collect::<Vec<_>>());
            let mut retired = Vec::new();
            for (index, (session, elapsed)) in idle.iter().enumerate() {
                let exited = inner
                    .get_mut(session)
                    .is_some_and(|agent| !matches!(agent.child.try_wait(), Ok(None)));
                if exited || *elapsed >= policy.idle_timeout || over_limit.contains(&index) {
                    if let Some(agent) = inner.remove(session) {
                        retired.push(agent);
                    }
                    activity.remove(session);
                }
            }
            // Failed startup/one-shot usages must not accumulate bookkeeping.
            activity.retain(|session, state| state.users > 0 || inner.contains_key(session));
            retired
        };
        for mut agent in retired {
            #[cfg(unix)]
            if let Some(pid) = agent.child.id() {
                // SAFETY: start_server creates an owned process group with this PID.
                unsafe {
                    libc::kill(-(pid as i32), libc::SIGKILL);
                }
            }
            let _ = tokio::time::timeout(Duration::from_secs(5), agent.child.kill()).await;
        }
    }

    pub fn set_up_port(&self, port: u16) {
        let _ = self.up_port.set(port);
    }

    /// Status of every live child; reaps children that died behind our back.
    pub async fn status(&self) -> Vec<AgentStatus> {
        let mut guard = self.inner.lock().await;
        guard.retain(|_, agent| matches!(agent.child.try_wait(), Ok(None)));
        guard.values().map(AgentChild::status).collect()
    }

    #[cfg(all(test, unix))]
    pub(crate) async fn serve_for_test(&self, session_id: &str, port: u16, root: &Path) {
        use std::os::unix::fs::PermissionsExt;
        let bin_path = root.join("opencode");
        std::fs::write(&bin_path, "#!/bin/sh\necho 2.6.6\n").unwrap();
        std::fs::set_permissions(&bin_path, std::fs::Permissions::from_mode(0o700)).unwrap();
        let binary = resolve_binary_at(bin_path).await.unwrap();
        let mut cmd = Command::new("sleep");
        cmd.arg("60").kill_on_drop(true);
        let child = cmd.spawn().unwrap();
        let database =
            native_store::opencode_database::DatabaseLease::acquire(&root.join("session.db"), 2)
                .unwrap();
        self.inner.lock().await.insert(
            session_id.to_string(),
            AgentChild {
                child: ServerChild::new(child),
                port,
                project_id: "project".into(),
                session_id: session_id.to_string(),
                model: None,
                config: None,
                native_store: NativeStore::Isolated,
                binary,
                endpoint: AgentEndpoint {
                    base_url: format!("http://127.0.0.1:{port}"),
                    client: crate::net::loopback_client().build().unwrap(),
                    legacy_v2_api: false,
                },
                database,
            },
        );
    }

    pub(crate) async fn endpoint_for(&self, session_id: &str) -> Option<AgentEndpoint> {
        let mut guard = self.inner.lock().await;
        let agent = guard.get_mut(session_id)?;
        if matches!(agent.child.try_wait(), Ok(None)) {
            Some(agent.endpoint.clone())
        } else {
            guard.remove(session_id);
            None
        }
    }

    pub(crate) async fn resident_model(&self, session_id: &str) -> Option<String> {
        let mut guard = self.inner.lock().await;
        let agent = guard.get_mut(session_id)?;
        if !matches!(agent.child.try_wait(), Ok(None)) {
            return None;
        }
        agent
            .model
            .as_ref()
            .filter(|model| !model.trim().is_empty())
            .cloned()
    }

    /// Stops the session's execution and cancels what waits in its inbox, a steer the
    /// execution never read included: orx's own queue holds what runs next. Returns the
    /// `steers` OpenCode had already delivered.
    pub(crate) async fn interrupt(
        &self,
        session_id: &str,
        native_id: &str,
        steers: &[String],
    ) -> Result<Vec<String>> {
        let Some(endpoint) = self.endpoint_for(session_id).await else {
            return Ok(Vec::new());
        };
        let stop = async {
            endpoint
                .client
                .post(format!(
                    "{}/api/session/{native_id}/interrupt",
                    endpoint.base_url
                ))
                .timeout(Duration::from_secs(2))
                .json(&json!({}))
                .send()
                .await?
                .error_for_status()?;
            Ok::<_, crate::error::Error>(())
        }
        .await;
        if steers.is_empty() {
            return stop.map(|()| Vec::new());
        }
        let inbox = format!("{}/api/session/{native_id}/inbox", endpoint.base_url);
        let cancel = async {
            let waiting: Value = endpoint
                .client
                .get(&inbox)
                .timeout(Duration::from_secs(2))
                .send()
                .await?
                .error_for_status()?
                .json()
                .await
                .with_context(|| {
                    format!("Could not read OpenCode's inbox for chat {session_id}")
                })?;
            for id in waiting["data"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|item| item["id"].as_str())
            {
                endpoint
                    .client
                    .delete(format!("{inbox}/{id}"))
                    .timeout(Duration::from_secs(2))
                    .send()
                    .await?
                    .error_for_status()
                    .with_context(|| {
                        format!("Could not cancel OpenCode prompt {id} in chat {session_id}")
                    })?;
            }
            Ok::<_, crate::error::Error>(())
        }
        .await;
        // Which steers OpenCode read is still worth knowing when either step failed.
        for error in [stop.err(), cancel.err()].into_iter().flatten() {
            eprintln!("orx up: stopping OpenCode in chat {session_id}: {error:#}");
        }
        let export: Value = endpoint
            .client
            .get(format!(
                "{}{}",
                endpoint.base_url,
                endpoint.v2_export_path(native_id)
            ))
            .timeout(Duration::from_secs(2))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await
            .with_context(|| {
                format!("Could not read OpenCode's transcript for chat {session_id}")
            })?;
        let exported = export["data"]["messages"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        Ok(steers
            .iter()
            .filter(|steer| {
                let inbox_id = steer_inbox_id(steer);
                exported
                    .iter()
                    .any(|message| message["id"].as_str() == Some(inbox_id.as_str()))
            })
            .cloned()
            .collect())
    }

    /// Reuse or restore the saved session, never replace its native history
    /// with a transcript summary merely because its server/model changed.
    pub(crate) async fn compact(
        &self,
        project: &LocalProject,
        session_id: &str,
        native_id: &str,
        model: Option<&str>,
    ) -> Result<()> {
        let _usage = self.use_session(session_id);
        let operation = async {
            match self.summarize(session_id, native_id, model).await? {
                SummarizeOutcome::Compacted => return Ok(()),
                SummarizeOutcome::NoModel => {
                    return Err(anyhow!(
                        "Select an OpenCode model before compacting this chat"
                    ));
                }
                SummarizeOutcome::NoServer | SummarizeOutcome::ModelChanged => {}
            }
            let resident_model = self.resident_model(session_id).await;
            let model = self.selected_model(model).or(resident_model.as_deref());
            let model = model
                .filter(|model| {
                    model.split_once('/').is_some_and(|(provider, id)| {
                        !provider.trim().is_empty() && !id.trim().is_empty()
                    })
                })
                .ok_or_else(|| anyhow!("Select an OpenCode model before compacting this chat"))?;
            let saved_id = native_id.to_string();
            let native =
                crate::local::blocking::run(move || native_store::opencode_session(&saved_id))
                    .await??
                    .ok_or_else(|| {
                        anyhow!("OpenCode's saved session is missing — cannot compact this chat")
                    })?;
            let binary = resolve_binary().await?;
            let (progress, _) = tokio::sync::watch::channel(String::new());
            self.ensure(
                project,
                session_id,
                Some(model),
                ResolvedRuntime {
                    binary,
                    database: native.path,
                    store: native.store,
                },
                progress,
            )
            .await?;
            match self.summarize(session_id, native_id, Some(model)).await? {
                SummarizeOutcome::Compacted => Ok(()),
                SummarizeOutcome::NoServer => Err(anyhow!("OpenCode stopped during compaction")),
                SummarizeOutcome::NoModel | SummarizeOutcome::ModelChanged => Err(anyhow!(
                    "OpenCode could not restore the selected compaction model"
                )),
            }
        };
        match tokio::time::timeout(COMPACTION_TIMEOUT, operation).await {
            Ok(result) => result,
            Err(_) => {
                self.kill_session(session_id).await;
                Err(anyhow!(
                    "OpenCode did not finish compacting within {}s",
                    COMPACTION_TIMEOUT.as_secs()
                ))
            }
        }
    }

    /// Ask opencode to summarize (compact) a session in place.
    pub(crate) async fn summarize(
        &self,
        session_id: &str,
        native_id: &str,
        model: Option<&str>,
    ) -> Result<SummarizeOutcome> {
        let _usage = self.use_session(session_id);
        let Some(endpoint) = self.endpoint_for(session_id).await else {
            return Ok(SummarizeOutcome::NoServer);
        };
        // Native compaction can retain the model already bound to its resident process.
        let resident_model = self.resident_model(session_id).await;
        let model = self.selected_model(model).or(resident_model.as_deref());
        let Some((provider, model_id)) = model
            .and_then(|model| model.split_once('/'))
            .filter(|(provider, id)| !provider.trim().is_empty() && !id.trim().is_empty())
        else {
            return Ok(SummarizeOutcome::NoModel);
        };
        if resident_model.as_deref() != model {
            return Ok(SummarizeOutcome::ModelChanged);
        }
        verify_generation_models(&endpoint, model.unwrap_or_default()).await?;
        compact_v2(&endpoint, native_id, provider, model_id).await?;
        Ok(SummarizeOutcome::Compacted)
    }

    /// Spawn (or reuse) the opencode server for this session. Idempotent when
    /// the session's server is already alive; a dead child is replaced.
    pub async fn ensure(
        &self,
        project: &LocalProject,
        session_id: &str,
        model: Option<&str>,
        runtime: ResolvedRuntime,
        progress: tokio::sync::watch::Sender<String>,
    ) -> Result<AgentStatus> {
        let _usage = self.use_session(session_id);
        let _spawning = self.spawn_lock.lock().await;
        if self.stopping.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(anyhow!("OpenCode is shutting down"));
        }
        let (sender, mut cancel) = tokio::sync::watch::channel(false);
        self.starting
            .lock()
            .map_err(|_| anyhow!("OpenCode startup lock failed"))?
            .insert(session_id.to_string(), sender);
        let _registration = StartupRegistration {
            host: self,
            session: session_id,
        };
        let cancelled = cancel.clone();
        tokio::select! {
            result = self.ensure_started(project, session_id, model, runtime, progress, &cancelled) => result,
            _ = cancel.changed() => Err(anyhow!("OpenCode startup was cancelled")),
        }
    }

    async fn ensure_started(
        &self,
        project: &LocalProject,
        session_id: &str,
        model: Option<&str>,
        runtime: ResolvedRuntime,
        progress: tokio::sync::watch::Sender<String>,
        cancelled: &tokio::sync::watch::Receiver<bool>,
    ) -> Result<AgentStatus> {
        let ResolvedRuntime {
            binary,
            database: database_path,
            store: native_store,
        } = runtime;
        let model = self.selected_model(model);
        let database_path = native_store::opencode_database::normalize_path(&database_path)?;
        let mut current = Command::new(&binary.path);
        prepare_chat_env(&mut current, model, session_id)?;
        let config = inline_config(&current);
        {
            let mut guard = self.inner.lock().await;
            if let Some(agent) = guard.get_mut(session_id) {
                if agent.project_id == project.id
                    && agent.native_store == native_store
                    && agent.binary == binary
                    && agent.database.path() == database_path
                    && agent.model.as_deref() == model
                    && agent.config == config
                    && matches!(agent.child.try_wait(), Ok(None))
                {
                    let status = agent.status();
                    let endpoint = agent.endpoint.clone();
                    drop(guard);
                    if let Some(model) = model {
                        verify_generation_models(&endpoint, model).await?;
                    }
                    return Ok(status);
                }
            }
            if let Some(mut old) = guard.remove(session_id) {
                if let Err(error) = old.child.kill().await {
                    eprintln!("orx up: failed to stop stale OpenCode for {session_id}: {error}");
                }
            }
        }
        // A binary replacement invalidates every owned child using this database.
        {
            let mut guard = self.inner.lock().await;
            let stale: Vec<String> = guard
                .iter()
                .filter(|(_, child)| {
                    child.database.path() == database_path && child.binary != binary
                })
                .map(|(id, _)| id.clone())
                .collect();
            for id in stale {
                if let Some(mut child) = guard.remove(&id) {
                    child.child.kill().await?;
                }
            }
        }
        let database =
            runtime::prepare_database_with_progress(&binary, &database_path, |message| {
                progress.send_replace(message.to_string());
            })
            .await?;
        // inner released: status()/port reads keep answering while the spawn
        // (clone/fetch + health poll) is in flight instead of hanging.
        let mut agent = spawn_agent(
            project,
            model,
            session_id,
            self.up_port.get().copied(),
            native_store,
            binary,
            database,
        )
        .await?;
        let mut inner = self.inner.lock().await;
        if *cancelled.borrow() || self.stopping.load(std::sync::atomic::Ordering::SeqCst) {
            if let Err(error) = agent.child.kill().await {
                eprintln!("orx up: failed to stop cancelled OpenCode for {session_id}: {error}");
            }
            return Err(anyhow!("OpenCode startup was cancelled"));
        }
        let status = agent.status();
        inner.insert(session_id.to_string(), agent);
        Ok(status)
    }

    /// Kill and reap one session's child (on session delete). No-op when the
    /// session has none.
    pub async fn kill_session(&self, session_id: &str) {
        if let Ok(mut starting) = self.starting.lock() {
            if let Some(cancel) = starting.remove(session_id) {
                let _ = cancel.send(true);
            }
        }
        if let Some(mut agent) = self.inner.lock().await.remove(session_id) {
            if let Err(error) = agent.child.kill().await {
                eprintln!("orx up: failed to stop OpenCode for {session_id}: {error}");
            }
        }
    }

    /// Kill and reap every child (also happens via kill_on_drop on exit).
    pub async fn shutdown(&self) {
        self.stopping
            .store(true, std::sync::atomic::Ordering::SeqCst);
        if let Ok(mut starting) = self.starting.lock() {
            for (_, cancel) in starting.drain() {
                let _ = cancel.send(true);
            }
        }
        for (session_id, mut agent) in self.inner.lock().await.drain() {
            if let Err(error) = agent.child.kill().await {
                eprintln!("orx up: failed to stop OpenCode for {session_id} on shutdown: {error}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::local::agent_skills::{self, SkillSet};

    #[cfg(unix)]
    #[tokio::test]
    async fn lifecycle_protects_turns_and_reaps_idle_process_groups() {
        use std::os::unix::fs::PermissionsExt;
        use tokio::io::AsyncReadExt;
        let fixture =
            crate::local::git::TemporaryDirectory::new("orx-agent-lifecycle-test").unwrap();
        let path = fixture.path().join("opencode");
        std::fs::write(&path, "#!/bin/sh\necho 2.0.1\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        let binary = resolve_binary_at(path).await.unwrap();
        let host = AgentHost::new(None);
        let mut command = Command::new("sh");
        command
            .args(["-c", "sleep 300 & wait"])
            .stdout(std::process::Stdio::piped())
            .process_group(0)
            .kill_on_drop(true);
        let mut child = command.spawn().unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let pipe = tokio::spawn(async move {
            let mut bytes = Vec::new();
            stdout.read_to_end(&mut bytes).await.unwrap();
        });
        host.inner.lock().await.insert(
            "busy".into(),
            AgentChild {
                child: ServerChild::new(child),
                port: 0,
                project_id: "project".into(),
                session_id: "busy".into(),
                model: None,
                config: None,
                native_store: NativeStore::Isolated,
                binary,
                endpoint: AgentEndpoint {
                    base_url: "http://127.0.0.1:1".into(),
                    client: crate::net::loopback_client().build().unwrap(),
                    legacy_v2_api: false,
                },
                database: native_store::opencode_database::DatabaseLease::acquire(
                    &fixture.path().join("session.db"),
                    2,
                )
                .unwrap(),
            },
        );
        let usage = host.use_session("busy");
        let future = Instant::now() + Duration::from_secs(3600);
        host.reap_idle_at(future, IdlePolicy::LOW_MEMORY).await;
        assert!(host.inner.lock().await.contains_key("busy"));
        drop(usage);
        host.reap_idle_at(Instant::now(), IdlePolicy::LOW_MEMORY)
            .await;
        assert!(host.inner.lock().await.contains_key("busy"));
        host.reap_idle_at(future, IdlePolicy::LOW_MEMORY).await;
        assert!(host.inner.lock().await.is_empty());
        tokio::time::timeout(Duration::from_secs(5), pipe)
            .await
            .unwrap()
            .unwrap();
        assert!(host.activity.lock().unwrap().is_empty());
    }

    #[test]
    fn chat_config_leaves_native_questions_available_without_changing_other_rules() {
        let config: Value = serde_json::from_str(&opencode_config_json(
            Some("cloud/selected"),
            "playbook",
            &[],
        ))
        .unwrap();
        assert!(config["permission"].get("question").is_none());
        assert!(config.get("tools").is_none());
        assert_eq!(config["agent"]["build"]["prompt"], MOBILESCI_AGENT_PROMPT);
        assert_eq!(config["agent"]["plan"]["prompt"], MOBILESCI_AGENT_PROMPT);
        assert_eq!(config["permission"]["read"], "allow");
        assert_eq!(config["model"], "cloud/selected");
        assert_eq!(
            config["compaction"],
            json!({ "auto": true, "buffer": "25%" })
        );
        assert_eq!(config["instructions"], json!(["playbook"]));
    }

    #[test]
    fn mobile_sci_prompt_preserves_compaction_heading_template() {
        assert!(MOBILESCI_AGENT_PROMPT.contains("## Objective"));
        assert!(MOBILESCI_AGENT_PROMPT.contains("## Work State"));
        assert!(MOBILESCI_AGENT_PROMPT.contains("## Next Move"));
        assert!(MOBILESCI_AGENT_PROMPT.contains("without translating them"));
    }

    #[test]
    fn each_mode_asks_for_what_it_gates() {
        assert!(asks(PermissionMode::Bypass).is_empty());
        assert_eq!(asks(PermissionMode::Auto), ["bash", "external_directory"]);
        assert_eq!(
            asks(PermissionMode::Ask),
            [
                "edit",
                "bash",
                "webfetch",
                "websearch",
                "external_directory"
            ]
        );
    }

    #[test]
    fn resident_selection_keeps_cloud_session_ahead_of_host_default() {
        let host = AgentHost::new(Some("host/default".into()));
        assert_eq!(
            host.selected_model(Some("openrouter/selected")),
            Some("openrouter/selected")
        );
        assert_eq!(
            host.selected_model(Some("orx-local-test/qwen")),
            Some("orx-local-test/qwen")
        );
        assert_eq!(host.selected_model(None), Some("host/default"));
        assert_eq!(host.selected_model(Some(" ")), Some("host/default"));
        assert_eq!(AgentHost::new(None).selected_model(None), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn native_compaction_reuses_the_resident_model_and_requires_reconfiguration_on_change() {
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        use std::os::unix::fs::PermissionsExt;
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        let fixture = git::TemporaryDirectory::new("orx-resident-model").unwrap();
        let path = fixture.path().join("opencode");
        std::fs::write(&path, "#!/bin/sh\necho 2.0.1\n").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
        let binary = resolve_binary_at(path).await.unwrap();
        let database_path = fixture.path().join("opencode.db");
        let database =
            native_store::opencode_database::DatabaseLease::acquire(&database_path, 2).unwrap();
        let requests = Arc::new(AtomicUsize::new(0));
        let count = requests.clone();
        let compacted = Arc::new(AtomicUsize::new(0));
        let summaries = compacted.clone();
        let app = Router::new()
            .route(
                "/api/agent",
                get(move || {
                    count.fetch_add(1, Ordering::SeqCst);
                    async {
                        Json(json!({"data":[
                            {"id":"title","model":{"providerID":"cloud","id":"selected"}},
                            {"id":"compaction","model":{"providerID":"cloud","id":"selected"}}
                        ]}))
                    }
                }),
            )
            .route("/api/session/native/model", post(|| async {}))
            .route(
                "/api/session/native/compact",
                post(move || {
                    summaries.fetch_add(1, Ordering::SeqCst);
                    async { Json(json!({"data":{"id":"compaction"}})) }
                }),
            )
            .route(
                "/api/session/native/message/compaction",
                get(|| async { Json(json!({"data":{"status":"completed"}})) }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let endpoint = AgentEndpoint {
            base_url: format!("http://127.0.0.1:{port}"),
            client: crate::net::loopback_client().build().unwrap(),
            legacy_v2_api: false,
        };
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let child = ServerChild::new(
            Command::new("sleep")
                .arg("60")
                .kill_on_drop(true)
                .spawn()
                .unwrap(),
        );
        let pid = child.id();
        let project = sample_project();
        let mut host = AgentHost::new(Some("host/default".into()));
        host.inner.lock().await.insert(
            "chat".into(),
            AgentChild {
                child,
                port,
                project_id: project.id.clone(),
                session_id: "chat".into(),
                model: Some("cloud/selected".into()),
                config: launch_config(&binary, "cloud/selected"),
                native_store: NativeStore::Isolated,
                binary: binary.clone(),
                endpoint,
                database,
            },
        );
        let (progress, _) = tokio::sync::watch::channel(String::new());
        let status = host
            .ensure(
                &project,
                "chat",
                Some("cloud/selected"),
                ResolvedRuntime {
                    binary,
                    database: database_path,
                    store: NativeStore::Isolated,
                },
                progress,
            )
            .await
            .unwrap();
        assert_eq!(status.model.as_deref(), Some("cloud/selected"));
        assert_eq!(host.inner.lock().await["chat"].child.id(), pid);
        let before = requests.load(Ordering::SeqCst);
        assert!(matches!(
            host.summarize("chat", "native", Some("cloud/switched"))
                .await
                .unwrap(),
            SummarizeOutcome::ModelChanged
        ));
        assert_eq!(requests.load(Ordering::SeqCst), before);
        assert_eq!(compacted.load(Ordering::SeqCst), 0);
        host.model_override = None;
        assert_eq!(
            host.resident_model("chat").await.as_deref(),
            Some("cloud/selected")
        );
        host.compact(&project, "chat", "native", None)
            .await
            .unwrap();
        assert_eq!(compacted.load(Ordering::SeqCst), 1);
        host.shutdown().await;
        assert!(host.resident_model("chat").await.is_none());
        server.abort();
    }

    fn launch_config(binary: &ResolvedBinary, model: &str) -> Option<std::ffi::OsString> {
        let mut cmd = Command::new(&binary.path);
        crate::local::local_models::prepare_generation_env(&mut cmd, Some(model)).unwrap();
        inline_config(&cmd)
    }

    #[tokio::test]
    async fn cold_compaction_requires_a_valid_selected_model_before_startup() {
        let host = AgentHost::new(None);
        for model in [
            None,
            Some(" "),
            Some("model"),
            Some("provider/"),
            Some("/model"),
        ] {
            let error = host
                .compact(&sample_project(), "cold-chat", "native", model)
                .await
                .unwrap_err();
            assert!(error.to_string().contains("Select an OpenCode model"));
            assert!(host.inner.lock().await.is_empty());
            assert!(host.starting.lock().unwrap().is_empty());
        }
    }

    #[test]
    fn cold_compaction_does_not_replace_a_missing_native_session() {
        const CHILD: &str = "ORX_TEST_OPENCODE_MISSING_COMPACTION_SESSION";
        if std::env::var_os(CHILD).is_some() {
            tokio::runtime::Runtime::new().unwrap().block_on(async {
                let host = AgentHost::new(None);
                let error = host
                    .compact(
                        &sample_project(),
                        "cold-chat",
                        "missing-native",
                        Some("provider/model"),
                    )
                    .await
                    .unwrap_err();
                assert!(error.to_string().contains("saved session is missing"));
                assert!(host.status().await.is_empty());
                assert!(!native_store::opencode_db(NativeStore::Isolated).exists());
                assert!(!native_store::opencode_db(NativeStore::Legacy).exists());
            });
            return;
        }
        let fixture = git::TemporaryDirectory::new("orx-missing-opencode-compaction").unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "local::opencode::tests::cold_compaction_does_not_replace_a_missing_native_session",
                "--nocapture",
            ])
            .env(CHILD, "1")
            .env("ORX_DATA_DIR", fixture.path().join("orx"))
            .env("XDG_CONFIG_HOME", fixture.path().join("config"))
            .env("XDG_DATA_HOME", fixture.path().join("xdg"))
            .env("OPENCODE_DB", fixture.path().join("missing.db"))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }

    #[cfg(unix)]
    #[test]
    fn cold_compaction_restores_saved_history_and_reconfigures_the_model() {
        use axum::{
            http::StatusCode,
            routing::{get, post},
            Json, Router,
        };
        use std::os::unix::fs::PermissionsExt;
        use std::sync::Arc;
        const TEST: &str = "local::opencode::tests::cold_compaction_restores_saved_history_and_reconfigures_the_model";
        const CHILD: &str = "ORX_TEST_COLD_COMPACTION";
        // The fake executable delegates serve mode to this same test binary:
        // exercise real process startup, health checks and model verification.
        if std::env::var_os("ORX_TEST_COMPACTION_PORT").is_some() {
            tokio::runtime::Runtime::new().unwrap().block_on(async {
                let config: Value =
                    serde_json::from_str(&std::env::var("OPENCODE_CONFIG_CONTENT").unwrap())
                        .unwrap();
                let model = config["agents"]["compaction"]["model"].as_str().unwrap();
                assert_eq!(config["agents"]["title"]["model"], model);
                let (provider, id) = model.split_once('/').unwrap();
                let (provider, id) = (provider.to_owned(), id.to_owned());
                let agents = json!({"data":[
                    {"id":"title","model":{"providerID":provider,"id":id}},
                    {"id":"compaction","model":{"providerID":provider,"id":id}}
                ]});
                let log = store::data_dir().join("summaries.jsonl");
                let app = Router::new()
                    .route(
                        "/api/info",
                        get(|| async { Json(json!({"version":"2.3.2"})) }),
                    )
                    .route(
                        "/api/agent",
                        get(move || {
                            let agents = agents.clone();
                            async move { Json(agents) }
                        }),
                    )
                    .route(
                        "/api/session/native/model",
                        post(|| async { StatusCode::OK }),
                    )
                    .route(
                        "/api/session/native/compact",
                        post(move || {
                            use std::io::Write;
                            let mut file = std::fs::OpenOptions::new()
                                .create(true)
                                .append(true)
                                .open(&log)
                                .unwrap();
                            writeln!(file, "{{\"providerID\":{provider:?},\"id\":{id:?}}}").unwrap();
                            async { Json(json!({"data":{"id":"compaction"}})) }
                        }),
                    )
                    .route(
                        "/api/session/native/message/compaction",
                        get(|| async {
                            if store::data_dir().join("pause-summary").exists() {
                                std::fs::write(store::data_dir().join("summary-started"), "1")
                                    .unwrap();
                                while !store::data_dir().join("summary-aborted").exists() {
                                    tokio::time::sleep(Duration::from_millis(10)).await;
                                }
                            }
                            if store::data_dir().join("fail-summary").exists() {
                                Json(json!({"data":{"status":"failed","error":{"message":"fixture failure"}}}))
                            } else {
                                Json(json!({"data":{"status":"completed"}}))
                            }
                        }),
                    )
                    .route(
                        "/api/session/native/interrupt",
                        post(|| async {
                            std::fs::write(store::data_dir().join("summary-aborted"), "1").unwrap();
                            StatusCode::OK
                        }),
                    );
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
                    .await
                    .unwrap();
                let port = listener.local_addr().unwrap().port();
                let url_file = std::env::var("ORX_TEST_COMPACTION_PORT").unwrap();
                std::fs::write(&url_file, format!("{{\"url\":\"http://127.0.0.1:{port}\"}}\n"))
                    .unwrap();
                axum::serve(listener, app).await.unwrap();
            });
            return;
        }
        if let Ok(mode) = std::env::var(CHILD) {
            tokio::runtime::Runtime::new().unwrap().block_on(async {
                let selected_store = if mode == "legacy" {
                    NativeStore::Legacy
                } else {
                    NativeStore::Isolated
                };
                let database = native_store::opencode_db(selected_store);
                std::fs::create_dir_all(database.parent().unwrap()).unwrap();
                let connection = rusqlite::Connection::open(&database).unwrap();
                connection
                    .execute_batch(
                        "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT);
                    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
                    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT);
                    CREATE TABLE migration (id TEXT PRIMARY KEY, time_completed INTEGER);
                    INSERT INTO session_v2 VALUES ('native','/saved');
                    INSERT INTO session_message VALUES ('history','native','preserved native history');
                    INSERT INTO kv VALUES ('migration.v1-v2','{\"phase\":\"completed\"}');
                    INSERT INTO migration VALUES ('20260910120000_clear_v1_session_permission', 1);",
                    )
                    .unwrap();
                let mut project = sample_project();
                project.github_sync_enabled = false;
                project.repo_path = store::data_dir().join("repo").display().to_string();
                git::git(None, &["init", "-b", "main", &project.repo_path]).unwrap();
                git::git(
                    Some(Path::new(&project.repo_path)),
                    &[
                        "-c",
                        "user.name=Test",
                        "-c",
                        "user.email=test@example.invalid",
                        "commit",
                        "--allow-empty",
                        "-m",
                        "fixture",
                    ],
                )
                .unwrap();
                let host = Arc::new(AgentHost::new(Some("host/default".into())));
                let chat = Arc::new(crate::local::chat::ChatHost::new(host.clone()));
                let store = store::Store::open().unwrap();
                store.create_local_project(&project).unwrap();
                let transaction = store.begin().unwrap();
                transaction.execute("INSERT INTO chat_sessions(id,project_id,harness,native_session_id,model,bootstrap_context,created_at,updated_at)
                    VALUES('cold-chat',?1,'opencode','native','cloud/selected','earlier context',1,1)", [&project.id]).unwrap();
                transaction.commit().unwrap();
                store.upsert_chat_message_on_branch(&store::StoredChatMessage {
                    id: "original-user".into(), session_id: "cold-chat".into(), role: "user".into(),
                    parts_json: r#"[{"id":"text","type":"text","text":"Synthetic history"}]"#.into(),
                    created_at: 1, completed_at: Some(1), parent_id: None,
                    base_native_session_id: Some("native".into()), result_native_session_id: None,
                }).unwrap();
                let marker = chat.compact_session("cold-chat").await.unwrap();
                tokio::time::timeout(Duration::from_secs(5), async {
                    while chat.is_busy("cold-chat").await { tokio::time::sleep(Duration::from_millis(10)).await; }
                }).await.unwrap();
                let settled = store.get_chat_message(&marker.id).unwrap().unwrap();
                let parts: Value = serde_json::from_str(&settled.parts_json).unwrap();
                assert_eq!(parts[0]["state"]["status"], "completed");
                let saved = store.get_chat_session("cold-chat").unwrap().unwrap();
                assert_eq!(saved.native_session_id.as_deref(), Some("native"));
                assert_eq!(saved.bootstrap_context.as_deref(), Some("earlier context"));
                let first_pid = host.inner.lock().await["cold-chat"].child.id();
                assert_eq!(
                    host.inner.lock().await["cold-chat"].database.path(),
                    crate::paths::canonicalize(&database).unwrap()
                );
                host.compact(&project, "cold-chat", "native", Some("cloud/selected"))
                    .await
                    .unwrap();
                assert_eq!(host.inner.lock().await["cold-chat"].child.id(), first_pid);
                host.compact(&project, "cold-chat", "native", Some("cloud/switched"))
                    .await
                    .unwrap();
                assert_ne!(host.inner.lock().await["cold-chat"].child.id(), first_pid);
                assert_eq!(
                    host.resident_model("cold-chat").await.as_deref(),
                    Some("cloud/switched")
                );
                std::fs::write(store::data_dir().join("fail-summary"), "1").unwrap();
                assert!(host
                    .compact(&project, "cold-chat", "native", Some("cloud/switched"))
                    .await
                    .is_err());
                let bodies: Vec<Value> =
                    std::fs::read_to_string(store::data_dir().join("summaries.jsonl"))
                        .unwrap()
                        .lines()
                        .map(|line| serde_json::from_str(line).unwrap())
                        .collect();
                assert_eq!(
                    bodies,
                    vec![
                        json!({"providerID":"cloud","id":"selected"}),
                        json!({"providerID":"cloud","id":"selected"}),
                        json!({"providerID":"cloud","id":"switched"}),
                        json!({"providerID":"cloud","id":"switched"})
                    ]
                );
                std::fs::remove_file(store::data_dir().join("fail-summary")).unwrap();
                std::fs::write(store::data_dir().join("pause-summary"), "1").unwrap();
                store.set_chat_session_model("cold-chat", "cloud/switched").unwrap();
                store.set_chat_session_context_usage("cold-chat", r#"{"usedTokens":9000}"#).unwrap();
                let stopped = chat.compact_session("cold-chat").await.unwrap();
                tokio::time::timeout(Duration::from_secs(5), async {
                    while !store::data_dir().join("summary-started").exists() { tokio::time::sleep(Duration::from_millis(10)).await; }
                }).await.unwrap();
                chat.interrupt_by_user("cold-chat").await.unwrap();
                assert!(!chat.is_busy("cold-chat").await);
                let stopped = store.get_chat_message(&stopped.id).unwrap().unwrap();
                let parts: Value = serde_json::from_str(&stopped.parts_json).unwrap();
                assert_eq!(parts[0]["state"]["status"], "error");
                let saved = store.get_chat_session("cold-chat").unwrap().unwrap();
                assert_eq!(saved.native_session_id.as_deref(), Some("native"));
                assert_eq!(saved.bootstrap_context.as_deref(), Some("earlier context"));
                assert!(saved.context_usage_json.is_some(), "Stop must not commit compaction usage reset");
                let history: String = connection
                    .query_row("SELECT data FROM session_message WHERE id='history'", [], |row| {
                        row.get(0)
                    })
                    .unwrap();
                assert_eq!(history, "preserved native history");
                assert!(native_store::opencode_has_session(&database, "native").unwrap());
                host.shutdown().await;
                assert!(host.status().await.is_empty());
            });
            return;
        }
        let fixture = git::TemporaryDirectory::new("orx-cold-compaction").unwrap();
        let bin = fixture.path().join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let binary = bin.join("opencode");
        let url_file = fixture.path().join("ready.url");
        std::fs::write(&binary, format!("#!/bin/sh\nif [ \"$1\" = --version ]; then echo 2.3.2; exit 0; fi\n[ \"$1\" = serve ] || exit 99\nexport ORX_TEST_COMPACTION_PORT={:?}\nrm -f \"$ORX_TEST_COMPACTION_PORT\"\n\"$ORX_TEST_COMPACTION_EXE\" --exact {TEST} --nocapture >/dev/null 2>&1 &\nchild=$!\ntrap 'kill $child 2>/dev/null || true' EXIT TERM INT\nwhile [ ! -s \"$ORX_TEST_COMPACTION_PORT\" ]; do sleep 0.01; done\ncat \"$ORX_TEST_COMPACTION_PORT\"\nwait $child\n", url_file)).unwrap();
        std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o700)).unwrap();
        let path = std::env::join_paths(
            std::iter::once(bin).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
        )
        .unwrap();
        for mode in ["isolated", "legacy"] {
            let root = fixture.path().join(mode);
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", TEST, "--nocapture"])
                .env(CHILD, mode)
                .env("ORX_TEST_COMPACTION_EXE", std::env::current_exe().unwrap())
                .env("PATH", &path)
                .env("ORX_DATA_DIR", root.join("orx"))
                .env("XDG_CONFIG_HOME", root.join("config"))
                .env("XDG_DATA_HOME", root.join("data"))
                .env("OPENCODE_DB", root.join("legacy.db"))
                .env("OPENCODE_CONFIG_CONTENT", "{}")
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{mode}: {}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }

    #[tokio::test]
    async fn agent_configuration_waits_for_workspace_and_bounds_stalls() {
        use axum::{routing::get, Json, Router};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = AgentEndpoint {
            base_url: format!("http://{}", listener.local_addr().unwrap()),
            client: crate::net::loopback_client().build().unwrap(),
            legacy_v2_api: false,
        };
        let app = Router::new().route(
            "/api/agent",
            get(move || async move {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let agents = json!([{"name":"build","id":"build"}]);
                Json(json!({"data":agents}))
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        verify_generation_models_with_timeout(&endpoint, "custom/selected", Duration::from_secs(5))
            .await
            .unwrap();
        let error = verify_generation_models_with_timeout(
            &endpoint,
            "custom/selected",
            Duration::from_millis(20),
        )
        .await
        .unwrap_err();
        assert!(error.to_string().contains("workspace initialization"));
        server.abort();
    }

    #[tokio::test]
    async fn effective_agent_models_reject_overrides_but_allow_disabled_agents() {
        use axum::{routing::get, Json, Router};
        for (models, expected) in [
            (vec![Some("selected"), Some("selected")], true),
            (vec![Some("managed"), Some("selected")], false),
            (vec![None, None], true),
            (vec![], true),
        ] {
            let agents: Vec<_> = ["title", "compaction"]
                .iter()
                .zip(models)
                .map(|(name, model)| match model {
                    Some(model) => json!({"id":name,"model":{"providerID":"custom","id":model}}),
                    None => json!({"id":name}),
                })
                .chain(std::iter::once(json!({"id":"build","name":"build"})))
                .collect();
            let body = json!({"data":agents});
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = AgentEndpoint {
                base_url: format!("http://{}", listener.local_addr().unwrap()),
                client: crate::net::loopback_client().build().unwrap(),
                legacy_v2_api: false,
            };
            let app = Router::new().route(
                "/api/agent",
                get(move || {
                    let body = body.clone();
                    async move { Json(body) }
                }),
            );
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let result = verify_generation_models_with_timeouts(
                &endpoint,
                "custom/selected",
                Duration::from_millis(500),
                Duration::from_millis(50),
            )
            .await;
            assert_eq!(result.is_ok(), expected, "{result:?}");
            server.abort();
        }
    }

    #[tokio::test]
    async fn v2_compaction_waits_for_completion_and_propagates_failure() {
        use axum::{
            routing::{get, post},
            Json, Router,
        };
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        for failed in [false, true] {
            let polls = Arc::new(AtomicUsize::new(0));
            let count = polls.clone();
            let app = Router::new()
                .route("/api/session/chat/model", post(|Json(body): Json<Value>| async move {
                    assert_eq!(body, json!({"model":{"providerID":"custom","id":"selected"}}));
                }))
                .route("/api/session/chat/compact", post(|| async { Json(json!({"data":{"id":"compact-id"}})) }))
                .route("/api/session/chat/message/compact-id", get(move || {
                    let count = count.clone();
                    async move { Json(json!({"data": if count.fetch_add(1, Ordering::SeqCst) == 0 { json!({"status":"running"}) } else if failed { json!({"status":"failed","error":{"message":"fixture failure"}}) } else { json!({"status":"completed"}) }})) }
                }));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let endpoint = AgentEndpoint {
                base_url: format!("http://{}", listener.local_addr().unwrap()),
                client: crate::net::loopback_client().build().unwrap(),
                legacy_v2_api: false,
            };
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let result = compact_v2(&endpoint, "chat", "custom", "selected").await;
            assert_eq!(polls.load(Ordering::SeqCst), 2);
            if failed {
                assert!(result.unwrap_err().to_string().contains("fixture failure"));
            } else {
                result.unwrap();
            }
            server.abort();
        }
    }

    #[tokio::test]
    async fn cancellation_does_not_wait_for_migration_or_allow_late_startup() {
        let host = AgentHost::new(None);
        let _spawning = host.spawn_lock.lock().await;
        let (cancel, receiver) = tokio::sync::watch::channel(false);
        host.starting.lock().unwrap().insert("chat".into(), cancel);
        tokio::time::timeout(Duration::from_secs(1), host.kill_session("chat"))
            .await
            .unwrap();
        assert!(*receiver.borrow());
        tokio::time::timeout(Duration::from_secs(1), host.shutdown())
            .await
            .unwrap();
        assert!(host.stopping.load(std::sync::atomic::Ordering::SeqCst));
    }

    fn sample_project() -> LocalProject {
        LocalProject {
            id: "proj_test".into(),
            name: "Test Project".into(),
            slug: "test-project".into(),
            github_owner: "acme".into(),
            github_repo: "widget".into(),
            github_sync_enabled: true,
            baseline_branch: "main".into(),
            repo_path: "/tmp/nonexistent".into(),
            run_command: None,
            paper_id: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    fn sample_playbook() -> String {
        playbook_md(&sample_project(), &ProjectState::default())
    }

    /// The playbook's runtime placeholders must all resolve.
    #[test]
    fn playbook_has_no_unresolved_placeholders() {
        let md = sample_playbook();
        // Scanned, not listed: a NEWLY ADDED token playbook_md doesn't know
        // about is exactly the case a hardcoded list cannot catch, and the
        // agent would read the literal `{token}` as instruction.
        let leftover: Vec<&str> = md
            .lines()
            .flat_map(|line| {
                line.match_indices('{').filter_map(move |(i, _)| {
                    let rest = &line[i + 1..];
                    let end = rest.find('}')?;
                    let token = &rest[..end];
                    (!token.is_empty() && token.chars().all(|c| c.is_ascii_lowercase() || c == '_'))
                        .then_some(&line[i..=i + end + 1])
                })
            })
            .collect();
        assert!(leftover.is_empty(), "unresolved placeholders: {leftover:?}");
        for retired in [
            "{files}",
            "{memory}",
            "{experiment_publish_clause}",
            "{edit_step}",
            "{compute_contract}",
            "{launch_step}",
            "{backends_intro}",
            "{run_invocation}",
            "{run_guidance}",
            "{compute_guidance}",
            "{skills_scope}",
            "{max_spawns}",
            "{skills_list}",
        ] {
            assert!(!md.contains(retired), "retired placeholder {retired}");
        }
        // The template's leading HTML comment (repo-reader documentation) must
        // be stripped — the prompt starts at the title.
        assert!(
            md.starts_with("# MobileSci agent"),
            "template comment not stripped"
        );
        assert!(!md.contains("<!--"), "HTML comment leaked into the prompt");
        assert!(md.contains("Use the available MobileSci skills"));
        assert!(md.contains("execute important user flows"));
        assert!(md.contains("<orx-model-context>"));
        assert!(!md.contains("orx skill <name>"));
        // Native catalogs may abbreviate descriptions; preserve routing context here.
        for skill in agent_skills::skills(SkillSet::Local) {
            assert!(md.contains(&format!("- `{}`: {}", skill.name, skill.description)));
        }
        assert!(md.contains("orx-compute"));
        assert!(md.contains("helping the user across the research process"));
        assert!(md.contains("The user's current project is **Test Project**"));
        assert!(!md.contains("running inside `orx up`"));
        assert!(!md.contains("## Memory"));
        assert!(!md.contains("User memory"));
        assert!(!md.contains("Project memory"));
    }

    #[test]
    fn playbook_keeps_runtime_facts_and_delegates_procedures() {
        let mut project = sample_project();
        project.github_owner.clear();
        project.github_repo.clear();
        let md = playbook_md(&project, &ProjectState::default());
        assert!(md.contains("default target"));
        assert!(md.contains("orx-compute"));
        assert!(md.contains("orx-instances"));
        assert!(!md.contains("## Cardinal rules"));
        assert!(!md.contains("## Command index"));
        assert!(!md.contains("## The auto-research loop"));
        assert!(!md.contains("## Compute backends"));
    }

    #[test]
    fn playbook_carries_python_environment_policy() {
        let md = sample_playbook();
        assert!(md.contains("## Python environments"));
        assert!(md.contains("use `uv run --locked`"));
        assert!(md.contains("Without uv"));
    }

    #[test]
    fn playbook_short_circuits_orientation_for_a_fresh_project() {
        let md = sample_playbook();
        assert!(md.contains("## Project state"));
        assert!(md.contains("fresh project: **0 experiments and 0 runs**"));
        assert!(md.contains("experiment tree is empty and no fixed run command is configured"));
        assert!(!md.contains("Do not inspect the tree"));

        let mut project = sample_project();
        project.run_command = Some("python train.py".into());
        let configured = playbook_md(&project, &ProjectState::default());
        assert!(
            configured.contains("experiment tree is empty and the fixed run command is configured")
        );
    }

    #[test]
    fn playbook_summarizes_existing_project_state_without_inlining_the_tree() {
        let mut project = sample_project();
        project.run_command = Some("python train.py".into());
        let state = ProjectState {
            experiments: 12,
            runs: 18,
            active_runs: 1,
        };
        let md = playbook_md(&project, &state);
        assert!(md.contains("**12 experiments**"));
        assert!(md.contains("**18 runs** (1 run active)"));
        assert!(md.contains("fixed run command is configured"));
        assert!(md.contains("orientation snapshot"));
        assert!(!md.contains("Experiment tree:"));
    }

    #[test]
    fn compute_skill_explains_opt_in_run_wakeups() {
        let md = sample_playbook();
        let compute = agent_skills::find("orx-compute", SkillSet::Local).unwrap();
        assert!(compute.content.contains("`orx exp wake <expId>`"));
        assert!(compute.content.contains("Wake-up is opt-in"));
        assert!(!md.contains("`orx exp wake <expId>`"));
        assert!(!md.contains("OpenResearch injects an `[orx]` message"));
    }

    #[test]
    fn playbook_directs_figure_work_to_the_figures_skill() {
        // Without this the agent plots with raw matplotlib and never loads the
        // module, which is what shipped the first unusable figures.
        let md = sample_playbook();
        assert!(md.contains("`orx-figures` before writing plotting code"));
    }

    #[test]
    fn reports_skill_owns_artifact_output_policy() {
        let md = sample_playbook();
        let reports = agent_skills::find("orx-reports", SkillSet::Local).unwrap();
        assert!(md.contains("`orx-reports` before creating or organizing artifacts"));
        assert!(reports.content.contains("Reuse the relevant folder"));
        assert!(reports
            .content
            .contains("<file path=\"artifacts/transformer-sweep/figures/patch-size.svg\" />"));
        assert!(!md.contains("PROJECT.md"));
    }

    #[test]
    fn playbook_owns_clickable_references() {
        let md = sample_playbook();
        let results = agent_skills::find("orx-results", SkillSet::Local).unwrap();
        let logs = agent_skills::find("orx-logs", SkillSet::Local).unwrap();
        assert!(md.contains("## Evidence and links in chat"));
        assert!(md.contains("<file path=\"relative/path.py\" />"));
        assert!(md.contains("exp=\"<experimentId>\""));
        assert!(md.contains("<run id=\"<runId>\" />"));
        assert!(md.contains("<file path=\"artifacts/<relative-path>\" />"));
        assert!(md.contains("Scholarly claims use the source links"));
        assert!(md.contains("Use `$...$` for inline math"));
        assert!(results.content.contains("Validate before reporting"));
        assert!(logs
            .content
            .contains("Truncated output is not evidence of absence"));
        assert!(!results.content.contains("<file path="));
    }

    #[test]
    fn playbook_avoids_ui_navigation() {
        let mut local_only = sample_project();
        local_only.github_owner.clear();
        local_only.github_repo.clear();

        for md in [
            sample_playbook(),
            playbook_md(&local_only, &ProjectState::default()),
        ] {
            crate::local::assert_agent_guidance_is_ui_agnostic("playbook", &md);
        }
    }

    #[test]
    fn metabolomics_playbook_directs_artifacts_to_project_outputs_root() {
        let dir = crate::local::git::TemporaryDirectory::new("orx-meta-playbook").unwrap();
        let mut project = sample_project();
        project.repo_path = dir.path().to_string_lossy().into_owned();
        super::super::metabolomics::ensure_workbench_state(&project).unwrap();

        let md = playbook_md(&project, &ProjectState::default());
        let outputs_dir = super::super::metabolomics::project_outputs_dir(&project)
            .to_string_lossy()
            .into_owned();
        let files_dir = super::super::files::files_dir(&project)
            .to_string_lossy()
            .into_owned();

        assert!(md.contains(&format!("Artifacts directory: `{outputs_dir}`")));
        assert!(md.contains("## Metabolomics outputs policy"));
        assert!(md.contains(&format!(
            "Do NOT duplicate metabolomics reports, figure scripts, or CSV tables into `{files_dir}`."
        )));
        crate::local::assert_agent_guidance_is_ui_agnostic("metabolomics-playbook", &md);
    }

    #[test]
    fn bundled_runtime_state_detects_present_missing_and_unbundled() {
        let dir = crate::local::git::TemporaryDirectory::new("orx-bundled-state").unwrap();
        let exe = dir.path().join("orx.exe");
        assert_eq!(
            bundled_runtime_state_for_exe(&exe),
            BundledOpenCodeState::NotBundled
        );

        let runtime_root = dir.path().join("runtime").join("opencode");
        std::fs::create_dir_all(runtime_root.join("bin")).unwrap();
        std::fs::write(runtime_root.join("package.json"), "{}").unwrap();
        assert_eq!(
            bundled_runtime_state_for_exe(&exe),
            BundledOpenCodeState::MissingBinary {
                root: runtime_root.clone()
            }
        );

        let bin_name = if cfg!(windows) {
            "opencode.exe"
        } else {
            "opencode"
        };
        let bin = runtime_root.join("bin").join(bin_name);
        std::fs::write(&bin, b"stub").unwrap();
        assert_eq!(
            bundled_runtime_state_for_exe(&exe),
            BundledOpenCodeState::Present {
                root: runtime_root,
                binary: bin
            }
        );

        // macOS bundle layout: Contents/MacOS/MobileSci -> ../Resources/runtime/opencode
        let mac_dir = crate::local::git::TemporaryDirectory::new("orx-bundled-mac").unwrap();
        let mac_exe = mac_dir
            .path()
            .join("Contents")
            .join("MacOS")
            .join("MobileSci");
        std::fs::create_dir_all(mac_exe.parent().unwrap()).unwrap();
        let mac_runtime = mac_dir
            .path()
            .join("Contents")
            .join("Resources")
            .join("runtime")
            .join("opencode");
        std::fs::create_dir_all(mac_runtime.join("bin")).unwrap();
        let mac_bin = mac_runtime.join("bin").join(bin_name);
        std::fs::write(&mac_bin, b"stub").unwrap();
        assert!(matches!(
            bundled_runtime_state_for_exe(&mac_exe),
            BundledOpenCodeState::Present { .. }
        ));
    }

    #[test]
    fn apply_runtime_isolation_redirects_env_and_seeds_cache() {
        let dir = crate::local::git::TemporaryDirectory::new("orx-bundled-iso").unwrap();
        let bundled = dir.path().join("bundled");
        let cacache = bundled.join("npm-cache").join("_cacache");
        std::fs::create_dir_all(&cacache).unwrap();
        std::fs::write(bundled.join("package.json"), r#"{"name":"test"}"#).unwrap();
        std::fs::write(cacache.join("index-entry"), b"cached").unwrap();

        let runtime_root = dir.path().join("private");
        let mut cmd = Command::new("opencode");
        cmd.env("OPENCODE_CONFIG", "/host/opencode.json");
        cmd.env("OPENCODE_CONFIG_CONTENT", r#"{"provider":{}}"#);
        apply_runtime_isolation_at(&mut cmd, &runtime_root, Some(&bundled));

        let env: std::collections::HashMap<_, _> = cmd.as_std().get_envs().collect();
        assert_eq!(
            env.get(std::ffi::OsStr::new("OPENCODE_CONFIG")),
            Some(&None)
        );
        assert_eq!(
            env.get(std::ffi::OsStr::new("OPENCODE_CONFIG_CONTENT")),
            Some(&None)
        );
        assert_eq!(
            env.get(std::ffi::OsStr::new("OPENCODE_DISABLE_AUTOUPDATE")),
            Some(&Some(std::ffi::OsStr::new("1")))
        );
        assert_eq!(
            env.get(std::ffi::OsStr::new("OPENCODE_DISABLE_CLAUDE_CODE")),
            Some(&Some(std::ffi::OsStr::new("1")))
        );
        assert_eq!(
            env.get(std::ffi::OsStr::new("XDG_CONFIG_HOME")),
            Some(&Some(runtime_root.join("config").as_os_str()))
        );
        assert_eq!(
            env.get(std::ffi::OsStr::new("OPENCODE_CONFIG_DIR")),
            Some(&Some(
                runtime_root.join("config").join("opencode").as_os_str()
            ))
        );
        assert!(runtime_root
            .join("npm-cache")
            .join("_cacache")
            .join("index-entry")
            .is_file());
        assert_eq!(
            env.get(std::ffi::OsStr::new("npm_config_cache")),
            Some(&Some(runtime_root.join("npm-cache").as_os_str()))
        );
    }

    #[test]
    fn gateway_policy_activates_runtime_isolation_without_bundled_binary() {
        if crate::test_support::run_isolated(
            "local::opencode::tests::gateway_policy_activates_runtime_isolation_without_bundled_binary",
            &["ORX_DATA_DIR", "ORX_OPENCODE_BIN"],
        ) {
            return;
        }
        let dir = crate::local::git::TemporaryDirectory::new("orx-gateway-iso").unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::env::set_var("ORX_DATA_DIR", &data_dir);
        std::env::set_var("ORX_OPENCODE_BIN", dir.path().join("opencode"));
        assert!(!isolated_runtime_active());

        let gateway_json = json!({
            "accountUrl": "https://research.example.org",
            "token": "T".repeat(43),
            "user": {
                "id": "u1",
                "email": "alice@example.org",
                "name": "Alice",
                "isAdmin": false
            },
            "gatewayEnabled": true,
            "modelConfig": {
                "enabled_providers": ["moonshotai-cn"],
                "provider": {}
            },
            "syncedAtMs": 1
        });
        std::fs::write(
            data_dir.join("platform-gateway.json"),
            serde_json::to_vec(&gateway_json).unwrap(),
        )
        .unwrap();

        assert!(isolated_runtime_active());
        let expected_root = data_dir.join("runtime").join("opencode");
        assert_eq!(
            runtime_config_dir(),
            expected_root.join("config").join("opencode")
        );
        assert_eq!(
            runtime_data_dir(),
            Some(expected_root.join("data").join("opencode"))
        );

        let mut cmd = Command::new("opencode");
        cmd.env("OPENCODE_CONFIG", "/host/opencode.json");
        cmd.env(
            "OPENCODE_CONFIG_CONTENT",
            r#"{"enabled_providers":["opencode"]}"#,
        );
        apply_runtime_isolation(&mut cmd);

        let env: std::collections::HashMap<_, _> = cmd.as_std().get_envs().collect();
        assert_eq!(
            env.get(std::ffi::OsStr::new("OPENCODE_CONFIG")),
            Some(&None)
        );
        assert_eq!(
            env.get(std::ffi::OsStr::new("OPENCODE_CONFIG_CONTENT")),
            Some(&None)
        );
        assert_eq!(
            env.get(std::ffi::OsStr::new("XDG_CONFIG_HOME")),
            Some(&Some(expected_root.join("config").as_os_str()))
        );
        assert_eq!(
            env.get(std::ffi::OsStr::new("OPENCODE_CONFIG_DIR")),
            Some(&Some(
                expected_root.join("config").join("opencode").as_os_str()
            ))
        );
        assert_eq!(
            env.get(std::ffi::OsStr::new("XDG_DATA_HOME")),
            Some(&Some(expected_root.join("data").as_os_str()))
        );
    }
}
