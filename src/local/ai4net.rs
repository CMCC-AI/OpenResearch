//! AI4Network domain engine bridge — invokes `packages/ai4net` deterministically
//! inside an OpenResearch project's managed workspace and communicates with the
//! `ai4net-sim` Ubuntu 24.04 SimAI/ns-3 sidecar for native simulations & open-source solvers.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{anyhow, Result};
use crate::local::model::LocalProject;
use crate::store::{now_ms, Store};

const WORKBENCH_STATE_FILE: &str = ".ai4net-workbench.json";
const WORKSPACE_STATUS_CACHE_TTL: Duration = Duration::from_secs(3);

#[derive(Default)]
struct WorkspaceStatusCache {
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    entries: Mutex<HashMap<String, (Instant, Value)>>,
}

impl WorkspaceStatusCache {
    fn lock_for(&self, project_id: &str) -> Arc<Mutex<()>> {
        let mut locks = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        locks
            .entry(project_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone()
    }

    fn get_fresh(&self, project_id: &str) -> Option<Value> {
        let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries
            .get(project_id)
            .filter(|(ts, _)| ts.elapsed() < WORKSPACE_STATUS_CACHE_TTL)
            .map(|(_, val)| val.clone())
    }

    fn insert(&self, project_id: &str, value: Value) {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.insert(project_id.to_string(), (Instant::now(), value));
    }

    fn invalidate(&self, project_id: &str) {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.remove(project_id);
    }
}

fn workspace_status_cache() -> &'static WorkspaceStatusCache {
    static CACHE: OnceLock<WorkspaceStatusCache> = OnceLock::new();
    CACHE.get_or_init(WorkspaceStatusCache::default)
}

pub fn invalidate_workspace_status_cache(project_id: &str) {
    workspace_status_cache().invalidate(project_id);
}

pub(crate) const CURATED_OUTPUT_ARTIFACT_SUBDIRS: &[&str] = &[
    "topologies",
    "workloads",
    "bounds",
    "theory",
    "baselines",
    "bottleneck",
    "solvers",
    "verify",
    "search",
    "cc",
    "lb",
    "codesign",
    "rsi_evolution",
    "rsi_reviews",
    "rsi_store",
    "evidence",
    "figures",
    "report",
    "delivery",
];

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchState {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub recent_runs: Vec<Value>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug)]
pub struct Ai4NetConflict(pub String);

impl std::fmt::Display for Ai4NetConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Ai4NetConflict {}

pub fn resolve_package_dir() -> Result<PathBuf> {
    if let Ok(explicit) = std::env::var("ORX_AI4NET_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if path.join("orx_ai4net.py").is_file() {
                return Ok(path);
            }
            return Err(anyhow!(
                "ORX_AI4NET_DIR={} 缺少 orx_ai4net.py",
                path.display()
            ));
        }
    }

    let mut candidates = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("packages/ai4net"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("ai4net"));
            candidates.push(exe_dir.join("packages/ai4net"));
        }
        for ancestor in exe.ancestors() {
            candidates.push(ancestor.join("packages/ai4net"));
        }
    }
    candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("packages/ai4net"));
    candidates.push(PathBuf::from("/opt/orx-ai4net"));

    for candidate in candidates {
        if candidate.join("orx_ai4net.py").is_file() {
            return Ok(candidate);
        }
    }
    Err(anyhow!(
        "未找到智算网络引擎目录（packages/ai4net 或 /opt/orx-ai4net），请设置 ORX_AI4NET_DIR。"
    ))
}

pub fn resolve_python_executable(package_dir: &Path) -> PathBuf {
    if let Ok(explicit) = std::env::var("ORX_AI4NET_PYTHON") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if path.is_file() {
                return path;
            }
        }
    }
    let venv_py = package_dir.join(".venv/bin/python3");
    if venv_py.is_file() {
        return venv_py;
    }
    PathBuf::from("python3")
}

pub fn is_long_running_tool(tool: &str) -> bool {
    matches!(
        tool,
        "run_ccl_baselines"
            | "analyze_ccl_bottleneck"
            | "run_exact_solver"
            | "run_ccl_multi_agent_search"
            | "run_cc_protocol_benchmark"
            | "run_cc_parameter_sweep"
            | "diagnose_ecmp_polarization"
            | "run_lb_strategy_benchmark"
            | "run_cross_layer_codesign"
            | "distill_and_gate_rsi_cards"
    )
}

pub fn project_workspace_root(project: &LocalProject) -> PathBuf {
    PathBuf::from(&project.repo_path)
}

pub fn project_outputs_dir(project: &LocalProject) -> PathBuf {
    project_workspace_root(project).join("outputs")
}

fn workbench_state_path(project: &LocalProject) -> PathBuf {
    project_workspace_root(project).join(WORKBENCH_STATE_FILE)
}

pub fn project_has_ai4net_workspace(project: &LocalProject) -> bool {
    if workbench_state_path(project).is_file() {
        return true;
    }
    let out = project_outputs_dir(project);
    out.join("rsi_store/library.json").is_file()
        || out.join("bounds").is_dir()
        || out.join("cc").is_dir()
        || out.join("lb").is_dir()
}

pub fn load_workbench_state(project: &LocalProject) -> Result<WorkbenchState> {
    let path = workbench_state_path(project);
    if !path.is_file() {
        return Ok(WorkbenchState::default());
    }
    let raw = std::fs::read_to_string(&path)?;
    Ok(serde_json::from_str(&raw).unwrap_or_default())
}

pub fn save_workbench_state(project: &LocalProject, state: &mut WorkbenchState) -> Result<()> {
    let root = project_workspace_root(project);
    std::fs::create_dir_all(&root)?;
    std::fs::create_dir_all(project_outputs_dir(project))?;
    state.updated_at = now_ms();
    let payload = serde_json::to_string_pretty(state)?;
    std::fs::write(workbench_state_path(project), payload)?;
    Ok(())
}

pub fn ensure_workbench_state(project: &LocalProject) -> Result<WorkbenchState> {
    let mut state = load_workbench_state(project)?;
    if !workbench_state_path(project).is_file() {
        save_workbench_state(project, &mut state)?;
    }
    Ok(state)
}

pub fn bind_session(project: &LocalProject, session_id: &str) -> Result<WorkbenchState> {
    let mut state = load_workbench_state(project)?;
    state.session_id = Some(session_id.to_string());
    save_workbench_state(project, &mut state)?;
    invalidate_workspace_status_cache(&project.id);
    Ok(state)
}

pub fn resolve_valid_session_id(
    store: &Store,
    project_id: &str,
    saved_session_id: Option<&str>,
) -> Option<String> {
    if let Some(sid) = saved_session_id.filter(|s| !s.trim().is_empty()) {
        if let Ok(Some(session)) = store.get_chat_session(sid) {
            if session.project_id == project_id && !session.archived {
                return Some(session.id);
            }
        }
    }
    store
        .list_chat_sessions_by_project(project_id)
        .ok()
        .and_then(|sessions| {
            sessions
                .into_iter()
                .find(|s| !s.archived && s.title.as_deref() == Some("智算网络 AI 科研工作台"))
        })
        .map(|s| s.id)
}

pub fn resolve_project_for_context(
    store: &Store,
    explicit_id: Option<&str>,
) -> Result<LocalProject> {
    if let Some(id) = explicit_id.map(str::trim).filter(|s| !s.is_empty()) {
        return store
            .get_local_project(id)?
            .ok_or_else(|| anyhow!("未找到指定项目：{id}"));
    }
    let projects = store.list_local_projects()?;
    if let Some(p) = projects.iter().find(|p| project_has_ai4net_workspace(p)) {
        return Ok(p.clone());
    }
    projects
        .into_iter()
        .find(|p| !p.is_quick_chat())
        .ok_or_else(|| anyhow!("尚未创建本地研究项目，请先在工作台新建智算网络项目。"))
}

pub(crate) fn record_recent_run(project: &LocalProject, tool_name: &str, result: &Value) {
    if let Ok(mut state) = load_workbench_state(project) {
        state.recent_runs.insert(
            0,
            json!({
                "toolName": tool_name,
                "at": now_ms(),
                "status": result.get("status").cloned().unwrap_or(Value::Null),
                "success": result.get("success").cloned().unwrap_or(Value::Bool(false)),
                "message": result.get("message").cloned().unwrap_or(Value::Null),
            }),
        );
        state.recent_runs.truncate(30);
        let _ = save_workbench_state(project, &mut state);
    }
}

pub(crate) fn build_engine_command(
    project: Option<&LocalProject>,
    args: &[String],
) -> Result<std::process::Command> {
    let pkg_dir = resolve_package_dir()?;
    let python = resolve_python_executable(&pkg_dir);
    let mut py = std::process::Command::new(&python);
    py.env("PYTHONUTF8", "1");
    py.env("PYTHONIOENCODING", "utf-8");
    py.env("PYTHONPATH", &pkg_dir);

    if let Some((base_url, api_key, model)) = crate::local::platform_gateway::metabolomics_llm_env()
    {
        if std::env::var("ORX_AI4NET_BASE_URL").is_err() {
            py.env("ORX_AI4NET_BASE_URL", base_url);
        }
        if std::env::var("ORX_AI4NET_API_KEY").is_err() {
            py.env("ORX_AI4NET_API_KEY", api_key);
        }
        if std::env::var("ORX_AI4NET_MODEL").is_err() {
            py.env("ORX_AI4NET_MODEL", model);
        }
    }
    if std::env::var("ORX_AI4NET_BASE_URL").is_err() {
        if let Ok(v) = std::env::var("ORX_LLM_BASE_URL").or_else(|_| std::env::var("OPENAI_BASE_URL")) {
            if !v.trim().is_empty() {
                py.env("ORX_AI4NET_BASE_URL", v);
            }
        }
    }
    if std::env::var("ORX_AI4NET_API_KEY").is_err() {
        if let Ok(v) = std::env::var("ORX_LLM_API_KEY").or_else(|_| std::env::var("OPENAI_API_KEY")) {
            if !v.trim().is_empty() {
                py.env("ORX_AI4NET_API_KEY", v);
            }
        }
    }
    if std::env::var("ORX_AI4NET_MODEL").is_err() {
        if let Ok(v) = std::env::var("ORX_LLM_MODEL").or_else(|_| std::env::var("OPENAI_MODEL")) {
            if !v.trim().is_empty() {
                py.env("ORX_AI4NET_MODEL", v);
            }
        }
    }

    py.arg(pkg_dir.join("orx_ai4net.py"));
    for arg in args {
        py.arg(arg);
    }
    if let Some(proj) = project {
        let out_dir = project_outputs_dir(proj);
        let _ = std::fs::create_dir_all(&out_dir);
        py.env("ORX_AI4NET_PROJECT_ROOT", &proj.repo_path);
        py.env("AI4NET_OUTPUT_ROOT", &out_dir);
        py.current_dir(&proj.repo_path);
    } else {
        py.current_dir(&pkg_dir);
    }
    Ok(py)
}

fn run_engine_cli(project: Option<&LocalProject>, args: &[String]) -> Result<Value> {
    let mut cmd = build_engine_command(project, args)?;
    let output = cmd
        .stdin(Stdio::null())
        .output()
        .map_err(|e| anyhow!("启动智算网络引擎失败：{e}"))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if output.status.code() == Some(49) {
            let msg = serde_json::from_str::<Value>(stderr.trim())
                .ok()
                .and_then(|v| v.get("error").and_then(Value::as_str).map(str::to_string))
                .unwrap_or_else(|| stderr.trim().to_string());
            return Err(crate::error::Error::new(Ai4NetConflict(msg)));
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(stderr.trim()) {
            if let Some(msg) = parsed.get("error").and_then(Value::as_str) {
                return Err(anyhow!("{msg}"));
            }
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        return Err(anyhow!(
            "智算网络引擎返回错误（退出码 {:?}）：{}{}",
            output.status.code(),
            stderr.trim(),
            if stdout.trim().is_empty() {
                String::new()
            } else {
                format!(" {}", stdout.trim())
            }
        ));
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    serde_json::from_str(stdout.trim())
        .map_err(|e| anyhow!("无法解析智算网络引擎输出：{e}（原文：{}）", stdout.trim()))
}

pub fn check_environment(project: Option<&LocalProject>) -> Result<Value> {
    run_engine_cli(project, &["check-env".to_string()])
}

pub fn list_tools() -> Result<Value> {
    run_engine_cli(None, &["tools".to_string()])
}

pub fn workspace_status(project: &LocalProject) -> Result<Value> {
    let cache = workspace_status_cache();
    if let Some(cached) = cache.get_fresh(&project.id) {
        return Ok(cached);
    }
    let project_lock = cache.lock_for(&project.id);
    let _guard = project_lock.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(cached) = cache.get_fresh(&project.id) {
        return Ok(cached);
    }

    let mut state = ensure_workbench_state(project)?;
    let mut status = run_engine_cli(Some(project), &["workspace-status".to_string()])?;
    let store = Store::open().ok();
    let effective_session_id = match store.as_ref() {
        Some(store) => {
            let resolved =
                resolve_valid_session_id(store, &project.id, state.session_id.as_deref());
            if resolved != state.session_id {
                state.session_id = resolved.clone();
                let _ = save_workbench_state(project, &mut state);
            }
            resolved
        }
        None => state.session_id.clone(),
    };
    let jobs: Vec<_> = store
        .as_ref()
        .and_then(|s| s.list_local_jobs_for_project(&project.id, 30).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|j| j.kind == "ai4net")
        .collect();
    let active_jobs: Vec<_> = jobs
        .iter()
        .filter(|j| matches!(j.status.as_str(), "queued" | "running"))
        .cloned()
        .collect();

    if let Some(obj) = status.as_object_mut() {
        obj.insert("projectId".into(), json!(project.id));
        obj.insert("projectName".into(), json!(project.name));
        obj.insert("repoPath".into(), json!(project.repo_path));
        obj.insert("sessionId".into(), json!(effective_session_id));
        obj.insert("recentRuns".into(), json!(state.recent_runs));
        obj.insert("activeJobs".into(), json!(active_jobs));
    }
    cache.insert(&project.id, status.clone());
    Ok(status)
}

pub fn run_deterministic_tool(
    project: &LocalProject,
    tool_name: &str,
    arguments: &Value,
) -> Result<Value> {
    let args_str = serde_json::to_string(arguments)?;
    let result = run_engine_cli(
        Some(project),
        &[
            "run".to_string(),
            "--tool".to_string(),
            tool_name.to_string(),
            "--args".to_string(),
            args_str,
        ],
    )?;
    record_recent_run(project, tool_name, &result);
    invalidate_workspace_status_cache(&project.id);
    Ok(result)
}

pub fn list_reviews(project: &LocalProject) -> Result<Value> {
    run_engine_cli(Some(project), &["list-reviews".to_string()])
}

pub fn get_review(project: &LocalProject, file_id: &str) -> Result<Value> {
    run_engine_cli(
        Some(project),
        &[
            "get-review".to_string(),
            "--file-id".to_string(),
            file_id.to_string(),
        ],
    )
}

pub fn mutate_card(
    project: &LocalProject,
    card_id: &str,
    target_status: &str,
    expected_sha256: &str,
    note: &str,
) -> Result<Value> {
    let res = run_engine_cli(
        Some(project),
        &[
            "mutate-card".to_string(),
            "--card-id".to_string(),
            card_id.to_string(),
            "--status".to_string(),
            target_status.to_string(),
            "--sha256".to_string(),
            expected_sha256.to_string(),
            "--note".to_string(),
            note.to_string(),
        ],
    )?;
    invalidate_workspace_status_cache(&project.id);
    Ok(res)
}

pub fn rollback_kb(
    project: &LocalProject,
    snapshot: &str,
    expected_sha256: &str,
) -> Result<Value> {
    let res = run_engine_cli(
        Some(project),
        &[
            "rollback-kb".to_string(),
            "--snapshot".to_string(),
            snapshot.to_string(),
            "--sha256".to_string(),
            expected_sha256.to_string(),
        ],
    )?;
    invalidate_workspace_status_cache(&project.id);
    Ok(res)
}

pub fn preview_artifact(
    project: &LocalProject,
    rel_path: &str,
    offset: usize,
    limit: usize,
) -> Result<Value> {
    run_engine_cli(
        Some(project),
        &[
            "preview-artifact".to_string(),
            "--path".to_string(),
            rel_path.to_string(),
            "--offset".to_string(),
            offset.to_string(),
            "--limit".to_string(),
            limit.to_string(),
        ],
    )
}

pub fn resolve_output_artifact_path(project: &LocalProject, rel_path: &str) -> Result<PathBuf> {
    let out_root = crate::paths::canonicalize(&project_outputs_dir(project))
        .map_err(|e| anyhow!("无法访问 outputs 目录：{e}"))?;
    let trimmed = rel_path.trim().trim_start_matches("./");
    let stripped = trimmed.strip_prefix("outputs/").unwrap_or(trimmed);
    let candidate = out_root.join(stripped);
    let resolved = crate::paths::canonicalize(&candidate)
        .map_err(|e| anyhow!("产物文件不存在：{rel_path} ({e})"))?;
    if !resolved.starts_with(&out_root) || !resolved.is_file() {
        return Err(anyhow!("非法产物路径：{rel_path}"));
    }
    Ok(resolved)
}

pub fn run_mcp_stdio(project: Option<&LocalProject>) -> Result<()> {
    let pkg_dir = resolve_package_dir()?;
    let python = resolve_python_executable(&pkg_dir);
    let mut cmd = std::process::Command::new(&python);
    cmd.env("PYTHONUTF8", "1");
    cmd.env("PYTHONPATH", &pkg_dir);
    if let Some(proj) = project {
        cmd.env("ORX_AI4NET_PROJECT_ROOT", &proj.repo_path);
        cmd.env("AI4NET_OUTPUT_ROOT", project_outputs_dir(proj));
        cmd.current_dir(&proj.repo_path);
    }
    let status = cmd
        .arg(pkg_dir.join("mcp_server.py"))
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()?;
    if !status.success() {
        return Err(anyhow!("orx-ai4net MCP 服务退出：{status}"));
    }
    Ok(())
}
