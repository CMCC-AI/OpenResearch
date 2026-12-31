use super::*;

// --- locale settings --------------------------------------------------------

pub(super) async fn locale_settings(
    crate::locale::RequestLocale(header_locale): crate::locale::RequestLocale,
) -> ApiResult {
    let persisted = crate::local_settings::persisted_dashboard_locale();
    let effective = crate::locale::Locale::effective_local();
    Ok(Json(json!({
        "locale": effective.as_tag(),
        "persisted": persisted,
        "requestLocale": header_locale.as_tag(),
    })))
}

#[derive(Deserialize)]
pub(super) struct SetLocaleReq {
    locale: String,
}

pub(super) async fn set_locale_settings(Json(req): Json<SetLocaleReq>) -> ApiResult {
    let locale = crate::locale::Locale::from_tag(&req.locale)
        .ok_or_else(|| bad_request("Unsupported locale; expected \"en\" or \"zh-CN\"."))?;
    let tag = locale.as_tag().to_string();
    let saved_tag = tag.clone();
    tokio::task::spawn_blocking(move || {
        crate::local_settings::set_persisted_dashboard_locale(Some(saved_tag))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("locale task failed: {e}")))?
    .map_err(|e| ApiError::from(anyhow!("Failed to save locale setting: {e}")))?;
    crate::locale::notify_locale_change(locale);
    Ok(Json(json!({ "locale": tag })))
}

// --- env var settings -------------------------------------------------------

/// Everything in `~/.openresearch/env`, values masked. `inProcessEnv` flags
/// keys that are also set in orx up's own environment (which wins at runtime).
fn env_settings_json() -> Value {
    let vars: Vec<Value> = crate::config::list_synced_env()
        .iter()
        .map(|(key, value)| {
            json!({
                "key": key,
                "maskedValue": mask_token(value),
                "inProcessEnv": std::env::var_os(key).is_some(),
            })
        })
        .collect();
    json!({ "vars": vars })
}

pub(super) async fn env_settings() -> ApiResult {
    tokio::task::spawn_blocking(|| Ok(Json(env_settings_json())))
        .await
        .map_err(|e| ApiError::from(anyhow!("env task failed: {e}")))?
}

#[derive(Deserialize)]
pub(super) struct SetEnvVarReq {
    key: String,
    value: String,
}

fn valid_env_key(key: &str) -> bool {
    !key.is_empty()
        && !key.starts_with(|c: char| c.is_ascii_digit())
        && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub(super) async fn set_env_var(Json(req): Json<SetEnvVarReq>) -> ApiResult {
    let key = req.key.trim().to_string();
    let value = req.value.trim().to_string();
    if !valid_env_key(&key) {
        return Err(bad_request(
            "key must be letters, digits or _, not starting with a digit",
        ));
    }
    if crate::local::shell_env::IMPORTED.contains(&key.as_str()) {
        return Err(bad_request(format!(
            "{key} is reserved by MobileSci. To change it, set {key} in your shell and restart MobileSci."
        )));
    }
    if value.is_empty() {
        return Err(bad_request("value is required"));
    }
    tokio::task::spawn_blocking(move || {
        crate::config::write_synced_env_var(&key, &value)?;
        Ok(Json(env_settings_json()))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("env task failed: {e}")))?
}

pub(super) async fn delete_env_var(Path(key): Path<String>) -> ApiResult {
    if !valid_env_key(&key) {
        return Err(bad_request("invalid key"));
    }
    tokio::task::spawn_blocking(move || {
        crate::config::remove_synced_env_var(&key)?;
        Ok(Json(env_settings_json()))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("env task failed: {e}")))?
}

// --- git settings -----------------------------------------------------------

fn git_out(args: &[&str]) -> Option<String> {
    let out = local::git::git_command().args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!s.is_empty()).then_some(s)
}

fn git_settings_json(github_status: local::github::Status) -> Value {
    json!({
        "gitVersion": git_out(&["--version"]),
        "userName": git_out(&["config", "--global", "user.name"]),
        "userEmail": git_out(&["config", "--global", "user.email"]),
        "ghInstalled": github_status.installed,
        "githubAuthenticated": github_status.authenticated,
    })
}

fn project_defaults_json(github_status: local::github::Status) -> Value {
    json!({
        "githubForNewProjects": crate::config::github_for_new_projects(),
        "githubDefaultPromptSeen": crate::config::github_default_prompt_seen(),
        "ghInstalled": github_status.installed,
        "githubAuthenticated": github_status.authenticated,
    })
}

pub(super) async fn project_defaults() -> ApiResult {
    Ok(Json(project_defaults_json(local::github::status().await)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SetProjectDefaultsReq {
    github_for_new_projects: bool,
    #[serde(default)]
    github_default_prompt_seen: Option<bool>,
}

pub(super) async fn set_project_defaults(Json(req): Json<SetProjectDefaultsReq>) -> ApiResult {
    let github_status = local::github::status().await;
    if req.github_for_new_projects && !github_status.authenticated {
        return Err(bad_request(
            "Connect GitHub before enabling it by default for new projects.",
        ));
    }
    crate::config::set_github_for_new_projects(req.github_for_new_projects)?;
    if let Some(seen) = req.github_default_prompt_seen {
        crate::config::set_github_default_prompt_seen(seen)?;
    }
    Ok(Json(project_defaults_json(github_status)))
}

pub(super) async fn git_settings() -> ApiResult {
    let github_status = local::github::status().await;
    tokio::task::spawn_blocking(move || Ok(Json(git_settings_json(github_status))))
        .await
        .map_err(|e| ApiError::from(anyhow!("git task failed: {e}")))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SetGitSettingsReq {
    user_name: Option<String>,
    user_email: Option<String>,
}

pub(super) async fn set_git_settings(Json(req): Json<SetGitSettingsReq>) -> ApiResult {
    let name = req.user_name.map(|s| s.trim().to_string());
    let email = req.user_email.map(|s| s.trim().to_string());
    if name.as_deref().is_none_or(str::is_empty) && email.as_deref().is_none_or(str::is_empty) {
        return Err(bad_request(
            "nothing to update: pass userName and/or userEmail",
        ));
    }
    let github_status = local::github::status().await;
    tokio::task::spawn_blocking(move || {
        for (key, value) in [("user.name", name), ("user.email", email)] {
            if let Some(v) = value.filter(|v| !v.is_empty()) {
                let ok = local::git::git_command()
                    .args(["config", "--global", key, &v])
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                if !ok {
                    return Err(bad_request(format!("git config --global {key} failed")));
                }
            }
        }
        Ok(Json(git_settings_json(github_status)))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("git task failed: {e}")))?
}

fn profile_settings_json() -> Value {
    json!(crate::local_settings::load_profile())
}

pub(super) async fn profile_settings() -> ApiResult {
    tokio::task::spawn_blocking(|| Ok(Json(profile_settings_json())))
        .await
        .map_err(|e| ApiError::from(anyhow!("profile task failed: {e}")))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SetProfileReq {
    #[serde(default)]
    pub(super) research_areas: Vec<String>,
    #[serde(default)]
    pub(super) other_area: Option<String>,
    #[serde(default)]
    pub(super) background: Option<String>,
    #[serde(default)]
    pub(super) papers: Vec<crate::local_settings::ProfilePaper>,
}

pub(super) fn profile_settings_update(
    req: SetProfileReq,
    current: crate::local_settings::ResearchProfile,
) -> std::result::Result<crate::local_settings::ResearchProfile, ApiError> {
    if req.research_areas.is_empty() {
        Ok(crate::local_settings::ResearchProfile {
            research_areas: current.research_areas,
            other_area: current.other_area,
            background: req.background.filter(|value| !value.trim().is_empty()),
            papers: req.papers,
        })
    } else {
        normalize_research_profile(
            req.research_areas,
            req.other_area,
            req.background,
            req.papers,
        )
    }
}

pub(super) async fn set_profile_settings(Json(req): Json<SetProfileReq>) -> ApiResult {
    let profile = profile_settings_update(req, crate::local_settings::load_profile())?;
    tokio::task::spawn_blocking(move || {
        crate::local_settings::set_profile(profile)
            .map_err(|e| ApiError::from(anyhow!("could not save profile: {e}")))?;
        Ok(Json(profile_settings_json()))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("profile task failed: {e}")))?
}

pub(super) async fn ui_state() -> ApiResult {
    tokio::task::spawn_blocking(|| -> Result<Json<Value>> {
        Ok(Json(json!(Store::open()?.ui_state()?)))
    })
    .await
    .map_err(|error| ApiError::from(anyhow!("UI state task failed: {error}")))?
    .map_err(ApiError::from)
}

pub(super) async fn project_ui_state(Path(id): Path<String>) -> ApiResult {
    tokio::task::spawn_blocking(move || -> ApiResult {
        let store = Store::open()?;
        store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        Ok(Json(json!(store.project_workspace_state(&id)?)))
    })
    .await
    .map_err(|error| ApiError::from(anyhow!("workspace task failed: {error}")))?
}

pub(super) async fn set_project_ui_state(
    Path(id): Path<String>,
    Json(workspace): Json<WorkspaceState>,
) -> ApiResult {
    workspace.validate().map_err(bad_request)?;
    tokio::task::spawn_blocking(move || -> ApiResult {
        if !Store::open()?.set_project_workspace_state(&id, &workspace)? {
            return Err(not_found("project"));
        }
        Ok(Json(json!(workspace)))
    })
    .await
    .map_err(|error| ApiError::from(anyhow!("workspace task failed: {error}")))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SetUiStateReq {
    #[serde(default)]
    pub(super) tour_completed: Option<bool>,
    #[serde(default)]
    pub(super) preferred_agent: Option<StoredAgentSelectionReq>,
    pub(super) workspace: Option<GlobalWorkspaceState>,
    pub(super) preferred_autonomy: Option<Autonomy>,
    /// `provider/model`, or empty for the chat's own.
    pub(super) opencode_review_model: Option<String>,
    /// `provider/model` for one-sentence drafts, or empty for the chat's own.
    pub(super) draft_model: Option<String>,
    /// `provider/model` for paper discovery AI features, or empty for the configured default.
    pub(super) discover_model: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StoredAgentSelectionReq {
    harness: String,
    model: Option<String>,
    service_tier: Option<String>,
    permission_mode: Option<String>,
    reasoning_level: Option<String>,
}

pub(super) async fn set_ui_state(Json(mut req): Json<SetUiStateReq>) -> ApiResult {
    if let Some(workspace) = &req.workspace {
        workspace.validate().map_err(bad_request)?;
    }
    let review_model = validated_model_ref(
        req.opencode_review_model.take(),
        "The Auto reviewer must be a model in provider/model form",
    )?;
    let draft_model = validated_model_ref(
        req.draft_model.take(),
        "The draft model must be a model in provider/model form",
    )?;
    let discover_model = validated_model_ref(
        req.discover_model.take(),
        "论文发现模型必须为 provider/model 格式",
    )?;
    tokio::task::spawn_blocking(move || -> Result<Json<Value>> {
        let store = Store::open()?;
        let selection = req
            .preferred_agent
            .map(|selection| {
                if !local::harness::is_chat_harness(&selection.harness) {
                    return Err(anyhow!("unknown harness: {}", selection.harness));
                }
                let nonempty = |value: Option<String>| value.filter(|item| !item.trim().is_empty());
                let permission_mode = nonempty(selection.permission_mode);
                let service_tier = nonempty(selection.service_tier);
                if permission_mode.as_deref().is_some_and(|mode| {
                    local::harness::permission_mode_for(&selection.harness, mode).is_none()
                }) {
                    return Err(anyhow!("invalid permission mode for selected harness"));
                }
                if service_tier.as_deref().is_some_and(|tier| {
                    local::harness::service_tier_for(&selection.harness, tier).is_none()
                }) {
                    return Err(anyhow!("invalid speed for selected harness"));
                }
                Ok(StoredAgentSelection {
                    harness: selection.harness.clone(),
                    model: nonempty(selection.model),
                    service_tier,
                    permission_mode: preferred_permission_mode(&selection.harness, permission_mode),
                    reasoning_level: nonempty(selection.reasoning_level),
                })
            })
            .transpose()?;
        if let Some(completed) = req.tour_completed {
            store.set_tour_completed(completed)?;
        }
        if let Some(selection) = selection {
            store.set_preferred_agent(&selection)?;
        }
        if let Some(autonomy) = req.preferred_autonomy {
            store.set_preferred_autonomy(autonomy)?;
        }
        if let Some(workspace) = req.workspace {
            store.set_global_workspace_state(&workspace)?;
        }
        if let Some(model) = review_model {
            store.set_opencode_review_model((!model.is_empty()).then_some(model.as_str()))?;
        }
        if let Some(model) = draft_model {
            store.set_draft_model((!model.is_empty()).then_some(model.as_str()))?;
        }
        if let Some(model) = discover_model {
            store.set_discover_model((!model.is_empty()).then_some(model.as_str()))?;
        }
        Ok(Json(json!(store.ui_state()?)))
    })
    .await
    .map_err(|error| ApiError::from(anyhow!("UI state task failed: {error}")))?
    .map_err(bad_request)
}

/// A `provider/model` preference, trimmed; empty means "inherit the chat's own".
fn validated_model_ref(
    value: Option<String>,
    message: &str,
) -> std::result::Result<Option<String>, ApiError> {
    let model = value.map(|model| model.trim().to_owned());
    if model.as_deref().is_some_and(|model| {
        !model.is_empty()
            && (model.len() > 200
                || model
                    .split_once('/')
                    .is_none_or(|(provider, id)| provider.is_empty() || id.is_empty()))
    }) {
        return Err(bad_request(message));
    }
    Ok(model)
}

/// The lit-source toggles as booleans (enabled = not in the disabled set).
fn lit_sources_json() -> Value {
    let disabled = crate::config::disabled_lit_sources();
    let enabled = |name: &str| !disabled.iter().any(|d| d == name);
    json!({
        "alphaxiv": enabled(crate::LitSource::Alphaxiv.as_str()),
        "openalex": enabled(crate::LitSource::Openalex.as_str()),
        "biorxiv": enabled(crate::LitSource::Biorxiv.as_str()),
        "pubmed": enabled(crate::LitSource::Pubmed.as_str()),
        "semanticscholar": enabled(crate::LitSource::Semanticscholar.as_str()),
        "huggingface": enabled(crate::LitSource::Huggingface.as_str()),
        "europepmc": enabled(crate::LitSource::Europepmc.as_str()),
        "dblp": enabled(crate::LitSource::Dblp.as_str()),
        "crossref": enabled(crate::LitSource::Crossref.as_str()),
        "core": enabled(crate::LitSource::Core.as_str()),
        "unpaywall": enabled(crate::LitSource::Unpaywall.as_str()),
    })
}

pub(super) async fn lit_sources_settings() -> ApiResult {
    tokio::task::spawn_blocking(|| Ok(Json(lit_sources_json())))
        .await
        .map_err(|e| ApiError::from(anyhow!("lit-sources task failed: {e}")))?
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
pub(super) struct SetLitSourcesReq {
    alphaxiv: bool,
    openalex: bool,
    biorxiv: bool,
    pubmed: bool,
    #[serde(default = "default_true")]
    semanticscholar: bool,
    #[serde(default = "default_true")]
    huggingface: bool,
    #[serde(default = "default_true")]
    europepmc: bool,
    #[serde(default = "default_true")]
    dblp: bool,
    #[serde(default = "default_true")]
    crossref: bool,
    #[serde(default = "default_true")]
    core: bool,
    #[serde(default = "default_true")]
    unpaywall: bool,
}

pub(super) async fn set_lit_sources_settings(Json(req): Json<SetLitSourcesReq>) -> ApiResult {
    tokio::task::spawn_blocking(move || {
        let mut disabled = Vec::new();
        for (enabled, source) in [
            (req.alphaxiv, crate::LitSource::Alphaxiv),
            (req.openalex, crate::LitSource::Openalex),
            (req.biorxiv, crate::LitSource::Biorxiv),
            (req.pubmed, crate::LitSource::Pubmed),
            (req.semanticscholar, crate::LitSource::Semanticscholar),
            (req.huggingface, crate::LitSource::Huggingface),
            (req.europepmc, crate::LitSource::Europepmc),
            (req.dblp, crate::LitSource::Dblp),
            (req.crossref, crate::LitSource::Crossref),
            (req.core, crate::LitSource::Core),
            (req.unpaywall, crate::LitSource::Unpaywall),
        ] {
            if !enabled {
                disabled.push(source.as_str().to_string());
            }
        }
        crate::local_settings::set_disabled_lit_sources(disabled)
            .map_err(|e| ApiError::from(anyhow!("could not save literature sources: {e}")))?;
        Ok(Json(lit_sources_json()))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("lit-sources task failed: {e}")))?
}

pub(super) async fn local_runtime() -> Json<Value> {
    let account_url = crate::local::platform_gateway::default_account_url();
    Json(json!({
        "kind": "local",
        "version": env!("CARGO_PKG_VERSION"),
        "accountUrl": account_url,
    }))
}

// --- desktop client settings (P1 + P2) --------------------------------------

fn desktop_platform_name() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(windows) {
        "windows"
    } else {
        "linux"
    }
}

fn desktop_settings_payload(desktop_app: bool, prefs: crate::desktop_prefs::DesktopPrefs) -> Value {
    json!({
        "desktopApp": desktop_app,
        "platform": desktop_platform_name(),
        "activeTasks": crate::desktop_prefs::active_tasks_count(),
        "defaultDownloadDir": crate::desktop_prefs::default_download_dir(),
        "prefs": prefs,
    })
}

pub(super) async fn desktop_settings(State(state): State<AppState>) -> ApiResult {
    let desktop_app = state.desktop_app;
    tokio::task::spawn_blocking(move || {
        Ok(Json(desktop_settings_payload(
            desktop_app,
            crate::desktop_prefs::load(),
        )))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("desktop settings task failed: {e}")))?
}

pub(super) async fn set_desktop_settings(
    State(state): State<AppState>,
    Json(patch): Json<crate::desktop_prefs::DesktopPrefsPatch>,
) -> ApiResult {
    let desktop_app = state.desktop_app;
    tokio::task::spawn_blocking(move || {
        let prev = crate::desktop_prefs::load();
        if let Some(enabled) = patch.launch_at_login {
            if enabled != prev.launch_at_login {
                crate::desktop_prefs::apply_launch_at_login(enabled)
                    .map_err(|e| bad_request(format!("更新开机自启失败：{e}")))?;
            }
        }
        let next = crate::desktop_prefs::update(patch).map_err(|e| bad_request(e.to_string()))?;
        Ok(Json(desktop_settings_payload(desktop_app, next)))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("desktop settings task failed: {e}")))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TestDesktopProxyReq {
    proxy_mode: crate::desktop_prefs::ProxyMode,
    proxy_protocol: crate::desktop_prefs::ProxyProtocol,
    proxy_host: String,
    proxy_port: u16,
    #[serde(default)]
    proxy_bypass: String,
}

pub(super) async fn test_desktop_proxy(Json(req): Json<TestDesktopProxyReq>) -> ApiResult {
    if let Err(err) = crate::desktop_prefs::proxy_url_for(
        req.proxy_mode,
        req.proxy_protocol,
        &req.proxy_host,
        req.proxy_port,
    ) {
        return Ok(Json(json!({
            "ok": false,
            "latencyMs": 0,
            "message": err.to_string(),
        })));
    }
    let target = {
        let account = crate::local::platform_gateway::default_account_url();
        if account.starts_with("https://") || account.starts_with("http://") {
            account
        } else {
            "https://api.openalex.org".to_string()
        }
    };
    let client = match crate::net::build_proxy_test_client(
        req.proxy_mode,
        req.proxy_protocol,
        &req.proxy_host,
        req.proxy_port,
        &req.proxy_bypass,
    )
    .timeout(Duration::from_secs(5))
    .build()
    {
        Ok(c) => c,
        Err(err) => {
            return Ok(Json(json!({
                "ok": false,
                "latencyMs": 0,
                "message": format!("代理客户端构建失败：{err}"),
            })));
        }
    };
    let start = std::time::Instant::now();
    match client.head(&target).send().await {
        Ok(resp) => {
            let ms = start.elapsed().as_millis() as u64;
            Ok(Json(json!({
                "ok": true,
                "latencyMs": ms,
                "message": format!("连接成功（HTTP {} · {}ms）", resp.status().as_u16(), ms),
            })))
        }
        Err(err) => {
            let ms = start.elapsed().as_millis() as u64;
            Ok(Json(json!({
                "ok": false,
                "latencyMs": ms,
                "message": format!("连接失败：{err}"),
            })))
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct OpenDesktopDirReq {
    target: String,
}

pub(super) async fn open_desktop_dir(Json(req): Json<OpenDesktopDirReq>) -> ApiResult {
    let dir = match req.target.as_str() {
        "data" => crate::store::data_dir(),
        "logs" => crate::store::data_dir().join("logs"),
        "downloads" => {
            let configured = crate::desktop_prefs::load().download_dir;
            if !configured.is_empty() {
                std::path::PathBuf::from(configured)
            } else {
                dirs::download_dir()
                    .or_else(dirs::home_dir)
                    .ok_or_else(|| bad_request("无法定位下载目录"))?
            }
        }
        _ => return Err(bad_request("无效的目录目标")),
    };
    tokio::task::spawn_blocking(move || {
        let _ = std::fs::create_dir_all(&dir);
        crate::editors::open_in_default_app(&dir)
            .map_err(|e| ApiError::from(anyhow!("无法打开目录：{e}")))?;
        Ok(Json(
            json!({ "ok": true, "path": dir.display().to_string() }),
        ))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("open dir task failed: {e}")))?
}
