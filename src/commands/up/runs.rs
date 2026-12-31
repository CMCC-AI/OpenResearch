use super::*;

pub(super) async fn list_project_runs(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let runs: Vec<ApiRun> = store
            .list_runs_by_project(&id)?
            .iter()
            .map(ApiRun::from)
            .collect();
        Ok(Json(json!({ "runs": runs })))
    })
    .await
}

pub(super) async fn compute_backends() -> Json<Value> {
    Json(json!({ "backends": crate::compute::capabilities() }))
}

/// Dashboard requests omit `chat_session_id`; forwarded agent CLI requests use
/// it only for run attribution and wakeups.
#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateRunReq {
    invocation_context: Option<String>,
    #[serde(default)]
    telemetry_suppressed: bool,
    experiment_id: String,
    backend: Option<String>,
    cpus: Option<u32>,
    mem: Option<String>,
    flavor: Option<String>,
    host: Option<String>,
    container: Option<String>,
    #[serde(default)]
    no_container: bool,
    manifest: Option<String>,
    image: Option<String>,
    timeout: Option<String>,
    org: Option<String>,
    provider: Option<String>,
    disk: Option<i64>,
    #[serde(default)]
    force: bool,
    chat_session_id: Option<String>,
    agent_origin: Option<String>,
    /// Absent from dashboard callers; checked against orx up's own config dir.
    caller_config_dir: Option<std::path::PathBuf>,
}

impl CreateRunReq {
    pub(super) fn from_run_args(args: &crate::ExpRunArgs) -> Result<Self> {
        Ok(Self {
            telemetry_suppressed: true,
            invocation_context: args
                .invocation_identity()?
                .map(|identity| serde_json::to_string(&identity))
                .transpose()?,
            experiment_id: args.exp_id.clone(),
            backend: args.backend.clone(),
            cpus: args.cpus,
            mem: args.mem.clone(),
            flavor: args.flavor.clone(),
            host: args.host.clone(),
            container: args.container.clone(),
            no_container: args.no_container,
            manifest: args.manifest.clone(),
            image: args.image.clone(),
            timeout: args.timeout.clone(),
            org: args.org.clone(),
            provider: args.provider.clone(),
            disk: args.disk,
            force: args.force,
            chat_session_id: args.launching_chat_session(),
            agent_origin: args.agent_origin.clone(),
            caller_config_dir: Some(absolute_config_dir()),
        })
    }

    pub(super) fn into_run_args(self) -> crate::ExpRunArgs {
        let mut backend = self.backend;
        let mut flavor = self.flavor;
        local::apply_compute_default(&mut backend, &mut flavor);
        crate::ExpRunArgs {
            invocation_context: self.invocation_context,
            telemetry_suppressed: self.telemetry_suppressed,
            exp_id: self.experiment_id,
            disk: self.disk,
            provider: self.provider,
            backend: Some(backend.unwrap_or_else(|| "local".to_string())),
            flavor,
            org: self.org,
            host: self.host,
            container: self.container,
            no_container: self.no_container,
            manifest: self.manifest,
            image: self.image,
            timeout: self.timeout,
            cpus: self.cpus,
            mem: self.mem,
            force: self.force,
            chat_session_id: self.chat_session_id,
            agent_origin: self.agent_origin,
            forwarded: true,
        }
    }
}

#[derive(Deserialize)]
struct CreateRunResponse {
    run: ApiRun,
}

pub(crate) struct RunLaunchSummary {
    pub run_id: String,
    pub experiment_id: String,
    pub job_id: Option<String>,
    pub slurm_resources: Option<String>,
}

pub(super) async fn decode_local_response<T: serde::de::DeserializeOwned>(
    response: reqwest::Response,
    action: &str,
) -> Result<T> {
    let status = response.status();
    let body = response
        .bytes()
        .await
        .map_err(|error| anyhow!("orx up {action} response failed: {error}"))?;
    if !status.is_success() {
        let detail = serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|value| {
                value
                    .get("error")
                    .and_then(Value::as_str)
                    .map(|error| error.trim().to_string())
            })
            .unwrap_or_else(|| String::from_utf8_lossy(&body).trim().to_string());
        if detail.is_empty() {
            return Err(anyhow!("orx up could not {action}: HTTP {status}"));
        }
        if status.is_client_error() {
            return Err(anyhow!("{detail}"));
        }
        return Err(anyhow!("orx up could not {action}: {detail}"));
    }
    serde_json::from_slice(&body)
        .map_err(|error| anyhow!("orx up returned an invalid {action} response: {error}"))
}

fn local_client() -> Result<reqwest::Client> {
    crate::net::loopback_client()
        .connect_timeout(Duration::from_secs(3))
        .build()
        .map_err(|error| anyhow!("Could not create the orx up client: {error}"))
}

fn authenticate_up_request(builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    match std::env::var(local::chat::UP_AUTH_TOKEN_ENV)
        .ok()
        .filter(|token| !token.is_empty())
        .or_else(|| local::chat::up_auth_token().map(str::to_string))
    {
        Some(token) => builder.bearer_auth(token),
        None => builder,
    }
}

pub(crate) async fn submit_run_via_up(
    port: u16,
    args: &crate::ExpRunArgs,
) -> Result<RunLaunchSummary> {
    let request = CreateRunReq::from_run_args(args)?;
    let response =
        authenticate_up_request(local_client()?.post(format!("http://127.0.0.1:{port}/api/runs")))
            .json(&request)
            .send()
            .await
            .map_err(|error| anyhow!("Could not reach the trusted orx up process: {error}"))?;
    let response: CreateRunResponse = decode_local_response(response, "start the run").await?;
    let job_id = response
        .run
        .backend
        .as_ref()
        .and_then(|backend| backend.get("jobId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let slurm_resources = response
        .run
        .backend
        .and_then(|backend| serde_json::from_value(backend).ok())
        .and_then(|backend| local::slurm::requested_resources(&backend));
    Ok(RunLaunchSummary {
        run_id: response.run.id,
        experiment_id: args.exp_id.clone(),
        job_id,
        slurm_resources,
    })
}

pub(crate) async fn chat_request_via_up(
    port: u16,
    method: reqwest::Method,
    path: &str,
    body: &Value,
) -> Result<Value> {
    let response = authenticate_up_request(
        local_client()?.request(method, format!("http://127.0.0.1:{port}{path}")),
    )
    .json(body)
    .send()
    .await
    .map_err(|error| anyhow!("Could not reach the trusted OpenResearch server: {error}"))?;
    decode_local_response(response, "submit the chat request").await
}

pub(crate) async fn metabolomics_request_via_up(
    port: u16,
    method: reqwest::Method,
    path: &str,
    body: Option<&Value>,
) -> Result<Value> {
    let origin = format!("http://127.0.0.1:{port}");
    let mut req = authenticate_up_request(
        local_client()?
            .request(method, format!("{origin}{path}"))
            .header(reqwest::header::ORIGIN, &origin),
    );
    if let Some(payload) = body {
        req = req.json(payload);
    }
    let response = req.send().await.map_err(|error| {
        anyhow!("无法连接运行中的 OpenResearch 本地服务（端口 {port}）：{error}")
    })?;
    decode_local_response(response, "execute metabolomics job request").await
}

pub(crate) async fn ai4net_request_via_up(
    port: u16,
    method: reqwest::Method,
    path: &str,
    body: Option<&Value>,
) -> Result<Value> {
    let origin = format!("http://127.0.0.1:{port}");
    let mut req = authenticate_up_request(
        local_client()?
            .request(method, format!("{origin}{path}"))
            .header(reqwest::header::ORIGIN, &origin),
    );
    if let Some(payload) = body {
        req = req.json(payload);
    }
    let response = req.send().await.map_err(|error| {
        anyhow!("无法连接运行中的 OpenResearch 本地服务（端口 {port}）：{error}")
    })?;
    decode_local_response(response, "execute ai4net job request").await
}

#[derive(Debug, Deserialize)]
pub(crate) struct HarnessInstall {
    pub name: String,
    pub installed: bool,
}

/// `orx up`'s install evidence for `harness`, from its own PATH rather than the caller's.
pub(crate) async fn harness_install_via_up(port: u16, harness: &str) -> Result<HarnessInstall> {
    let response = authenticate_up_request(local_client()?.get(format!(
        "http://127.0.0.1:{port}/api/harnesses/{harness}/snapshot"
    )))
    .timeout(Duration::from_secs(10))
    .send()
    .await
    .map_err(|error| anyhow!("Could not reach the trusted orx up process: {error}"))?;
    decode_local_response(response, "check the harness").await
}

pub(crate) async fn cancel_run_via_up(port: u16, run_id: &str) -> Result<()> {
    let response = authenticate_up_request(
        local_client()?
            .post(format!("http://127.0.0.1:{port}/api/runs/{run_id}/cancel"))
            .json(&CancelRunReq {
                chat_session_id: local::chat::launching_chat_session(),
            }),
    )
    .send()
    .await
    .map_err(|error| anyhow!("Could not reach the trusted orx up process: {error}"))?;
    let _: Value = decode_local_response(response, "cancel the run").await?;
    Ok(())
}

/// Launching with orx up's settings after the caller checked its own would
/// submit to a different cluster or namespace than the one the caller tested.
/// A relative `XDG_CONFIG_HOME` names a different dir in each process's working directory.
pub(super) fn absolute_config_dir() -> std::path::PathBuf {
    let dir = crate::config::config_dir();
    std::path::absolute(&dir).unwrap_or(dir)
}

pub(super) fn require_caller_config_dir(
    caller: Option<&std::path::Path>,
    own: &std::path::Path,
) -> Result<()> {
    let Some(caller) = caller else {
        return Ok(());
    };
    let same = caller == own
        || crate::paths::canonicalize(caller)
            .ok()
            .zip(crate::paths::canonicalize(own).ok())
            .is_some_and(|(a, b)| a == b);
    if same {
        return Ok(());
    }
    let base = own.parent().unwrap_or(own);
    Err(anyhow!(
        "This command uses the compute settings in {}, but orx up launches runs with \
         the settings in {}. Set MOBILESCI_CONFIG_DIR to {} (or XDG_CONFIG_HOME to {}) \
         and re-run, or restart orx up from this environment.",
        caller.display(),
        own.display(),
        own.display(),
        base.display()
    ))
}

pub(super) async fn create_run(
    State(state): State<AppState>,
    Json(req): Json<CreateRunReq>,
) -> ApiResult {
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    require_caller_config_dir(req.caller_config_dir.as_deref(), &absolute_config_dir())
        .map_err(bad_request)?;
    let store = Store::open()?;
    let experiment = store
        .get_local_experiment(&req.experiment_id)?
        .ok_or_else(|| not_found("experiment"))?;
    let _admission = state
        .project_lifecycle
        .admit(&experiment.project_id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    // Dashboard callers may omit compute options; forwarded CLI requests arrive resolved.
    let args = req.into_run_args();
    crate::compute::validate_run_args(&args).map_err(bad_request)?;
    let run = crate::compute::submit(&args).await.map_err(bad_request)?;
    Ok(Json(json!({ "run": ApiRun::from(&run) })))
}

fn backend_for_run(
    run: &StoredRun,
) -> std::result::Result<Box<dyn crate::compute::ComputeBackend>, ApiError> {
    let descriptor =
        crate::jobs::BackendDescriptor::parse(&run.backend_json).map_err(bad_request)?;
    let id = descriptor
        .kind
        .strip_suffix("_job")
        .unwrap_or(&descriptor.kind);
    let id = if id == "k8s" { "k8s" } else { id };
    crate::compute::backend(id).map_err(bad_request)
}

pub(super) async fn get_run(Path(id): Path<String>) -> ApiResult {
    let run = Store::open()?
        .get_run(&id)?
        .ok_or_else(|| not_found("run"))?;
    let backend = backend_for_run(&run)?;
    let run = backend.status(&run).await.map_err(bad_request)?;
    if is_terminal(&run.status) {
        backend.cleanup(&run).await.map_err(bad_request)?;
    }
    Ok(Json(json!({ "run": ApiRun::from(&run) })))
}

/// Newest-first cap for the cross-project instances list. Generous: the store
/// is a local single-user SQLite db, so this only bounds pathological history.
const INSTANCES_LIMIT: usize = 500;

/// Every run across all projects (running first on the client), each tagged
/// with its owning project's name — the "instances" view of compute the agents
/// have spun up (Modal / HF / SSH / K8s), regardless of which project launched
/// it. Includes finished runs as history; the client surfaces live ones first.
pub(super) async fn list_instances() -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let names: HashMap<String, String> = store
            .list_local_projects()?
            .into_iter()
            .map(|p| (p.id, p.name))
            .collect();
        let mut instances: Vec<Value> = Vec::new();
        for run in store.list_runs(INSTANCES_LIMIT)? {
            // ApiRun is a plain serializable struct, so this can't realistically
            // fail; propagate rather than emit a malformed row if it ever does.
            let mut value = serde_json::to_value(ApiRun::from(&run))
                .map_err(|e| anyhow!("serialize run {}: {e}", run.id))?;
            if let (Some(obj), Some(name)) = (value.as_object_mut(), names.get(&run.project_id)) {
                obj.insert("projectName".into(), json!(name));
            }
            instances.push(value);
        }
        Ok(Json(json!({ "instances": instances })))
    })
    .await
}

/// Sent by `orx exp cancel`; the dashboard and older CLIs post no body.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CancelRunReq {
    chat_session_id: Option<String>,
}

pub(super) async fn cancel_run(
    State(state): State<AppState>,
    Path(id): Path<String>,
    req: Option<Json<CancelRunReq>>,
) -> ApiResult {
    reject_if_moving(&state)?;
    let store = Store::open()?;
    let run = local::local_run(&store, &id)?.ok_or_else(|| not_found("run"))?;
    // A terminal run must not gain a stale cancel_requested flag.
    if is_terminal(&run.status) {
        return Ok(Json(json!({ "ok": true, "alreadyTerminal": true })));
    }
    let reason = match req {
        Some(Json(req)) => crate::commands::exp::exp_cancel_reason(req.chat_session_id.as_deref()),
        None => "Cancel requested through orx up (dashboard or an older orx CLI).".into(),
    };
    let backend = backend_for_run(&run)?;
    backend.cancel(&run, &reason).await.map_err(bad_request)?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub(super) struct LogsQuery {
    cursor: Option<u64>,
}

pub(super) async fn run_logs(Path(id): Path<String>, Query(q): Query<LogsQuery>) -> ApiResult {
    let run = Store::open()?
        .get_run(&id)?
        .ok_or_else(|| not_found("run"))?;
    let batch = backend_for_run(&run)?
        .logs(&run, crate::compute::LogCursor(q.cursor.unwrap_or(0)))
        .await
        .map_err(bad_request)?;
    Ok(Json(json!(batch)))
}

#[derive(Deserialize)]
pub(super) struct LogQuery {
    offset: Option<u64>,
}

pub(super) async fn run_log(Path(id): Path<String>, Query(q): Query<LogQuery>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        store.get_run(&id)?.ok_or_else(|| not_found("run"))?;
        let offset = q.offset.unwrap_or(0);
        let chunk = read_log_from(&id, offset, 4_000_000);
        let next_offset = offset + chunk.len() as u64;
        Ok(Json(json!({
            "dataBase64": base64::engine::general_purpose::STANDARD.encode(&chunk),
            "nextOffset": next_offset,
            "eof": next_offset >= log_size(&id),
        })))
    })
    .await
}

// --- diffs ------------------------------------------------------------------
//
// Same payload shape as the OpenResearch api diff endpoints:
// `{diff, truncated, bytesRead, byteLimit}` with the raw unified-diff text.
// All of these shell out to git against the project's local clone, so they
// run on the blocking pool.

fn diff_json(d: local::git::DiffPayload) -> Value {
    json!({
        "diff": d.diff,
        "truncated": d.truncated,
        "bytesRead": d.bytes_read,
        "byteLimit": local::git::MAX_DIFF_BYTES,
    })
}

/// Cumulative diff of a run's commit vs its experiment's parent branch. A root
/// experiment on a distinct branch compares against the project's baseline.
pub(super) async fn run_diff(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let run = store.get_run(&id)?.ok_or_else(|| not_found("run"))?;
        let sha = run
            .commit_sha
            .clone()
            .ok_or_else(|| bad_request("run has no commit to diff"))?;
        let exp = store
            .get_local_experiment(&run.experiment_id)?
            .ok_or_else(|| not_found("experiment"))?;
        let project = store
            .get_local_project(&exp.project_id)?
            .ok_or_else(|| not_found("project"))?;
        let base = match exp.parent_experiment_id {
            Some(parent_id) => {
                store
                    .get_local_experiment(&parent_id)?
                    .ok_or_else(|| not_found("parent experiment"))?
                    .branch_name
            }
            None => project.baseline_branch.clone(),
        };
        let repo = std::path::Path::new(&project.repo_path);
        let payload = local::git::diff_range(repo, &base, &sha)?;
        Ok(Json(diff_json(payload)))
    })
    .await
}

/// Cumulative committed diff of an experiment branch vs its parent branch.
pub(super) async fn experiment_diff(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let exp = store
            .get_local_experiment(&id)?
            .ok_or_else(|| not_found("experiment"))?;
        let project = store
            .get_local_project(&exp.project_id)?
            .ok_or_else(|| not_found("project"))?;
        let base = match &exp.parent_experiment_id {
            Some(parent_id) => {
                store
                    .get_local_experiment(parent_id)?
                    .ok_or_else(|| not_found("parent experiment"))?
                    .branch_name
            }
            None => project.baseline_branch.clone(),
        };
        let repo = std::path::Path::new(&project.repo_path);
        Ok(Json(diff_json(local::git::diff_range(
            repo,
            &base,
            &exp.branch_name,
        )?)))
    })
    .await
}

/// Commits on the experiment branch: child experiments list `parent..branch`,
/// the baseline lists the branch's recent history.
pub(super) async fn experiment_commits(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let exp = store
            .get_local_experiment(&id)?
            .ok_or_else(|| not_found("experiment"))?;
        let project = store
            .get_local_project(&exp.project_id)?
            .ok_or_else(|| not_found("project"))?;
        let repo = std::path::Path::new(&project.repo_path);
        let commits = match &exp.parent_experiment_id {
            Some(pid) => {
                let parent = store
                    .get_local_experiment(pid)?
                    .ok_or_else(|| not_found("parent experiment"))?;
                local::git::list_commits_between(repo, &parent.branch_name, &exp.branch_name, 100)?
            }
            None if exp.branch_name != project.baseline_branch => local::git::list_commits_between(
                repo,
                &project.baseline_branch,
                &exp.branch_name,
                100,
            )?,
            None => local::git::list_commits(repo, &exp.branch_name, 25)?,
        };
        let commits: Vec<Value> = commits
            .iter()
            .map(|c| json!({ "sha": c.sha, "subject": c.subject, "committedAt": c.committed_at }))
            .collect();
        Ok(Json(json!({ "commits": commits })))
    })
    .await
}

pub(super) async fn experiment_commit_diff(Path((id, sha)): Path<(String, String)>) -> ApiResult {
    if !sha.chars().all(|c| c.is_ascii_hexdigit()) || sha.len() < 7 || sha.len() > 64 {
        return Err(bad_request("invalid commit sha"));
    }
    blocking_api(move || {
        let store = Store::open()?;
        let exp = store
            .get_local_experiment(&id)?
            .ok_or_else(|| not_found("experiment"))?;
        let project = store
            .get_local_project(&exp.project_id)?
            .ok_or_else(|| not_found("project"))?;
        let repo = std::path::Path::new(&project.repo_path);
        let payload = local::git::commit_diff(repo, &sha)?;
        Ok(Json(diff_json(payload)))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PrewarmStarterPromptsReq {
    name: String,
    paper_id: Option<String>,
    /// An existing folder the project will be created from.
    path: Option<String>,
    locale: Option<String>,
    starter_agent: Option<local::starter::Agent>,
}

/// Start generating starter prompts for a project the user is still naming in
/// the new-project form, so they are cached before the project exists.
pub(super) async fn prewarm_starter_prompts(
    Json(req): Json<PrewarmStarterPromptsReq>,
) -> ApiResult {
    blocking_api(move || {
        let name = req.name.trim().to_string();
        if name.is_empty() {
            return Err(bad_request("name is required"));
        }
        let paper_id = req
            .paper_id
            .as_deref()
            .map(crate::commands::paper::parse_paper_id)
            .filter(|id| !id.is_empty());
        let path = req
            .path
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty());
        local::starter::prewarm(
            name,
            paper_id,
            path,
            req.locale.unwrap_or_else(|| "en".to_string()),
            req.starter_agent,
        );
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

#[derive(Deserialize)]
pub(super) struct StarterPromptsQuery {
    /// Chat harness whose one-shot child writes the prompts; the composer's
    /// current pick. Unknown or missing = no prompts.
    harness: Option<String>,
    /// The composer's model, so the child runs on what the chat will use.
    model: Option<String>,
    /// UI locale the prompts are written in.
    locale: Option<String>,
}

/// Four starter prompts for the empty chat, written by a model that has read
/// the project (paper, README, code). Slow on a cache miss — one headless
/// model call — so the UI shows a placeholder while it waits. A blank project
/// with no profile to tailor to, or whose tailored prompts fail, is flagged so
/// the UI shows its pre-written prompts.
pub(super) async fn project_starter_prompts(
    Path(id): Path<String>,
    Query(q): Query<StarterPromptsQuery>,
) -> ApiResult {
    let (project, experiment_count) = tokio::task::spawn_blocking(move || {
        let store = Store::open()?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let experiment_count = store.list_experiments_by_project(&project.id)?.len();
        Ok::<_, ApiError>((project, experiment_count))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("starter task failed: {e}")))??;
    let harness = q
        .harness
        .as_deref()
        .map(str::trim)
        .filter(|h| local::harness::is_chat_harness(h));
    // Past "getting started" or no chat harness named: nothing to offer
    // (empty), as opposed to a harness that could not answer (null).
    let Some(harness) = harness.filter(|_| experiment_count == 0) else {
        return Ok(Json(json!({ "prompts": [], "blank": false })));
    };
    let locale = q.locale.as_deref().unwrap_or("en");
    let agent = local::starter::Agent {
        harness: harness.to_string(),
        model: q
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(String::from),
    };
    let (prompts, blank) = match local::starter::prompts(&project, &agent, locale).await {
        local::starter::Starter::Blank => (Some(Vec::new()), true),
        local::starter::Starter::Generated(prompts) => (prompts, false),
    };
    Ok(Json(json!({ "prompts": prompts, "blank": blank })))
}

/// Live uncommitted changes in the project's clone (the agent's working
/// tree), mapped back to the experiment whose branch is checked out.
pub(super) async fn project_working_tree(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let repo = std::path::Path::new(&project.repo_path);
        let (branch, payload) = local::git::working_tree_diff(repo)?;
        let experiment_id = match &branch {
            Some(b) => store
                .list_experiments_by_project(&project.id)?
                .into_iter()
                .find(|e| &e.branch_name == b)
                .map(|e| e.id),
            None => None,
        };
        Ok(Json(json!({
            "branch": branch,
            "experimentId": experiment_id,
            "diff": payload.diff,
            "truncated": payload.truncated,
        })))
    })
    .await
}

/// Live view of one chat session's private worktree — what the agent has
/// changed, before any run exists. Unlike `project_working_tree` (clone-scoped,
/// diffed against HEAD), the session worktree starts detached on the baseline
/// tip and the agent commits to experiment branches, so "what it changed" is
/// the working tree diffed against the merge-base of the baseline and HEAD; a
/// bare HEAD diff would hide every committed edit. Read-only throughout: no
/// index-touching (`git add -N`) that would mutate the agent's checkout.
///
/// A never-started session (worktree is lazy) or a pruned worktree degrades to
/// `resolve_checkout_root`'s clone fallback; we report `{ exists: false }`
/// rather than pass off the clone's contents as the session's work.
pub(super) async fn session_worktree(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let session = store
            .get_chat_session(&id)?
            .ok_or_else(|| not_found("chat session"))?;
        let project = store
            .get_local_project(&session.project_id)?
            .ok_or_else(|| not_found("project"))?;
        let (root, root_kind) = resolve_checkout_root(&store, &project, Some(&id))?;
        if root_kind != "worktree" {
            return Ok(Json(json!({ "exists": false })));
        }
        let branch = local::git::current_branch(&root);
        // Diff against the merge-base of the baseline tip and HEAD — the fork
        // point of the agent's work. Every step that can't resolve (unrelated
        // histories, unborn HEAD) falls back to HEAD, so
        // the diff degrades to "uncommitted only" rather than erroring.
        let baseline = &project.baseline_branch;
        let base =
            local::git::merge_base(&root, baseline, "HEAD")?.unwrap_or_else(|| "HEAD".to_string());
        let files = local::git::changed_files(&root, &base)?;
        let payload = local::git::working_tree_diff_against(&root, Some(&base))?;
        Ok(Json(json!({
            "exists": true,
            "branch": branch,
            "baselineBranch": baseline,
            "baseSha": base,
            "files": files,
            "diff": diff_json(payload),
        })))
    })
    .await
}

/// The Run entity the API serves: StoredRun with `backend_json` parsed into an
/// object and cancellation intent exposed for pending UI state.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ApiRun {
    id: String,
    experiment_id: String,
    project_id: String,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    backend: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    commit_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result_markdown: Option<String>,
    created_at: i64,
    updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    ended_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_code: Option<i64>,
    cancel_requested: bool,
}

impl From<&StoredRun> for ApiRun {
    fn from(run: &StoredRun) -> Self {
        Self {
            id: run.id.clone(),
            experiment_id: run.experiment_id.clone(),
            project_id: run.project_id.clone(),
            status: run.status.clone(),
            backend: serde_json::from_str(&run.backend_json).ok(),
            command: Some(run.command.clone()).filter(|c| !c.is_empty()),
            commit_sha: run.commit_sha.clone(),
            result_markdown: run.result_markdown.clone(),
            created_at: run.created_at,
            updated_at: run.updated_at,
            ended_at: run.ended_at,
            exit_code: run.exit_code,
            cancel_requested: run.cancel_requested,
        }
    }
}
