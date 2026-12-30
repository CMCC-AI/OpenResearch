//! Metabolomics domain engine bridge — invokes `packages/metabolomics` deterministically
//! inside an OpenResearch project's managed workspace (local Python/R or `x86_64` Docker container).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{anyhow, Result};
use crate::local::model::LocalProject;
use crate::locale::Locale;
use crate::store::{now_ms, Store};

const WORKBENCH_STATE_FILE: &str = ".metabolomics-workbench.json";
const DEFAULT_ANALYSIS_IMAGE: &str = "mobilesci-metabolomics-analysis:latest";
const WORKSPACE_STATUS_CACHE_TTL: Duration = Duration::from_secs(4);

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

    fn get_fresh(&self, cache_key: &str) -> Option<Value> {
        let entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries
            .get(cache_key)
            .filter(|(ts, _)| ts.elapsed() < WORKSPACE_STATUS_CACHE_TTL)
            .map(|(_, val)| val.clone())
    }

    fn insert(&self, cache_key: &str, value: Value) {
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.insert(cache_key.to_string(), (Instant::now(), value));
    }

    fn invalidate(&self, project_id: &str) {
        let prefix = format!("{project_id}:");
        let mut entries = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        entries.retain(|k, _| k != project_id && !k.starts_with(&prefix));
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
    "report",
    "supplemental",
    "figures",
    "delivery",
    "pathway",
    "pathway_mapping",
    "differential",
    "qc",
    "metabolite_summary",
    "environmental_screening",
    "exposome_integration",
    "mechanism",
    "mechanism_review",
    "metadata",
];

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MountedDataset {
    pub path: String,
    pub label: String,
    pub added_at: i64,
    #[serde(default)]
    pub scan_summary: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkbenchState {
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub mounts: Vec<MountedDataset>,
    #[serde(default)]
    pub recent_runs: Vec<Value>,
    #[serde(default)]
    pub updated_at: i64,
}

#[derive(Debug)]
pub struct MetabolomicsConflict(pub String);

impl std::fmt::Display for MetabolomicsConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for MetabolomicsConflict {}

pub fn resolve_package_dir() -> Result<PathBuf> {
    if let Ok(explicit) = std::env::var("ORX_METABOLOMICS_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if path.join("orx_metabolomics.py").is_file() {
                return Ok(path);
            }
            return Err(anyhow!(
                "ORX_METABOLOMICS_DIR={} 缺少 orx_metabolomics.py",
                path.display()
            ));
        }
    }

    let mut candidates = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("packages/metabolomics"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("metabolomics"));
            candidates.push(exe_dir.join("packages/metabolomics"));
            candidates.push(exe_dir.join("../Resources/metabolomics"));
        }
        for ancestor in exe.ancestors() {
            candidates.push(ancestor.join("packages/metabolomics"));
        }
    }
    candidates.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("packages/metabolomics"));
    candidates.push(PathBuf::from("/opt/orx-metabolomics"));

    for candidate in candidates {
        if candidate.join("orx_metabolomics.py").is_file() {
            return Ok(candidate);
        }
    }
    Err(anyhow!(
        "未找到代谢组学引擎目录（packages/metabolomics 或 /opt/orx-metabolomics），请设置 ORX_METABOLOMICS_DIR。"
    ))
}

fn is_windows_store_python_stub(path: &Path) -> bool {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    lower.contains("\\microsoft\\windowsapps\\python")
        || lower.contains("/microsoft/windowsapps/python")
}

pub fn resolve_python_executable(package_dir: &Path) -> String {
    if let Some(override_py) = crate::local::discovery::python_override() {
        return override_py;
    }
    if let Ok(explicit) = std::env::var("ORX_METABOLOMICS_PYTHON") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let mut candidates = vec![
        package_dir.join(".venv/Scripts/python.exe"),
        package_dir.join(".venv/bin/python"),
    ];
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            candidates.push(exe_dir.join("python/python.exe"));
            candidates.push(exe_dir.join("python/bin/python3"));
            candidates.push(exe_dir.join("../Resources/python/bin/python3"));
        }
    }
    // 兼容本地开发时直接复用同级 Metabolomics-Agent 预配置虚拟环境（不跨平台硬编码依赖）。
    if let Some(parent_repo) = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent() {
        candidates.push(parent_repo.join("Metabolomics-Agent/.venv/Scripts/python.exe"));
        candidates.push(parent_repo.join("Metabolomics-Agent/.venv/bin/python"));
    }
    if cfg!(windows) {
        candidates.push(PathBuf::from(
            r"D:\Software\venv-metabolomics\Scripts\python.exe",
        ));
        candidates.push(PathBuf::from(r"D:\venv-metabolomics\Scripts\python.exe"));
        if let Some(home) = dirs::home_dir() {
            candidates.push(home.join("venv-metabolomics/Scripts/python.exe"));
        }
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let local_app = PathBuf::from(local_app);
            candidates.push(local_app.join("MobileSci/venv-metabolomics/Scripts/python.exe"));
            candidates.push(local_app.join("OpenResearch/venv-metabolomics/Scripts/python.exe"));
        }
    }
    for candidate in candidates {
        if candidate.is_file() {
            return candidate.to_string_lossy().into_owned();
        }
    }
    if cfg!(windows) {
        if let Some(path_var) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&path_var) {
                for name in ["python.exe", "python3.exe"] {
                    let candidate = dir.join(name);
                    if candidate.is_file() && !is_windows_store_python_stub(&candidate) {
                        return candidate.to_string_lossy().into_owned();
                    }
                }
            }
        }
        return "python".to_string();
    }
    "python3".to_string()
}

fn resolve_gateway_llm_env_if_unset(
    existing_overrides: &[(&str, String)],
    env_lookup: impl Fn(&str) -> Option<String>,
    gateway_config: impl FnOnce() -> Option<(String, String, String)>,
) -> Vec<(&'static str, String)> {
    let has_key = |name: &str| {
        existing_overrides
            .iter()
            .any(|(k, v)| *k == name && !v.trim().is_empty())
            || env_lookup(name).is_some_and(|v| !v.trim().is_empty())
    };
    if has_key("ORX_METABOLOMICS_API_KEY") || has_key("OPENAI_API_KEY") {
        return Vec::new();
    }
    let Some((base_url, api_key, model)) = gateway_config() else {
        return Vec::new();
    };
    if base_url.trim().is_empty() || api_key.trim().is_empty() || model.trim().is_empty() {
        return Vec::new();
    }
    vec![
        ("ORX_METABOLOMICS_BASE_URL", base_url),
        ("ORX_METABOLOMICS_API_KEY", api_key),
        ("ORX_METABOLOMICS_MODEL", model),
    ]
}

fn gateway_llm_env_overrides(existing_overrides: &[(&str, String)]) -> Vec<(&'static str, String)> {
    resolve_gateway_llm_env_if_unset(
        existing_overrides,
        |name| std::env::var(name).ok(),
        crate::local::platform_gateway::metabolomics_llm_env,
    )
}

pub(crate) fn apply_python_runtime_env(cmd: &mut std::process::Command) {
    cmd.env("PYTHONUTF8", "1");
    cmd.env("PYTHONIOENCODING", "utf-8");
    let overrides = crate::local::discovery::resolved_env_overrides();
    for (k, v) in &overrides {
        cmd.env(k, v);
    }
    for (k, v) in gateway_llm_env_overrides(&overrides) {
        cmd.env(k, v);
    }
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

pub fn is_long_running_tool(tool: &str) -> bool {
    matches!(
        tool,
        "convert_raw_data"
            | "run_msdial_annotation"
            | "run_metabolomics_qc"
            | "run_metabolomics_differential_analysis"
            | "run_metabolomics_pathway_analysis"
            | "retrieve_mechanism_knowledge"
            | "extract_mechanism_relations"
            | "analyze_exposome_integration"
            | "generate_metabolomics_figures"
            | "export_delivery_bundle"
    )
}

pub fn project_has_metabolomics_workspace(project: &LocalProject) -> bool {
    if workbench_state_path(project).is_file() {
        return true;
    }
    let out = project_outputs_dir(project);
    out.join("msdial").is_dir()
        || out.join("msconvert").is_dir()
        || out.join("metadata").join("sample_metadata.csv").is_file()
}

pub fn resolve_database_dir(package_dir: &Path) -> Option<PathBuf> {
    if let Some(override_dir) = crate::local::discovery::database_dir_override() {
        return Some(override_dir);
    }
    if let Some(explicit) =
        crate::local::shell_env::env_or_registry_var("METABOLOMICS_DATABASE_DIR")
    {
        let path = PathBuf::from(&explicit);
        if path.is_dir() {
            if path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("msdial_lib"))
            {
                if let Some(parent) = path.parent().filter(|parent| parent.is_dir()) {
                    return Some(parent.to_path_buf());
                }
            }
            return Some(path);
        }
    }
    let pkg_db = package_dir.join("database");
    if pkg_db.join("msdial_lib").is_dir()
        && std::fs::read_dir(pkg_db.join("msdial_lib"))
            .map(|mut d| {
                d.any(|e| {
                    e.ok()
                        .is_some_and(|f| f.path().extension().is_some_and(|x| x == "msp"))
                })
            })
            .unwrap_or(false)
    {
        return Some(pkg_db);
    }
    if let Some(parent_repo) = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent() {
        let sibling_db = parent_repo.join("Metabolomics-Agent/database");
        if sibling_db.join("msdial_lib").is_dir() {
            return Some(sibling_db);
        }
    }
    if pkg_db.is_dir() {
        return Some(pkg_db);
    }
    None
}

pub fn project_workspace_root(project: &LocalProject) -> PathBuf {
    PathBuf::from(&project.repo_path)
}

pub fn project_outputs_dir(project: &LocalProject) -> PathBuf {
    project_workspace_root(project).join("outputs")
}

fn workbench_state_path(project: &LocalProject) -> PathBuf {
    project_outputs_dir(project).join(WORKBENCH_STATE_FILE)
}

pub fn load_workbench_state(project: &LocalProject) -> Result<WorkbenchState> {
    let path = workbench_state_path(project);
    if !path.is_file() {
        return Ok(WorkbenchState::default());
    }
    let raw = std::fs::read_to_string(&path)?;
    Ok(serde_json::from_str(&raw)?)
}

pub fn ensure_workbench_state(project: &LocalProject) -> Result<WorkbenchState> {
    if workbench_state_path(project).is_file() {
        return load_workbench_state(project);
    }
    let mut state = WorkbenchState::default();
    save_workbench_state(project, &mut state)?;
    Ok(state)
}

pub fn save_workbench_state(project: &LocalProject, state: &mut WorkbenchState) -> Result<()> {
    let out_dir = project_outputs_dir(project);
    std::fs::create_dir_all(&out_dir)?;
    state.updated_at = now_ms();
    let path = workbench_state_path(project);
    let tmp = out_dir.join(format!(
        ".{WORKBENCH_STATE_FILE}.{}.tmp",
        uuid::Uuid::new_v4()
    ));
    std::fs::write(&tmp, serde_json::to_vec_pretty(state)?)?;
    std::fs::rename(&tmp, &path)?;
    Ok(())
}

pub fn resolve_project_for_context(
    store: &Store,
    explicit_project: Option<&str>,
) -> Result<LocalProject> {
    if let Some(id) = explicit_project.map(str::trim).filter(|s| !s.is_empty()) {
        return store
            .get_local_project(id)?
            .ok_or_else(|| anyhow!("未找到项目：{id}"));
    }
    if let Some(session_id) = crate::local::chat::launching_chat_session() {
        if let Some(session) = store.get_chat_session(&session_id)? {
            if let Some(project) = store.get_local_project(&session.project_id)? {
                return Ok(project);
            }
        }
    }
    let projects = store.list_local_projects()?;
    projects
        .into_iter()
        .find(|p| p.id != crate::local::projects::QUICK_CHAT_PROJECT_ID)
        .ok_or_else(|| anyhow!("请先通过 --project 指定一个本地研究项目。"))
}

fn build_input_roots(
    project: &LocalProject,
    state: &WorkbenchState,
    db_dir: Option<&Path>,
) -> String {
    let mut roots = Vec::new();
    let mut seen = HashSet::new();
    let mut push = |p: String| {
        if !p.is_empty() && seen.insert(p.clone()) {
            roots.push(p);
        }
    };
    push(project.repo_path.clone());
    push(project_outputs_dir(project).to_string_lossy().into_owned());
    if let Some(db) = db_dir {
        push(db.to_string_lossy().into_owned());
    }
    for mount in &state.mounts {
        push(mount.path.clone());
    }
    if let Ok(existing) = std::env::var("METABOLOMICS_INPUT_ROOTS") {
        for chunk in existing.split(';') {
            let trimmed = chunk.trim();
            if !trimmed.is_empty() {
                push(trimmed.to_string());
            }
        }
    }
    roots.join(";")
}

pub fn container_mode_enabled() -> bool {
    std::env::var("ORX_METABOLOMICS_CONTAINER_MODE")
        .ok()
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("docker"))
}

pub fn analysis_container_image() -> String {
    std::env::var("ORX_METABOLOMICS_ANALYSIS_IMAGE")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| DEFAULT_ANALYSIS_IMAGE.to_string())
}

pub(crate) fn build_engine_command_for_locale(
    project: Option<&LocalProject>,
    state: Option<&WorkbenchState>,
    args: &[String],
    locale: Locale,
) -> Result<std::process::Command> {
    let pkg_dir = resolve_package_dir()?;
    let db_dir = resolve_database_dir(&pkg_dir);
    let is_en = locale == Locale::En;

    let cmd = if container_mode_enabled() {
        let project = project.ok_or_else(|| {
            anyhow!(if is_en {
                "Docker container mode requires an active project directory."
            } else {
                "Docker 容器模式需要绑定活动项目目录。"
            })
        })?;
        let st = state.cloned().unwrap_or_default();
        let mut docker = std::process::Command::new("docker");
        docker
            .arg("run")
            .arg("--rm")
            .arg("--platform=linux/amd64")
            .arg("-v")
            .arg(format!("{}:/workspace:rw", project.repo_path))
            .arg("-e")
            .arg(format!("ORX_LOCALE={}", locale.as_tag()))
            .arg("-e")
            .arg("ORX_METABOLOMICS_PROJECT_ROOT=/workspace")
            .arg("-e")
            .arg("METABOLOMICS_OUTPUT_ROOT=/workspace/outputs");
        let mut container_roots = vec!["/workspace".to_string(), "/workspace/outputs".to_string()];
        if let Some(db) = &db_dir {
            docker
                .arg("-v")
                .arg(format!("{}:/opt/metabolomics/database:ro", db.display()))
                .arg("-e")
                .arg("METABOLOMICS_DATABASE_DIR=/opt/metabolomics/database");
            container_roots.push("/opt/metabolomics/database".to_string());
        }
        for (idx, mount) in st.mounts.iter().enumerate() {
            let target = format!("/data/mount-{idx}");
            docker.arg("-v").arg(format!("{}:{target}:ro", mount.path));
            container_roots.push(target);
        }
        docker.arg("-e").arg(format!(
            "METABOLOMICS_INPUT_ROOTS={}",
            container_roots.join(";")
        ));
        for (k, v) in gateway_llm_env_overrides(&[]) {
            docker.arg("-e").arg(format!("{k}={v}"));
        }
        docker
            .arg(analysis_container_image())
            .arg("python3")
            .arg("/opt/orx-metabolomics/orx_metabolomics.py");
        for arg in args {
            docker.arg(arg);
        }
        docker
    } else {
        let python = resolve_python_executable(&pkg_dir);
        let mut py = std::process::Command::new(&python);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
            py.creation_flags(CREATE_NO_WINDOW);
        }
        apply_python_runtime_env(&mut py);
        py.env("ORX_LOCALE", locale.as_tag());
        py.arg(pkg_dir.join("orx_metabolomics.py"));
        for arg in args {
            py.arg(arg);
        }
        if let Some(db) = &db_dir {
            py.env("METABOLOMICS_DATABASE_DIR", db);
        }
        if let Some(proj) = project {
            let out_dir = project_outputs_dir(proj);
            let _ = std::fs::create_dir_all(&out_dir);
            let empty_state = WorkbenchState::default();
            let st = state.unwrap_or(&empty_state);
            py.env("ORX_METABOLOMICS_PROJECT_ROOT", &proj.repo_path);
            py.env("METABOLOMICS_OUTPUT_ROOT", &out_dir);
            py.env(
                "METABOLOMICS_INPUT_ROOTS",
                build_input_roots(proj, st, db_dir.as_deref()),
            );
            py.current_dir(&proj.repo_path);
        } else {
            py.current_dir(&pkg_dir);
        }
        py
    };
    Ok(cmd)
}

fn run_engine_cli(
    project: Option<&LocalProject>,
    state: Option<&WorkbenchState>,
    args: &[String],
    locale: Locale,
) -> Result<Value> {
    let mut cmd = build_engine_command_for_locale(project, state, args, locale)?;
    let is_en = locale == Locale::En;

    let output = cmd.stdin(Stdio::null()).output().map_err(|e| {
        anyhow!(if is_en {
            format!("Failed to start metabolomics engine: {e}")
        } else {
            format!("启动代谢组学引擎失败：{e}")
        })
    })?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if output.status.code() == Some(49) {
            if let Ok(parsed) = serde_json::from_str::<Value>(stderr.trim()) {
                if let Some(msg) = parsed.get("error").and_then(Value::as_str) {
                    return Err(crate::error::Error::new(MetabolomicsConflict(
                        msg.to_string(),
                    )));
                }
            }
            return Err(crate::error::Error::new(MetabolomicsConflict(
                stderr.trim().to_string(),
            )));
        }
        if let Ok(parsed) = serde_json::from_str::<Value>(stderr.trim()) {
            if let Some(msg) = parsed.get("error").and_then(Value::as_str) {
                return Err(anyhow!("{msg}"));
            }
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        return Err(anyhow!(
            "代谢组学引擎返回错误（退出码 {:?}）：{}{}",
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
        .map_err(|e| anyhow!("无法解析代谢组学引擎输出：{e}（原文：{}）", stdout.trim()))
}

pub fn check_environment(project: Option<&LocalProject>) -> Result<Value> {
    check_environment_for_locale(project, Locale::effective_local())
}

pub fn check_environment_for_locale(
    project: Option<&LocalProject>,
    locale: Locale,
) -> Result<Value> {
    let state = project.and_then(|p| load_workbench_state(p).ok());
    let mut env = run_engine_cli(project, state.as_ref(), &["check-env".to_string()], locale)?;
    if let Some(obj) = env.as_object_mut() {
        obj.insert(
            "executionMode".into(),
            json!(if container_mode_enabled() {
                "x86_64-docker"
            } else {
                "local"
            }),
        );
        obj.insert("containerImage".into(), json!(analysis_container_image()));
    }
    Ok(env)
}

pub fn scan_inputs(project: Option<&LocalProject>, dir: &str) -> Result<Value> {
    scan_inputs_for_locale(project, dir, Locale::effective_local())
}

pub fn scan_inputs_for_locale(
    project: Option<&LocalProject>,
    dir: &str,
    locale: Locale,
) -> Result<Value> {
    let state = project.and_then(|p| load_workbench_state(p).ok());
    run_engine_cli(
        project,
        state.as_ref(),
        &[
            "scan-inputs".to_string(),
            "--path".to_string(),
            dir.to_string(),
        ],
        locale,
    )
}

pub fn mount_dataset(
    project: &LocalProject,
    dir: &str,
    label: Option<&str>,
) -> Result<WorkbenchState> {
    mount_dataset_for_locale(project, dir, label, Locale::effective_local())
}

pub fn mount_dataset_for_locale(
    project: &LocalProject,
    dir: &str,
    label: Option<&str>,
    locale: Locale,
) -> Result<WorkbenchState> {
    let is_en = locale == Locale::En;
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return Err(anyhow!(if is_en {
            "Data directory path cannot be empty."
        } else {
            "数据目录路径不能为空"
        }));
    }
    let canonical = crate::paths::canonicalize(Path::new(trimmed)).map_err(|e| {
        anyhow!(if is_en {
            format!("Cannot access directory {trimmed}: {e}")
        } else {
            format!("无法访问目录 {trimmed}: {e}")
        })
    })?;
    if !canonical.is_dir() {
        return Err(anyhow!(if is_en {
            format!("Mount path must be a directory: {}", canonical.display())
        } else {
            format!("挂载路径必须是目录：{}", canonical.display())
        }));
    }
    let scan = scan_inputs_for_locale(Some(project), &canonical.to_string_lossy(), locale)?;
    let mut state = load_workbench_state(project)?;
    let canonical_str = canonical.to_string_lossy().into_owned();
    let display_label = label
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            canonical
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| canonical_str.clone())
        });

    state.mounts.retain(|m| m.path != canonical_str);
    state.mounts.insert(
        0,
        MountedDataset {
            path: canonical_str,
            label: display_label,
            added_at: now_ms(),
            scan_summary: Some(scan),
        },
    );
    save_workbench_state(project, &mut state)?;
    invalidate_workspace_status_cache(&project.id);
    Ok(state)
}

pub fn unmount_dataset(project: &LocalProject, path: &str) -> Result<WorkbenchState> {
    let mut state = load_workbench_state(project)?;
    let before = state.mounts.len();
    state.mounts.retain(|m| m.path != path);
    if state.mounts.len() == before {
        if let Ok(canonical) = crate::paths::canonicalize(Path::new(path)) {
            let c_str = canonical.to_string_lossy().into_owned();
            state.mounts.retain(|m| m.path != c_str);
        }
    }
    save_workbench_state(project, &mut state)?;
    invalidate_workspace_status_cache(&project.id);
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
        .and_then(|sessions| sessions.into_iter().find(|s| !s.archived))
        .map(|s| s.id)
}

pub(crate) fn resolve_workspace_session_id(
    has_workspace: bool,
    store: Option<&Store>,
    project_id: &str,
    saved_session_id: Option<&str>,
) -> Option<String> {
    if !has_workspace {
        return None;
    }
    match store {
        Some(store) => resolve_valid_session_id(store, project_id, saved_session_id),
        None => saved_session_id
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned),
    }
}

pub fn workspace_status(project: &LocalProject) -> Result<Value> {
    workspace_status_for_locale(project, Locale::effective_local())
}

pub fn workspace_status_for_locale(project: &LocalProject, locale: Locale) -> Result<Value> {
    let cache = workspace_status_cache();
    let cache_key = format!("{}:{}", project.id, locale.as_tag());
    if let Some(cached) = cache.get_fresh(&cache_key) {
        return Ok(cached);
    }
    // Single-flight lock per project prevents overlapping Python `workspace-status`
    // subprocess storms when a call takes longer than the frontend poll interval.
    let project_lock = cache.lock_for(&cache_key);
    let _guard = project_lock.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(cached) = cache.get_fresh(&cache_key) {
        return Ok(cached);
    }
    let state = load_workbench_state(project)?;
    let has_workspace = project_has_metabolomics_workspace(project);
    let mut status = run_engine_cli(
        Some(project),
        Some(&state),
        &["workspace-status".to_string()],
        locale,
    )?;
    let store = Store::open().ok();
    // Read-only invariant: never create `.metabolomics-workbench.json` or bind
    // an unrelated project's chat session during a status query.
    let effective_session_id = resolve_workspace_session_id(
        has_workspace,
        store.as_ref(),
        &project.id,
        state.session_id.as_deref(),
    );
    let jobs = store
        .as_ref()
        .and_then(|s| s.list_local_jobs_for_project(&project.id, 20).ok())
        .unwrap_or_default();
    let active_jobs: Vec<_> = jobs
        .iter()
        .filter(|j| matches!(j.status.as_str(), "queued" | "running"))
        .cloned()
        .collect();
    if let Some(obj) = status.as_object_mut() {
        if let Some(stages) = obj.get_mut("stages").and_then(Value::as_array_mut) {
            overlay_active_jobs_onto_stages_for_locale(stages, &active_jobs, locale);
        }
        obj.insert("projectId".into(), json!(project.id));
        obj.insert("projectName".into(), json!(project.name));
        obj.insert("repoPath".into(), json!(project.repo_path));
        obj.insert("sessionId".into(), json!(effective_session_id));
        obj.insert("mounts".into(), json!(state.mounts));
        obj.insert("recentRuns".into(), json!(state.recent_runs));
        obj.insert("activeJobs".into(), json!(active_jobs));
    }
    cache.insert(&cache_key, status.clone());
    Ok(status)
}

#[cfg(test)]
fn overlay_active_jobs_onto_stages(
    stages: &mut [Value],
    active_jobs: &[crate::store::local_jobs::LocalJobRecord],
) {
    overlay_active_jobs_onto_stages_for_locale(stages, active_jobs, Locale::ZhCn);
}

fn overlay_active_jobs_onto_stages_for_locale(
    stages: &mut [Value],
    active_jobs: &[crate::store::local_jobs::LocalJobRecord],
    locale: Locale,
) {
    let is_en = locale == Locale::En;
    for stage in stages.iter_mut() {
        let Some(stage_obj) = stage.as_object_mut() else {
            continue;
        };
        let stage_id = stage_obj.get("id").and_then(Value::as_str).unwrap_or("");
        let active_job = match stage_id {
            "msconvert" => active_jobs
                .iter()
                .find(|j| j.tool_name == "convert_raw_data"),
            "msdial" => active_jobs
                .iter()
                .find(|j| j.tool_name == "run_msdial_annotation"),
            "qc" => active_jobs
                .iter()
                .find(|j| j.tool_name == "run_metabolomics_qc"),
            "differential" => active_jobs
                .iter()
                .find(|j| j.tool_name == "run_metabolomics_differential_analysis"),
            "pathway" => active_jobs
                .iter()
                .find(|j| j.tool_name == "run_metabolomics_pathway_analysis"),
            "mechanism" => active_jobs.iter().find(|j| {
                matches!(
                    j.tool_name.as_str(),
                    "retrieve_mechanism_knowledge"
                        | "extract_mechanism_relations"
                        | "analyze_exposome_integration"
                )
            }),
            "report" => active_jobs.iter().find(|j| {
                matches!(
                    j.tool_name.as_str(),
                    "generate_metabolomics_figures" | "export_delivery_bundle"
                )
            }),
            _ => None,
        };
        if let Some(job) = active_job {
            stage_obj.insert("status".into(), json!("running"));
            let existing_detail = stage_obj
                .get("detail")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let job_detail = match (
                job.message
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
                job.current_item
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty()),
            ) {
                (Some(msg), Some(item)) if !msg.contains(item) => Some(if is_en {
                    format!("{msg} (current: {item})")
                } else {
                    format!("{msg}（当前：{item}）")
                }),
                (Some(msg), _) => Some(msg.to_string()),
                (None, Some(item)) => Some(if is_en {
                    format!("Processing: {item}")
                } else {
                    format!("正在处理：{item}")
                }),
                (None, None) => job.phase.clone(),
            };
            // Prefer the manifest's feature-export detail when it is more specific, otherwise job message.
            let chosen = match (existing_detail, job_detail) {
                (Some(ed), Some(jd)) if ed.contains('/') && !jd.contains('/') => ed,
                (_, Some(jd)) => jd,
                (Some(ed), None) => ed,
                (None, None) => {
                    if is_en {
                        "Background job running".to_string()
                    } else {
                        "后台任务运行中".to_string()
                    }
                }
            };
            stage_obj.insert("detail".into(), json!(chosen));
        } else if stage_obj.get("status").and_then(Value::as_str) == Some("running")
            && stage_obj.get("stale").and_then(Value::as_bool) == Some(true)
        {
            stage_obj.insert("status".into(), json!("failed"));
            if stage_obj
                .get("detail")
                .and_then(Value::as_str)
                .is_none_or(|s| s.trim().is_empty())
            {
                stage_obj.insert(
                    "detail".into(),
                    json!(if is_en {
                        "Detected an incomplete run record (process is no longer running with no recent updates)"
                    } else {
                        "检测到未正常结束的运行记录（进程已不在运行且无活动更新）"
                    }),
                );
            }
        }
    }
}

pub fn list_tools() -> Result<Value> {
    run_engine_cli(
        None,
        None,
        &["list-tools".to_string()],
        Locale::effective_local(),
    )
}

pub fn run_deterministic_tool(
    project: &LocalProject,
    tool_name: &str,
    arguments: &Value,
) -> Result<Value> {
    run_deterministic_tool_for_locale(project, tool_name, arguments, Locale::effective_local())
}

pub fn run_deterministic_tool_for_locale(
    project: &LocalProject,
    tool_name: &str,
    arguments: &Value,
    locale: Locale,
) -> Result<Value> {
    let mut state = load_workbench_state(project)?;
    let args_json = serde_json::to_string(arguments)?;
    let result = run_engine_cli(
        Some(project),
        Some(&state),
        &[
            "run-tool".to_string(),
            "--tool".to_string(),
            tool_name.to_string(),
            "--args-json".to_string(),
            args_json,
        ],
        locale,
    )?;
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
    Ok(result)
}

pub fn list_reviews(project: &LocalProject) -> Result<Value> {
    list_reviews_for_locale(project, Locale::effective_local())
}

pub fn list_reviews_for_locale(project: &LocalProject, locale: Locale) -> Result<Value> {
    let state = load_workbench_state(project)?;
    run_engine_cli(
        Some(project),
        Some(&state),
        &["review-list".to_string()],
        locale,
    )
}

pub fn get_review(
    project: &LocalProject,
    file_id: &str,
    offset: usize,
    limit: usize,
) -> Result<Value> {
    get_review_for_locale(project, file_id, offset, limit, Locale::effective_local())
}

pub fn get_review_for_locale(
    project: &LocalProject,
    file_id: &str,
    offset: usize,
    limit: usize,
    locale: Locale,
) -> Result<Value> {
    let state = load_workbench_state(project)?;
    run_engine_cli(
        Some(project),
        Some(&state),
        &[
            "review-get".to_string(),
            "--file-id".to_string(),
            file_id.to_string(),
            "--offset".to_string(),
            offset.to_string(),
            "--limit".to_string(),
            limit.to_string(),
        ],
        locale,
    )
}

pub fn save_review(project: &LocalProject, file_id: &str, payload: &Value) -> Result<Value> {
    save_review_for_locale(project, file_id, payload, Locale::effective_local())
}

pub fn save_review_for_locale(
    project: &LocalProject,
    file_id: &str,
    payload: &Value,
    locale: Locale,
) -> Result<Value> {
    let state = load_workbench_state(project)?;
    run_engine_cli(
        Some(project),
        Some(&state),
        &[
            "review-save".to_string(),
            "--file-id".to_string(),
            file_id.to_string(),
            "--payload-json".to_string(),
            serde_json::to_string(payload)?,
        ],
        locale,
    )
}

pub fn validate_review(project: &LocalProject, file_id: &str, sha256: &str) -> Result<Value> {
    validate_review_for_locale(project, file_id, sha256, Locale::effective_local())
}

pub fn validate_review_for_locale(
    project: &LocalProject,
    file_id: &str,
    sha256: &str,
    locale: Locale,
) -> Result<Value> {
    let state = load_workbench_state(project)?;
    run_engine_cli(
        Some(project),
        Some(&state),
        &[
            "review-validate".to_string(),
            "--file-id".to_string(),
            file_id.to_string(),
            "--sha256".to_string(),
            sha256.to_string(),
        ],
        locale,
    )
}

pub fn approve_review(project: &LocalProject, file_id: &str, payload: &Value) -> Result<Value> {
    approve_review_for_locale(project, file_id, payload, Locale::effective_local())
}

pub fn approve_review_for_locale(
    project: &LocalProject,
    file_id: &str,
    payload: &Value,
    locale: Locale,
) -> Result<Value> {
    let state = load_workbench_state(project)?;
    run_engine_cli(
        Some(project),
        Some(&state),
        &[
            "review-approve".to_string(),
            "--file-id".to_string(),
            file_id.to_string(),
            "--payload-json".to_string(),
            serde_json::to_string(payload)?,
        ],
        locale,
    )
}

pub fn preview_artifact(
    project: &LocalProject,
    rel_or_abs: &str,
    offset: usize,
    limit: usize,
) -> Result<Value> {
    preview_artifact_for_locale(
        project,
        rel_or_abs,
        offset,
        limit,
        Locale::effective_local(),
    )
}

pub fn preview_artifact_for_locale(
    project: &LocalProject,
    rel_or_abs: &str,
    offset: usize,
    limit: usize,
    locale: Locale,
) -> Result<Value> {
    let state = load_workbench_state(project)?;
    run_engine_cli(
        Some(project),
        Some(&state),
        &[
            "preview-artifact".to_string(),
            "--path".to_string(),
            rel_or_abs.to_string(),
            "--offset".to_string(),
            offset.to_string(),
            "--limit".to_string(),
            limit.to_string(),
        ],
        locale,
    )
}

pub fn resolve_output_artifact_path(project: &LocalProject, rel_or_abs: &str) -> Result<PathBuf> {
    resolve_output_artifact_path_for_locale(project, rel_or_abs, Locale::effective_local())
}

pub fn resolve_output_artifact_path_for_locale(
    project: &LocalProject,
    rel_or_abs: &str,
    locale: Locale,
) -> Result<PathBuf> {
    let is_en = locale == Locale::En;
    let out_root = crate::paths::canonicalize(project_outputs_dir(project)).map_err(|e| {
        anyhow!(if is_en {
            format!("Project outputs directory is inaccessible: {e}")
        } else {
            format!("项目输出目录不可访问：{e}")
        })
    })?;
    let candidate = Path::new(rel_or_abs);
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else if let Some(stripped) = rel_or_abs.strip_prefix("outputs/") {
        out_root.join(stripped)
    } else {
        PathBuf::from(&project.repo_path).join(candidate)
    };
    let resolved = crate::paths::canonicalize(&joined).map_err(|e| {
        anyhow!(if is_en {
            format!("Artifact file does not exist or is inaccessible: {e}")
        } else {
            format!("产物文件不存在或不可访问：{e}")
        })
    })?;
    if !resolved.starts_with(&out_root) {
        return Err(anyhow!(if is_en {
            "Security restriction: only files inside the project outputs/ directory are allowed."
        } else {
            "安全限制：仅允许访问当前项目 outputs/ 下的产物文件"
        }));
    }
    if !resolved.is_file() {
        return Err(anyhow!(if is_en {
            format!("Target is not a file: {}", resolved.display())
        } else {
            format!("目标不是文件：{}", resolved.display())
        }));
    }
    Ok(resolved)
}

pub fn run_mcp_stdio(project: Option<&LocalProject>) -> Result<()> {
    let pkg_dir = resolve_package_dir()?;
    let python = resolve_python_executable(&pkg_dir);
    let db_dir = resolve_database_dir(&pkg_dir);

    let mut cmd = std::process::Command::new(&python);
    apply_python_runtime_env(&mut cmd);
    cmd.arg(pkg_dir.join("mcp_server.py"));
    if let Some(db) = &db_dir {
        cmd.env("METABOLOMICS_DATABASE_DIR", db);
    }
    if let Some(proj) = project {
        let out_dir = project_outputs_dir(proj);
        let _ = std::fs::create_dir_all(&out_dir);
        let state = load_workbench_state(proj).unwrap_or_default();
        cmd.env("ORX_METABOLOMICS_PROJECT_ROOT", &proj.repo_path);
        cmd.env("METABOLOMICS_OUTPUT_ROOT", &out_dir);
        cmd.env(
            "METABOLOMICS_INPUT_ROOTS",
            build_input_roots(proj, &state, db_dir.as_deref()),
        );
        cmd.current_dir(&proj.repo_path);
    } else {
        cmd.current_dir(&pkg_dir);
    }

    let status = cmd
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .status()
        .map_err(|e| anyhow!("启动代谢组学 MCP 服务失败：{e}"))?;
    if !status.success() {
        return Err(anyhow!("代谢组学 MCP 服务退出异常（{:?}）", status.code()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_project(root: &Path) -> LocalProject {
        LocalProject {
            id: "meta-proj-1".into(),
            name: "代谢组学测试项目".into(),
            slug: "meta-proj-1".into(),
            github_owner: String::new(),
            github_repo: String::new(),
            github_sync_enabled: false,
            baseline_branch: "main".into(),
            repo_path: root.to_string_lossy().into_owned(),
            run_command: None,
            paper_id: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    #[test]
    fn resolves_packaged_engine_dir() {
        let dir = resolve_package_dir().expect("packages/metabolomics should resolve");
        assert!(dir.join("orx_metabolomics.py").is_file());
        assert!(dir.join("mcp_server.py").is_file());
    }

    #[test]
    fn mounts_and_artifact_bounds_stay_isolated_to_project_outputs() {
        let temp = std::env::temp_dir().join(format!("orx-meta-test-{}", uuid::Uuid::new_v4()));
        let proj_dir = temp.join("project");
        let raw_dir = temp.join("raw_data");
        std::fs::create_dir_all(proj_dir.join("outputs")).unwrap();
        std::fs::create_dir_all(&raw_dir).unwrap();
        std::fs::write(raw_dir.join("S01_POS.mzML"), "<mzML/>").unwrap();
        std::fs::write(proj_dir.join("outputs/report.md"), "# Test").unwrap();
        std::fs::write(proj_dir.join("secret.txt"), "outside-outputs").unwrap();

        let proj = sample_project(&proj_dir);
        let state = mount_dataset(&proj, raw_dir.to_str().unwrap(), Some("测试批")).unwrap();
        assert_eq!(state.mounts.len(), 1);
        assert_eq!(state.mounts[0].label, "测试批");

        let ok = resolve_output_artifact_path(&proj, "outputs/report.md").unwrap();
        assert!(ok.ends_with("report.md"));
        assert!(resolve_output_artifact_path(&proj, "secret.txt").is_err());
        assert!(resolve_output_artifact_path(&proj, "../raw_data/S01_POS.mzML").is_err());

        let after_unmount = unmount_dataset(&proj, &state.mounts[0].path).unwrap();
        assert!(after_unmount.mounts.is_empty());

        std::fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn gateway_llm_env_injects_only_when_explicit_keys_are_unset() {
        let injected = resolve_gateway_llm_env_if_unset(
            &[],
            |_| None,
            || {
                Some((
                    "https://gw.example.org/v1".into(),
                    "gw-tok".into(),
                    "qwen-plus".into(),
                ))
            },
        );
        assert_eq!(injected.len(), 3);
        assert_eq!(
            injected[0],
            (
                "ORX_METABOLOMICS_BASE_URL",
                "https://gw.example.org/v1".into()
            )
        );
        assert_eq!(injected[1], ("ORX_METABOLOMICS_API_KEY", "gw-tok".into()));
        assert_eq!(injected[2], ("ORX_METABOLOMICS_MODEL", "qwen-plus".into()));

        let skipped_env = resolve_gateway_llm_env_if_unset(
            &[],
            |k| (k == "OPENAI_API_KEY").then(|| "sk-user".into()),
            || panic!("should not query gateway when explicit env is set"),
        );
        assert!(skipped_env.is_empty());

        let skipped_override = resolve_gateway_llm_env_if_unset(
            &[("ORX_METABOLOMICS_API_KEY", "override-key".into())],
            |_| None,
            || panic!("should not query gateway when override is set"),
        );
        assert!(skipped_override.is_empty());
    }

    #[test]
    fn long_running_tools_and_stage_overlay_cover_downstream_stages() {
        assert!(is_long_running_tool("run_metabolomics_pathway_analysis"));
        assert!(is_long_running_tool("analyze_exposome_integration"));
        assert!(is_long_running_tool("generate_metabolomics_figures"));
        assert!(is_long_running_tool("export_delivery_bundle"));
        let mut stages = vec![
            json!({ "id": "qc", "status": "pending", "detail": null }),
            json!({ "id": "pathway", "status": "pending", "detail": null }),
            json!({ "id": "mechanism", "status": "pending", "detail": null }),
            json!({ "id": "report", "status": "pending", "detail": null }),
        ];
        let job = crate::store::local_jobs::LocalJobRecord {
            id: "j1".into(),
            project_id: "p1".into(),
            owner_user_id: None,
            kind: "metabolomics".into(),
            tool_name: "analyze_exposome_integration".into(),
            arguments_json: "{}".into(),
            status: "running".into(),
            phase: Some("running".into()),
            current_item: None,
            progress_percent: None,
            message: Some("计算暴露-代谢关联".into()),
            pid: None,
            log_path: None,
            result_json: None,
            error_text: None,
            created_at: 1,
            started_at: Some(1),
            updated_at: 1,
            finished_at: None,
        };
        overlay_active_jobs_onto_stages(&mut stages, &[job]);
        assert_eq!(stages[2]["status"], "running");
        assert_eq!(stages[2]["detail"], "计算暴露-代谢关联");
        assert_eq!(stages[0]["status"], "pending");
    }

    #[test]
    fn resolve_valid_session_id_falls_back_when_bound_session_was_deleted() {
        let dir = std::env::temp_dir().join(format!(
            "orx-meta-session-heal-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open_at(dir.clone()).unwrap();
        let proj = sample_project(&dir);
        store.create_local_project(&proj).unwrap();

        let kept = crate::store::StoredChatSession {
            id: "chat_kept".into(),
            project_id: proj.id.clone(),
            harness: "opencode".into(),
            native_session_id: None,
            title: Some("历史会话".into()),
            title_source: None,
            model: None,
            service_tier: None,
            permission_mode: None,
            plan_mode: false,
            plan_reset_pending: false,
            reasoning_level: None,
            archived: false,
            context_usage_json: None,
            bootstrap_context: None,
            goal: None,
            autonomy: Some("agentic".into()),
            active_leaf_id: None,
            parent_session_id: None,
            side_parent_session_id: None,
            side_parent_leaf_id: None,
            created_at: 10,
            updated_at: 20,
        };
        store.create_chat_session(&kept).unwrap();

        // Deleted session ID falls back to the surviving non-archived session.
        assert_eq!(
            resolve_valid_session_id(&store, &proj.id, Some("chat_deleted")).as_deref(),
            Some("chat_kept")
        );
        // Existing session ID is preserved verbatim.
        assert_eq!(
            resolve_valid_session_id(&store, &proj.id, Some("chat_kept")).as_deref(),
            Some("chat_kept")
        );
        // When no sessions remain, resolves cleanly to None instead of stale ID.
        store.delete_chat_session("chat_kept").unwrap();
        assert_eq!(
            resolve_valid_session_id(&store, &proj.id, Some("chat_deleted")),
            None
        );
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_workspace_session_id_never_exposes_non_metabolomics_project_sessions() {
        let dir = std::env::temp_dir().join(format!(
            "orx-meta-non-ws-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Store::open_at(dir.clone()).unwrap();
        let proj = sample_project(&dir);
        store.create_local_project(&proj).unwrap();

        let unrelated = crate::store::StoredChatSession {
            id: "chat_unrelated".into(),
            project_id: proj.id.clone(),
            harness: "opencode".into(),
            native_session_id: None,
            title: Some("无关历史任务".into()),
            title_source: None,
            model: None,
            service_tier: None,
            permission_mode: None,
            plan_mode: false,
            plan_reset_pending: false,
            reasoning_level: None,
            archived: false,
            context_usage_json: None,
            bootstrap_context: None,
            goal: None,
            autonomy: Some("agentic".into()),
            active_leaf_id: None,
            parent_session_id: None,
            side_parent_session_id: None,
            side_parent_leaf_id: None,
            created_at: 10,
            updated_at: 20,
        };
        store.create_chat_session(&unrelated).unwrap();

        assert!(!project_has_metabolomics_workspace(&proj));
        assert_eq!(
            resolve_workspace_session_id(false, Some(&store), &proj.id, None),
            None
        );
        assert_eq!(
            resolve_workspace_session_id(false, Some(&store), &proj.id, Some("chat_unrelated")),
            None
        );
        assert!(!workbench_state_path(&proj).exists());

        assert_eq!(
            resolve_workspace_session_id(true, Some(&store), &proj.id, Some("chat_unrelated"))
                .as_deref(),
            Some("chat_unrelated")
        );
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
