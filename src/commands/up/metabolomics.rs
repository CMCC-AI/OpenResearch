//! Axum HTTP gateway for the Metabolomics Workbench (`/api/metabolomics/*`).

use axum::http::StatusCode;
use axum::response::Response;

use super::*;
use crate::local::metabolomics as engine;

fn map_engine_error(err: crate::error::Error) -> ApiError {
    if err.downcast_ref::<engine::MetabolomicsConflict>().is_some() {
        return ApiError(StatusCode::CONFLICT, err.to_string());
    }
    bad_request(err)
}

fn require_same_origin(
    headers: &HeaderMap,
    locale: crate::locale::Locale,
) -> std::result::Result<(), ApiError> {
    let site = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok());
    let trusted = match site {
        Some("same-origin") => true,
        None => same_origin(headers),
        _ => false,
    };
    if !trusted {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            if locale == crate::locale::Locale::En {
                "Please confirm this metabolomics action from the local workbench."
            } else {
                "请在本地工作台确认该代谢组学操作"
            }
            .into(),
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

pub(super) async fn environment(headers: HeaderMap) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    blocking_api(move || {
        let payload = engine::check_environment_for_locale(None, locale).map_err(bad_request)?;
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ScanReq {
    pub path: String,
    #[serde(default)]
    pub project_id: Option<String>,
}

pub(super) async fn scan(headers: HeaderMap, Json(req): Json<ScanReq>) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    blocking_api(move || {
        let proj = req.project_id.as_deref().map(load_project).transpose()?;
        let payload = engine::scan_inputs_for_locale(proj.as_ref(), &req.path, locale)
            .map_err(bad_request)?;
        Ok(Json(payload))
    })
    .await
}

pub(super) async fn workspace(Path(id): Path<String>, headers: HeaderMap) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    blocking_api(move || {
        let proj = load_project(&id)?;
        let payload = engine::workspace_status_for_locale(&proj, locale).map_err(bad_request)?;
        Ok(Json(payload))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct MountReq {
    pub path: String,
    #[serde(default)]
    pub label: Option<String>,
}

pub(super) async fn add_mount(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<MountReq>,
) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    blocking_api(move || {
        let proj = load_project(&id)?;
        engine::mount_dataset_for_locale(&proj, &req.path, req.label.as_deref(), locale)
            .map_err(bad_request)?;
        let payload = engine::workspace_status_for_locale(&proj, locale).map_err(bad_request)?;
        Ok(Json(payload))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct UnmountReq {
    pub path: String,
}

pub(super) async fn remove_mount(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<UnmountReq>,
) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    blocking_api(move || {
        let proj = load_project(&id)?;
        engine::unmount_dataset(&proj, &req.path).map_err(bad_request)?;
        let payload = engine::workspace_status_for_locale(&proj, locale).map_err(bad_request)?;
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
    let locale = crate::locale::Locale::from_headers(&headers);
    require_same_origin(&headers, locale)?;
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    let _admission = state
        .project_lifecycle
        .admit(&id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    let result = blocking_task(move || {
        let proj = load_project(&id)?;
        engine::run_deterministic_tool_for_locale(&proj, &req.tool, &req.arguments, locale)
            .map_err(map_engine_error)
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
    #[serde(default)]
    pub ignore_space_warning: bool,
}

pub(super) async fn enqueue_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<EnqueueJobReq>,
) -> std::result::Result<(StatusCode, Json<Value>), ApiError> {
    let locale = crate::locale::Locale::from_headers(&headers);
    require_same_origin(&headers, locale)?;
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
        .metabolomics_jobs
        .enqueue_and_start_for_locale(
            state.chat.clone(),
            proj,
            owner,
            req.tool,
            req.arguments,
            req.ignore_space_warning,
            locale,
        )
        .map_err(bad_request)?;
    engine::invalidate_workspace_status_cache(&id);
    Ok((StatusCode::ACCEPTED, Json(json!({ "job": job }))))
}

pub(super) async fn list_jobs(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let _ = load_project(&id)?;
        let store = Store::open()?;
        let jobs = store.list_local_jobs_for_project(&id, 30)?;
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
    let locale = crate::locale::Locale::from_headers(&headers);
    require_same_origin(&headers, locale)?;
    let _ = blocking_task({
        let id = id.clone();
        move || load_project(&id)
    })
    .await
    .map_err(ApiError::from)??;
    let job = state
        .metabolomics_jobs
        .cancel_job_for_locale(&state.chat, &job_id, locale)
        .map_err(bad_request)?;
    engine::invalidate_workspace_status_cache(&id);
    Ok(Json(json!({ "job": job })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ArchiveSummaryReq {
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub note: Option<String>,
}

pub(super) async fn archive_summary(
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<ArchiveSummaryReq>,
) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    require_same_origin(&headers, locale)?;
    let payload = blocking_task(move || -> std::result::Result<Value, ApiError> {
        let proj = load_project(&id)?;
        let ws = engine::workspace_status_for_locale(&proj, locale).map_err(bad_request)?;
        let out_dir = engine::project_outputs_dir(&proj);
        let mut report_markdown: Option<String> = None;
        let report_dir = out_dir.join("report");
        let preferred_report = report_dir.join("scientific_report.md");
        if preferred_report.is_file() {
            if let Ok(raw) = std::fs::read_to_string(&preferred_report) {
                report_markdown = Some(raw.chars().take(100_000).collect());
            }
        }
        if report_markdown.is_none() {
            for candidate_dir in [&report_dir, &out_dir.join("supplemental")] {
                if let Ok(entries) = std::fs::read_dir(candidate_dir) {
                    for entry in entries.flatten() {
                        let p = entry.path();
                        if p.is_file()
                            && p.extension()
                                .and_then(|e| e.to_str())
                                .is_some_and(|e| e.eq_ignore_ascii_case("md"))
                        {
                            if let Ok(raw) = std::fs::read_to_string(&p) {
                                report_markdown = Some(raw.chars().take(100_000).collect());
                                break;
                            }
                        }
                    }
                }
                if report_markdown.is_some() {
                    break;
                }
            }
        }
        let node_id = local::platform_gateway::status()
            .ok()
            .and_then(|s| s.node_id)
            .unwrap_or_else(local::discovery::node_id);
        let title = req
            .title
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| proj.name.clone());
        Ok(json!({
            "sourceKind": "local",
            "nodeId": node_id,
            "externalRef": proj.id,
            "title": title,
            "domain": "metabolomics",
            "status": "completed",
            "summary": {
                "projectName": proj.name,
                "note": req.note,
                "stages": ws.get("stages").cloned().unwrap_or(Value::Array(Vec::new())),
                "mountCount": ws.get("mounts").and_then(Value::as_array).map(|a| a.len()).unwrap_or(0),
                "artifactCount": ws.get("artifacts").and_then(Value::as_array).map(|a| a.len()).unwrap_or(0),
                "recentRuns": ws.get("recentRuns").cloned().unwrap_or(Value::Array(Vec::new())),
            },
            "reportMarkdown": report_markdown,
        }))
    })
    .await
    .map_err(ApiError::from)??;
    let res = local::platform_gateway::archive_history_item(payload)
        .await
        .map_err(bad_request)?;
    Ok(Json(res))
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

fn build_metabolomics_turn_prompt(
    project: &local::model::LocalProject,
    st: &engine::WorkbenchState,
    user_text: &str,
    locale: crate::locale::Locale,
) -> String {
    let is_en = locale == crate::locale::Locale::En;
    let mounts_desc = if st.mounts.is_empty() {
        if is_en {
            "No external data directory mounted yet".to_string()
        } else {
            "尚未挂载外部数据目录".to_string()
        }
    } else {
        st.mounts
            .iter()
            .map(|m| {
                let start = m
                    .scan_summary
                    .as_ref()
                    .and_then(|s| s.get("recommendedStart"))
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                if is_en {
                    format!("- {} (recommended start: {})", m.path, start)
                } else {
                    format!("- {}（推荐起点：{}）", m.path, start)
                }
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    if is_en {
        format!(
            "[Metabolomics Workbench Instruction]\n\
            Project: {} (ID: {})\n\
            Mounted data directories:\n{}\n\
            Guardrails: Strictly use the `orx-metabolomics` skill, inspect status with `orx metabolomics status --project {}`, and run deterministic bioinformatics tools only via `orx metabolomics run <tool> --project {} --args-file <json>` (on Windows prefer `--args-file` / `--args-base64`). Long-running tools (`convert_raw_data`, `run_msdial_annotation`, `run_metabolomics_qc`, `run_metabolomics_differential_analysis`, `run_metabolomics_pathway_analysis`, `retrieve_mechanism_knowledge`, `extract_mechanism_relations`, `analyze_exposome_integration`, `generate_metabolomics_figures`, `export_delivery_bundle`) are automatically managed by the native async queue (query/cancel via `orx metabolomics job/jobs/cancel`; never use PowerShell `Start-Process` or fuzzy `Stop-Process`, never write ad-hoc stats/preprocessing scripts, and never auto-approve review tables). For multi-timepoint/multi-group studies, run both overall and pairwise tests; pass `covariates` when confounders exist; pass `area_matrix` and `sample_metadata` to `screen_environmental_candidates`; use `analyze_exposome_integration`, `generate_metabolomics_figures`, and `export_delivery_bundle` as needed. Save all reports, tables, and figures strictly under `outputs/` (e.g. `outputs/report/`, `outputs/supplemental/`, `outputs/figures/`), never under generic `files/`, and cite them with relative `outputs/...` paths.\n\n\
            User request:\n{}",
            project.name, project.id, mounts_desc, project.id, project.id, user_text.trim()
        )
    } else {
        format!(
            "[代谢组学垂直工作台指令]\n\
            当前项目：{}（ID: {}）\n\
            已挂载数据目录：\n{}\n\
            执行约束：请严格使用 `orx-metabolomics` 技能，通过 `orx metabolomics status --project {}` 检查现状，并仅通过 `orx metabolomics run <tool> --project {} --args-file <json>`（Windows 下优先 `--args-file` / `--args-base64` 防丢引号）调用确定性生信工具。耗时工具（`convert_raw_data`、`run_msdial_annotation`、`run_metabolomics_qc`、`run_metabolomics_differential_analysis`、`run_metabolomics_pathway_analysis`、`retrieve_mechanism_knowledge`、`extract_mechanism_relations`、`analyze_exposome_integration`、`generate_metabolomics_figures`、`export_delivery_bundle`）会自动托管至原生异步队列（用 `orx metabolomics job/jobs/cancel` 查询或停止，严禁使用 PowerShell `Start-Process` 后台启动，严禁对 `orx`/`orx.exe` 做模糊 `Stop-Process`，严禁手写统计/预处理脚本，严禁越权自动批准样本/通路/身份/机制知识审核表）。多时间点/多分组研究请同时跑整体检验与两两对比；存在年龄/性别/批次等混杂因素时在差异分析传入 `covariates`；在 `screen_environmental_candidates` 中传入 `area_matrix` 与 `sample_metadata` 以输出化合物来源域、Schymanski 分级与暴露时间趋势；可用 `analyze_exposome_integration` 构建暴露-代谢相关与 AOP 候选链、`generate_metabolomics_figures` 导出发表级 PNG/SVG、`export_delivery_bundle` 生成含 SHA-256 清单的 ZIP 交付包；所有报告、补充汇总、统计表与图表必须统一保存在项目工作区 `outputs/` 目录下（例如 `outputs/report/`、`outputs/supplemental/`、`outputs/figures/`），严禁额外写入通用 `files/` 产物目录，正文与回复中统一以 `outputs/...` 相对路径引用。\n\n\
            用户需求：\n{}",
            project.name, project.id, mounts_desc, project.id, project.id, user_text.trim()
        )
    }
}

pub(super) async fn ensure_or_dispatch_session(
    state: State<AppState>,
    Path(id): Path<String>,
    headers: HeaderMap,
    Json(req): Json<SessionReq>,
) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    let is_en = locale == crate::locale::Locale::En;
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    let _admission = state
        .project_lifecycle
        .admit(&id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;

    let (proj, existing_session_id, wb_state) = blocking_task({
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
            Ok::<_, ApiError>((proj, valid_existing, wb))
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
            .ok_or_else(|| {
                anyhow!(if is_en {
                    "Failed to create metabolomics session"
                } else {
                    "创建代谢组学底层会话失败"
                })
            })?
            .to_string();
        let proj_clone = proj.clone();
        let sid_clone = sid.clone();
        let session_title = if is_en {
            "Environmental Exposure Metabolomics Workbench"
        } else {
            "环境暴露代谢组学工作台"
        };
        blocking_task(move || {
            let store = Store::open()?;
            let _ = store.set_chat_session_title(&sid_clone, session_title, "user");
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
        let full_prompt = build_metabolomics_turn_prompt(&proj, &wb_state, raw_prompt, locale);
        let client_turn_id = format!("meta-{}", uuid::Uuid::new_v4());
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
                .ok_or_else(|| not_found("chat session"))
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

pub(super) async fn list_reviews(Path(id): Path<String>, headers: HeaderMap) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    blocking_api(move || {
        let proj = load_project(&id)?;
        let items = engine::list_reviews_for_locale(&proj, locale).map_err(bad_request)?;
        Ok(Json(json!({ "reviews": items })))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ReviewPageQuery {
    #[serde(default)]
    pub offset: usize,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

fn default_limit() -> usize {
    50
}

pub(super) async fn get_review(
    Path((id, file_id)): Path<(String, String)>,
    headers: HeaderMap,
    Query(q): Query<ReviewPageQuery>,
) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    blocking_api(move || {
        let proj = load_project(&id)?;
        let limit = q.limit.clamp(1, 100);
        let doc = engine::get_review_for_locale(&proj, &file_id, q.offset, limit, locale)
            .map_err(bad_request)?;
        Ok(Json(doc))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ReviewSaveReq {
    pub sha256: String,
    pub edits: Vec<Value>,
}

pub(super) async fn save_review(
    State(state): State<AppState>,
    Path((id, file_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(req): Json<ReviewSaveReq>,
) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    require_same_origin(&headers, locale)?;
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    blocking_api(move || {
        let proj = load_project(&id)?;
        let payload = json!({ "sha256": req.sha256, "edits": req.edits });
        let doc = engine::save_review_for_locale(&proj, &file_id, &payload, locale)
            .map_err(map_engine_error)?;
        Ok(Json(doc))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ReviewValidateReq {
    pub sha256: String,
}

pub(super) async fn validate_review(
    State(state): State<AppState>,
    Path((id, file_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(req): Json<ReviewValidateReq>,
) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    require_same_origin(&headers, locale)?;
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    blocking_api(move || {
        let proj = load_project(&id)?;
        let doc = engine::validate_review_for_locale(&proj, &file_id, &req.sha256, locale)
            .map_err(map_engine_error)?;
        Ok(Json(doc))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct ReviewApproveReq {
    pub sha256: String,
    pub reviewer: String,
    pub evidence: String,
    #[serde(default)]
    pub selected_rows: Vec<usize>,
    #[serde(default)]
    pub options: Value,
    #[serde(default = "default_resume")]
    pub resume_session: bool,
}

fn default_resume() -> bool {
    true
}

pub(super) async fn approve_review(
    State(state): State<AppState>,
    Path((id, file_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(req): Json<ReviewApproveReq>,
) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    require_same_origin(&headers, locale)?;
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    let _admission = state
        .project_lifecycle
        .admit(&id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;

    let reviewer_name = req.reviewer.clone();
    let resume_requested = req.resume_session;
    let payload = json!({
        "sha256": req.sha256,
        "reviewer": req.reviewer,
        "evidence": req.evidence,
        "selected_rows": req.selected_rows,
        "options": if req.options.is_null() { json!({}) } else { req.options },
    });

    let (proj, doc, session_id) = blocking_task(move || {
        let proj = load_project(&id)?;
        let doc = engine::approve_review_for_locale(&proj, &file_id, &payload, locale)
            .map_err(map_engine_error)?;
        let wb = engine::load_workbench_state(&proj).unwrap_or_default();
        Ok::<_, ApiError>((proj, doc, wb.session_id))
    })
    .await
    .map_err(ApiError::from)??;

    let mut resume_error: Option<String> = None;
    if resume_requested {
        if let Some(sid) = session_id {
            let table_title = doc.get("title").and_then(Value::as_str).unwrap_or(
                if locale == crate::locale::Locale::En {
                    "scientific review table"
                } else {
                    "科研审核表"
                },
            );
            let table_path = doc.get("path").and_then(Value::as_str).unwrap_or("");
            let wake_prompt = if locale == crate::locale::Locale::En {
                format!(
                    "Researcher ({}) has reviewed and signed off \"{}\" ({}). \
                    Please run `orx metabolomics status --project {}` first to verify the published review table path, \
                    then continue the next metabolomics analysis step using the approved table.",
                    reviewer_name.trim(),
                    table_title,
                    table_path,
                    proj.id
                )
            } else {
                format!(
                    "研究者（{}）已完成「{}」（{}）的核对与签字批准。\
                    请先执行 `orx metabolomics status --project {}` 核对已发布的审核表路径，\
                    然后基于已批准的表继续推进下一步代谢组学分析。",
                    reviewer_name.trim(),
                    table_title,
                    table_path,
                    proj.id
                )
            };
            if let Err(err) = state
                .chat
                .send_message(
                    &sid,
                    wake_prompt,
                    local::chat::TurnOverrides::default(),
                    vec![],
                    vec![],
                    Some(format!("meta-approve-{}", uuid::Uuid::new_v4())),
                )
                .await
            {
                resume_error = Some(err.to_string());
            }
        }
    }

    let mut response = doc;
    if let Some(obj) = response.as_object_mut() {
        obj.insert("resumeError".into(), json!(resume_error));
    }
    Ok(Json(response))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ArtifactQuery {
    pub path: String,
    #[serde(default)]
    pub offset: usize,
    #[serde(default = "default_limit")]
    pub limit: usize,
}

pub(super) async fn preview_artifact(
    Path(id): Path<String>,
    headers: HeaderMap,
    Query(q): Query<ArtifactQuery>,
) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    blocking_api(move || {
        let proj = load_project(&id)?;
        let limit = q.limit.clamp(1, 100);
        let payload = engine::preview_artifact_for_locale(&proj, &q.path, q.offset, limit, locale)
            .map_err(bad_request)?;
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
    let locale = crate::locale::Locale::from_headers(&headers);
    let (type_path, file) = blocking_task(move || {
        let proj = load_project(&id)?;
        let path = engine::resolve_output_artifact_path_for_locale(&proj, &q.path, locale)
            .map_err(bad_request)?;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metabolomics_approval_blocks_cross_origin_requests() {
        let mut headers = HeaderMap::new();
        assert!(require_same_origin(&headers, crate::locale::Locale::ZhCn).is_err());
        headers.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(require_same_origin(&headers, crate::locale::Locale::En).is_err());
        headers.insert("sec-fetch-site", "same-origin".parse().unwrap());
        assert!(require_same_origin(&headers, crate::locale::Locale::En).is_ok());
    }

    #[test]
    fn metabolomics_session_prompt_embeds_mounts_and_deterministic_guardrails() {
        let proj = local::model::LocalProject {
            id: "p1".into(),
            name: "PM2.5 暴露组学".into(),
            slug: "p1".into(),
            github_owner: String::new(),
            github_repo: String::new(),
            github_sync_enabled: false,
            baseline_branch: "main".into(),
            repo_path: "/tmp/p1".into(),
            run_command: None,
            paper_id: None,
            created_at: 1,
            updated_at: 1,
        };
        let mut st = engine::WorkbenchState::default();
        st.mounts.push(engine::MountedDataset {
            path: "/data/cohort_raw".into(),
            label: "cohort".into(),
            added_at: 1,
            scan_summary: Some(json!({ "recommendedStart": "raw_conversion" })),
        });
        let prompt_zh = build_metabolomics_turn_prompt(
            &proj,
            &st,
            "请完成正负离子质控与差异分析",
            crate::locale::Locale::ZhCn,
        );
        assert!(prompt_zh.contains("/data/cohort_raw"));
        assert!(prompt_zh.contains("orx metabolomics run"));
        assert!(prompt_zh.contains("raw_conversion"));
        assert!(prompt_zh.contains("严禁额外写入通用 `files/` 产物目录"));

        let prompt_en = build_metabolomics_turn_prompt(
            &proj,
            &st,
            "Run QC and differential analysis",
            crate::locale::Locale::En,
        );
        assert!(prompt_en.contains("/data/cohort_raw"));
        assert!(prompt_en.contains("orx metabolomics run"));
        assert!(prompt_en.contains("raw_conversion"));
        assert!(prompt_en.contains("never under generic `files/`"));
    }
}
