//! Axum HTTP gateway for the AI4Network Workbench (`/api/ai4net/*`).

use axum::http::StatusCode;
use axum::response::Response;

use super::*;
use crate::local::ai4net as engine;


async fn blocking_task<T, F>(f: F) -> std::result::Result<T, crate::error::Error>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| crate::error::anyhow!("background task join error: {e}"))
}

fn map_engine_error(err: crate::error::Error) -> ApiError {
    if err.downcast_ref::<engine::Ai4NetConflict>().is_some() {
        return ApiError(StatusCode::CONFLICT, err.to_string());
    }
    bad_request(err)
}

fn require_same_origin(headers: &HeaderMap) -> std::result::Result<(), ApiError> {
    let site = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok());
    let trusted = match site {
        Some("same-origin") => true,
        None => same_origin(headers),
        _ => false,
    };
    if !trusted {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "请在智算网络工作台内确认该操作".into(),
        ));
    }
    Ok(())
}

fn load_project(id: &str) -> std::result::Result<local::model::LocalProject, ApiError> {
    let store = Store::open()?;
    super::projects::ensure_project_access(&store, id)?;
    store
        .get_local_project(id)?
        .ok_or_else(|| not_found("project"))
}

pub(super) async fn environment() -> ApiResult {
    blocking_api(move || {
        let payload = engine::check_environment(None).map_err(bad_request)?;
        Ok(Json(payload))
    })
    .await
}

pub(super) async fn tools() -> ApiResult {
    blocking_api(move || {
        let payload = engine::list_tools().map_err(bad_request)?;
        Ok(Json(json!({ "tools": payload })))
    })
    .await
}

pub(super) async fn workspace(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let proj = load_project(&id)?;
        let payload = engine::workspace_status(&proj).map_err(bad_request)?;
        Ok(Json(payload))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RunToolReq {
    pub tool: String,
    #[serde(default)]
    pub arguments: Value,
}

pub(super) async fn run_tool(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<RunToolReq>,
) -> ApiResult {
    require_same_origin(&headers)?;
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    let _admission = state
        .project_lifecycle
        .admit(&id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    let result = blocking_task(move || {
        let proj = load_project(&id)?;
        engine::run_deterministic_tool(&proj, &req.tool, &req.arguments).map_err(map_engine_error)
    })
    .await
    .map_err(ApiError::from)??;
    Ok(Json(result))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct EnqueueJobReq {
    pub tool: String,
    #[serde(default)]
    pub arguments: Value,
}

pub(super) async fn enqueue_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<EnqueueJobReq>,
) -> std::result::Result<(StatusCode, Json<Value>), ApiError> {
    require_same_origin(&headers)?;
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    let _admission = state
        .project_lifecycle
        .admit(&id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    let proj = blocking_task({
        let id = id.clone();
        move || load_project(&id)
    })
    .await
    .map_err(ApiError::from)??;
    let owner = local::platform_gateway::active_user_id();
    let job = state
        .ai4net_jobs
        .enqueue_and_start(state.chat.clone(), proj, owner, req.tool, req.arguments)
        .map_err(bad_request)?;
    engine::invalidate_workspace_status_cache(&id);
    Ok((StatusCode::ACCEPTED, Json(json!({ "job": job }))))
}

pub(super) async fn list_jobs(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let _ = load_project(&id)?;
        let store = Store::open()?;
        let jobs: Vec<_> = store
            .list_local_jobs_for_project(&id, 30)?
            .into_iter()
            .filter(|j| j.kind == "ai4net")
            .collect();
        Ok(Json(json!({ "jobs": jobs })))
    })
    .await
}

pub(super) async fn get_job(Path((id, job_id)): Path<(String, String)>) -> ApiResult {
    blocking_api(move || {
        let _ = load_project(&id)?;
        let store = Store::open()?;
        let job = store
            .get_local_job(&job_id)?
            .filter(|j| j.project_id == id)
            .ok_or_else(|| not_found("job"))?;
        Ok(Json(json!({ "job": job })))
    })
    .await
}

pub(super) async fn cancel_job(
    State(state): State<AppState>,
    Path((id, job_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> ApiResult {
    require_same_origin(&headers)?;
    let _ = blocking_task({
        let id = id.clone();
        move || load_project(&id)
    })
    .await
    .map_err(ApiError::from)??;
    let job = state
        .ai4net_jobs
        .cancel_job(&state.chat, &job_id)
        .map_err(bad_request)?;
    engine::invalidate_workspace_status_cache(&id);
    Ok(Json(json!({ "job": job })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SessionReq {
    #[serde(default)]
    pub harness: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub force_new: bool,
}

fn build_ai4net_turn_prompt(project: &local::model::LocalProject, user_text: &str) -> String {
    format!(
        "[智算网络 AI 科研工作台指令]\n\
        当前项目：{}（ID: {}）\n\
        执行约束：请严格使用 `orx-ai4net` 技能，先用 `orx ai4net env` / `orx ai4net status --project {}` 检查 SimAI/ns-3 仿真环境与项目产物，并仅通过 `orx ai4net run <tool> --project {} --args-file <json>` 调用确定性网络仿真与分析工具（支持集合通信 CCL 合成与理论下界、5 种 RDMA 拥塞控制协议与 5 维遥测、ECMP 极化与 Multi-QP 负载均衡诊断、RSI 蒸馏与门禁验证及发表级出图）。耗时工具会自动入队异步执行（用 `orx ai4net job/jobs/cancel` 查询或停止）。严禁编造延迟/加速比或绕过 ns-3 验证，严禁越权自动批准 RSI 知识卡晋升，所有图表与报告统一保存并引用 `outputs/...` 相对路径。\n\n\
        用户需求：\n{}",
        project.name,
        project.id,
        project.id,
        project.id,
        user_text.trim()
    )
}

pub(super) async fn ensure_or_dispatch_session(
    state: State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<SessionReq>,
) -> ApiResult {
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    let _admission = state
        .project_lifecycle
        .admit(&id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;

    let (proj, existing_session_id) = blocking_task({
        let id = id.clone();
        move || {
            let store = Store::open()?;
            super::projects::ensure_project_access(&store, &id)?;
            let proj = store
                .get_local_project(&id)?
                .ok_or_else(|| not_found("project"))?;
            let wb = engine::ensure_workbench_state(&proj).map_err(bad_request)?;
            let valid_existing = if !req.force_new {
                engine::resolve_valid_session_id(&store, &proj.id, wb.session_id.as_deref())
            } else {
                None
            };
            Ok::<_, ApiError>((proj, valid_existing))
        }
    })
    .await
    .map_err(ApiError::from)??;

    let session_id = if let Some(sid) = existing_session_id {
        sid
    } else {
        let create_req = chat::CreateChatSessionReq {
            project_id: proj.id.clone(),
            harness: req.harness,
            model: req.model,
            service_tier: None,
            permission_mode: None,
            plan_mode: false,
            reasoning_level: None,
            autonomy: Some(local::autonomy::Autonomy::Agentic),
            research: None,
        };
        let Json(created) = chat::create_chat_session(state.clone(), Json(create_req)).await?;
        let sid = created
            .pointer("/session/id")
            .and_then(Value::as_str)
            .ok_or_else(|| anyhow!("创建智算网络底层会话失败"))?
            .to_string();
        let proj_clone = proj.clone();
        let sid_clone = sid.clone();
        blocking_task(move || {
            let store = Store::open()?;
            let _ = store.set_chat_session_title(&sid_clone, "智算网络 AI 科研工作台", "user");
            engine::bind_session(&proj_clone, &sid_clone)
        })
        .await
        .map_err(ApiError::from)??;
        sid
    };

    let mut dispatch_error: Option<String> = None;
    let mut turn_id: Option<String> = None;
    if let Some(raw_prompt) = req
        .prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let full_prompt = build_ai4net_turn_prompt(&proj, raw_prompt);
        let client_turn_id = format!("ai4net-{}", uuid::Uuid::new_v4());
        match state
            .chat
            .send_message(
                &session_id,
                full_prompt,
                local::chat::TurnOverrides::default(),
                vec![],
                vec![],
                Some(client_turn_id),
            )
            .await
        {
            Ok(res) => turn_id = Some(res.turn_id),
            Err(err) => dispatch_error = Some(err.to_string()),
        }
    }

    let session = blocking_task({
        let sid = session_id.clone();
        move || {
            Store::open()?
                .get_chat_session(&sid)?
                .ok_or_else(|| not_found("session"))
        }
    })
    .await
    .map_err(ApiError::from)??;

    let busy = state.chat.is_busy(&session_id).await;
    Ok(Json(json!({
        "session": local::chat::session_json(&session, busy),
        "turnId": turn_id,
        "dispatchError": dispatch_error,
    })))
}

pub(super) async fn list_reviews(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let proj = load_project(&id)?;
        let payload = engine::list_reviews(&proj).map_err(map_engine_error)?;
        Ok(Json(payload))
    })
    .await
}

pub(super) async fn get_review(Path((id, file_id)): Path<(String, String)>) -> ApiResult {
    blocking_api(move || {
        let proj = load_project(&id)?;
        let payload = engine::get_review(&proj, &file_id).map_err(map_engine_error)?;
        Ok(Json(payload))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct MutateCardReq {
    pub card_id: String,
    pub target_status: String,
    #[serde(default)]
    pub sha256: String,
    #[serde(default)]
    pub note: String,
}

pub(super) async fn mutate_card(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<MutateCardReq>,
) -> ApiResult {
    require_same_origin(&headers)?;
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    blocking_api(move || {
        let proj = load_project(&id)?;
        let payload = engine::mutate_card(
            &proj,
            &req.card_id,
            &req.target_status,
            &req.sha256,
            &req.note,
        )
        .map_err(map_engine_error)?;
        Ok(Json(payload))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RollbackKbReq {
    pub snapshot: String,
    #[serde(default)]
    pub sha256: String,
}

pub(super) async fn rollback_kb(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<RollbackKbReq>,
) -> ApiResult {
    require_same_origin(&headers)?;
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    blocking_api(move || {
        let proj = load_project(&id)?;
        let payload = engine::rollback_kb(&proj, &req.snapshot, &req.sha256)
            .map_err(map_engine_error)?;
        Ok(Json(payload))
    })
    .await
}

fn default_limit() -> usize {
    50
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ArtifactQuery {
    pub path: String,
    #[serde(default)]
    pub offset: usize,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

pub(super) async fn preview_artifact(
    Path(id): Path<String>,
    Query(q): Query<ArtifactQuery>,
) -> ApiResult {
    blocking_api(move || {
        let proj = load_project(&id)?;
        let limit = q.limit.clamp(1, 200);
        let payload =
            engine::preview_artifact(&proj, &q.path, q.offset, limit).map_err(bad_request)?;
        Ok(Json(payload))
    })
    .await
}

pub(super) async fn serve_artifact(
    Path(id): Path<String>,
    Query(q): Query<ArtifactQuery>,
    method: Method,
    headers: HeaderMap,
) -> std::result::Result<Response, ApiError> {
    let (type_path, file) = blocking_task(move || {
        let proj = load_project(&id)?;
        let path = engine::resolve_output_artifact_path(&proj, &q.path).map_err(bad_request)?;
        let file = std::fs::File::open(&path).map_err(|_| not_found("file"))?;
        Ok::<_, ApiError>((path.to_string_lossy().into_owned(), file))
    })
    .await
    .map_err(ApiError::from)??;
    let presentation = local::files::presentation_for_path(&type_path);
    crate::commands::file_serve::disk_response(
        &type_path,
        file,
        presentation,
        &method,
        &headers,
        "no-cache",
    )
    .await
    .map_err(ApiError::from)
}
