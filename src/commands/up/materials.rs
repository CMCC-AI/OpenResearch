//! Raw file transfer, separate from chat JSON. Uses the same project/local instance boundary.
use super::*;
use crate::local::materials as material;

/// Admit before Axum buffers the request body, including cancellation paths.
pub(super) async fn limit_upload(mut request: axum::extract::Request, next: Next) -> Response {
    static LIMIT: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> = std::sync::OnceLock::new();
    let limit = LIMIT.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(1)));
    let Ok(permit) = limit.clone().try_acquire_owned() else {
        return coded_error_response(
            StatusCode::TOO_MANY_REQUESTS,
            "UPLOAD_BUSY",
            "材料上传繁忙，请稍后重试",
        );
    };
    request.extensions_mut().insert(Arc::new(permit));
    next.run(request).await
}

/// Bound concurrent chunk buffers (<= 8 MiB each) inside small executor containers.
pub(super) async fn limit_chunk_upload(
    mut request: axum::extract::Request,
    next: Next,
) -> Response {
    static LIMIT: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> = std::sync::OnceLock::new();
    let limit = LIMIT.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(2)));
    let Ok(permit) = limit.clone().try_acquire_owned() else {
        return coded_error_response(
            StatusCode::TOO_MANY_REQUESTS,
            "UPLOAD_BUSY",
            "分片上传并发繁忙，请稍后重试",
        );
    };
    request.extensions_mut().insert(Arc::new(permit));
    next.run(request).await
}

pub(super) async fn limits() -> Json<serde_json::Value> {
    Json(json!(material::limits()))
}

fn project(id: &str) -> std::result::Result<(), ApiError> {
    Store::open()?
        .get_local_project(id)?
        .ok_or_else(|| not_found("project"))?;
    Ok(())
}
pub(super) async fn create(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        reject_if_stopping(&state)?;
        reject_if_moving(&state)?;
        project(&id)?;
        Ok(Json(json!(material::create(&id)?)))
    })
    .await
}
#[derive(Deserialize)]
pub(super) struct UploadQuery {
    path: String,
}
pub(super) async fn upload(
    State(state): State<AppState>,
    Path((project_id, id)): Path<(String, String)>,
    Query(query): Query<UploadQuery>,
    axum::Extension(permit): axum::Extension<Arc<tokio::sync::OwnedSemaphorePermit>>,
    body: axum::body::Bytes,
) -> ApiResult {
    blocking_api(move || {
        let _permit = permit;
        reject_if_stopping(&state)?;
        reject_if_moving(&state)?;
        project(&project_id)?;
        let package =
            material::upload(&id, &project_id, &query.path, &body).map_err(bad_request)?;
        Ok(Json(json!(package)))
    })
    .await
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct InitUploadReq {
    path: String,
    size: u64,
    chunk_size: Option<usize>,
}

pub(super) async fn init_upload(
    State(state): State<AppState>,
    Path((project_id, id)): Path<(String, String)>,
    Json(req): Json<InitUploadReq>,
) -> ApiResult {
    blocking_api(move || {
        reject_if_stopping(&state)?;
        reject_if_moving(&state)?;
        project(&project_id)?;
        let session = material::init_upload(&id, &project_id, &req.path, req.size, req.chunk_size)
            .map_err(bad_request)?;
        Ok(Json(json!(session)))
    })
    .await
}

pub(super) async fn upload_chunk(
    State(state): State<AppState>,
    Path((project_id, id, upload_id, index)): Path<(String, String, String, usize)>,
    axum::Extension(permit): axum::Extension<Arc<tokio::sync::OwnedSemaphorePermit>>,
    body: axum::body::Bytes,
) -> Response {
    let result = blocking_task(move || -> std::result::Result<Response, ApiError> {
        let _permit = permit;
        reject_if_stopping(&state)?;
        reject_if_moving(&state)?;
        project(&project_id)?;
        match material::upload_chunk(&id, &project_id, &upload_id, index, &body) {
            Ok(ack) => Ok(Json(json!(ack)).into_response()),
            Err(err) => Ok(material_error_response(err)),
        }
    })
    .await;
    match result {
        Ok(Ok(resp)) => resp,
        Ok(Err(err)) => err.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct CompleteUploadReq {
    sha256: Option<String>,
}

pub(super) async fn complete_upload(
    State(state): State<AppState>,
    Path((project_id, id, upload_id)): Path<(String, String, String)>,
    axum::Extension(permit): axum::Extension<Arc<tokio::sync::OwnedSemaphorePermit>>,
    body: axum::body::Bytes,
) -> Response {
    let result = blocking_task(move || -> std::result::Result<Response, ApiError> {
        let _permit = permit;
        reject_if_stopping(&state)?;
        reject_if_moving(&state)?;
        project(&project_id)?;
        let req: CompleteUploadReq = if body.is_empty() {
            CompleteUploadReq::default()
        } else {
            serde_json::from_slice(&body).map_err(bad_request)?
        };
        match material::complete_upload(&id, &project_id, &upload_id, req.sha256.as_deref()) {
            Ok(package) => Ok(Json(json!(package)).into_response()),
            Err(err) => Ok(material_error_response(err)),
        }
    })
    .await;
    match result {
        Ok(Ok(resp)) => resp,
        Ok(Err(err)) => err.into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

fn material_error_response(err: crate::error::Error) -> Response {
    let code = if material::is_upload_session_missing(&err) {
        "UPLOAD_SESSION_NOT_FOUND"
    } else {
        "MATERIAL_VALIDATION_ERROR"
    };
    coded_error_response(StatusCode::BAD_REQUEST, code, err.to_string())
}

pub(super) async fn abort_upload(
    State(state): State<AppState>,
    Path((project_id, id, upload_id)): Path<(String, String, String)>,
) -> ApiResult {
    blocking_api(move || {
        reject_if_stopping(&state)?;
        reject_if_moving(&state)?;
        project(&project_id)?;
        material::abort_upload(&id, &project_id, &upload_id).map_err(bad_request)?;
        Ok(Json(json!({"ok": true})))
    })
    .await
}

pub(super) async fn finalize(
    State(state): State<AppState>,
    Path((project_id, id)): Path<(String, String)>,
) -> ApiResult {
    blocking_api(move || {
        reject_if_stopping(&state)?;
        reject_if_moving(&state)?;
        project(&project_id)?;
        let package = material::finalize(&id, &project_id).map_err(bad_request)?;
        Ok(Json(json!(package)))
    })
    .await
}
pub(super) async fn manifest(Path((project_id, id)): Path<(String, String)>) -> ApiResult {
    blocking_api(move || {
        project(&project_id)?;
        Ok(Json(json!(
            material::get(&id, &project_id).map_err(bad_request)?
        )))
    })
    .await
}

pub(super) async fn inspect(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let package = material::inspect(&id).map_err(bad_request)?;
        project(&package.project_id)?;
        Ok(Json(json!(package)))
    })
    .await
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CoverageQuery {
    source: Option<String>,
    session: Option<String>,
    study: Option<String>,
}

fn coverage_permits() -> &'static Arc<tokio::sync::Semaphore> {
    static LIMIT: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> = std::sync::OnceLock::new();
    LIMIT.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(2)))
}

/// Read the same bounded snapshot as the CLI; dashboard viewing never records a read.
pub(super) async fn coverage(
    Path(id): Path<String>,
    Query(query): Query<CoverageQuery>,
) -> std::result::Result<Response, ApiError> {
    let permit = coverage_permits()
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            ApiError(
                StatusCode::TOO_MANY_REQUESTS,
                "读取范围查询繁忙，请稍后重试。".into(),
            )
        })?;
    let value = blocking_task(move || -> std::result::Result<_, ApiError> {
        let _permit = permit;
        let package = material::inspect(&id).map_err(bad_request)?;
        if !package.ready {
            return Err(bad_request("材料尚未完成导入，不能查询读取范围"));
        }
        let store = Store::open()?;
        store
            .get_local_project(&package.project_id)?
            .ok_or_else(|| not_found("project"))?;
        if query
            .source
            .as_ref()
            .is_some_and(|source| !package.files.iter().any(|file| &file.id == source))
        {
            return Err(bad_request("读取范围筛选的来源不属于此材料包"));
        }
        if let Some(session) = &query.session {
            if store
                .get_chat_session(session)?
                .is_none_or(|chat| chat.project_id != package.project_id)
            {
                return Err(bad_request("读取范围筛选的会话不属于材料项目"));
            }
        }
        if let Some(study) = &query.study {
            if store.research_study(study).map_err(bad_request)?.project_id != package.project_id {
                return Err(bad_request("读取范围筛选的研究不属于材料项目"));
            }
        }
        let filter = crate::store::material_reads::ReadFilter {
            package: Some(id.clone()),
            source: query.source.clone(),
            session: query.session.clone(),
            study: query.study.clone(),
        };
        let coverage = store
            .material_read_coverage(&package.project_id, &filter)
            .map_err(bad_request)?;
        let value = json!({"schemaVersion":1,"projectId":package.project_id,"packageId":id,
            "source":query.source,"session":query.session,"study":query.study,
            "measuredAt":crate::store::now_ms(),"coverage":coverage});
        if serde_json::to_vec(&value).map_err(bad_request)?.len() > 2 * 1024 * 1024 {
            return Err(ApiError(
                StatusCode::PAYLOAD_TOO_LARGE,
                "读取范围超过 2 MiB，请按文件或会话缩小范围；未返回部分汇总".into(),
            ));
        }
        Ok(value)
    })
    .await??;
    Ok((
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        Json(value),
    )
        .into_response())
}
pub(super) async fn download(
    Path((id, source)): Path<(String, String)>,
) -> std::result::Result<Response, ApiError> {
    let (file, size) = blocking_task(move || -> std::result::Result<_, ApiError> {
        let package = material::inspect(&id).map_err(bad_request)?;
        project(&package.project_id)?;
        material::open_original(&id, &package.project_id, &source).map_err(bad_request)
    })
    .await??;
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        "application/octet-stream".parse().unwrap(),
    );
    headers.insert(header::CONTENT_DISPOSITION, "attachment".parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.insert(header::CONTENT_LENGTH, size.into());
    let stream = tokio_util::io::ReaderStream::new(tokio::fs::File::from_std(file));
    Ok((headers, axum::body::Body::from_stream(stream)).into_response())
}

pub(super) async fn preview(
    Path((id, source)): Path<(String, String)>,
) -> std::result::Result<Response, ApiError> {
    let preview = blocking_task(move || -> std::result::Result<_, ApiError> {
        let package = material::inspect(&id).map_err(bad_request)?;
        project(&package.project_id)?;
        material::open_preview(&id, &package.project_id, &source).map_err(bad_request)
    })
    .await??;
    let mut headers = HeaderMap::new();
    headers.insert(
        header::CONTENT_TYPE,
        preview.content_type.parse().map_err(bad_request)?,
    );
    headers.insert(header::CONTENT_DISPOSITION, "inline".parse().unwrap());
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    headers.insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        "sandbox; default-src 'none'; frame-ancestors 'none'"
            .parse()
            .unwrap(),
    );
    headers.insert(header::CONTENT_LENGTH, preview.size.into());
    let stream = tokio_util::io::ReaderStream::new(tokio::fs::File::from_std(preview.file));
    Ok((headers, axum::body::Body::from_stream(stream)).into_response())
}

fn citation_permits() -> &'static Arc<tokio::sync::Semaphore> {
    static LIMIT: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> = std::sync::OnceLock::new();
    LIMIT.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(2)))
}

pub(super) async fn citation_preview(
    Path((id, source, event)): Path<(String, String, String)>,
) -> std::result::Result<Response, ApiError> {
    let permit = citation_permits()
        .clone()
        .try_acquire_owned()
        .map_err(|_| {
            ApiError(
                StatusCode::TOO_MANY_REQUESTS,
                "引用原文读取繁忙，请稍后重试。".into(),
            )
        })?;
    // Keep the permit inside the blocking task too: cancelled clients must not
    // open an unbounded stream of orphaned snapshot preparations.
    let (prepared, _permit) = blocking_task(move || -> std::result::Result<_, ApiError> {
        let package = material::inspect(&id).map_err(bad_request)?;
        let store = Store::open()?;
        store
            .get_local_project(&package.project_id)?
            .ok_or_else(|| not_found("project"))?;
        let citation = store
            .material_citation(&package.project_id, &event)
            .map_err(bad_request)?;
        if citation.package_id != id || citation.source != source {
            return Err(bad_request("引用回执与所请求的材料来源不一致"));
        }
        let prepared = material::prepare_citation_preview(&package.project_id, citation)
            .map_err(bad_request)?;
        Ok((prepared, permit))
    })
    .await??;
    let value = prepared.read().await.map_err(bad_request)?;
    Ok((
        [
            (header::CACHE_CONTROL, "no-store"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        Json(value),
    )
        .into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    include!("materials/citation_tests.rs");
    include!("materials/coverage_tests.rs");

    #[test]
    fn material_preview_http_checks_scope_hash_and_safe_headers() {
        const CHILD: &str = "ORX_TEST_MATERIAL_PREVIEW_HTTP";
        const TEST: &str = "commands::up::materials::tests::material_preview_http_checks_scope_hash_and_safe_headers";
        if std::env::var_os(CHILD).is_some() {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(async {
                    let store = Store::open().unwrap();
                    let root = crate::store::data_dir();
                    store
                        .create_local_project(&crate::local::model::LocalProject {
                            id: "project".into(),
                            name: "preview".into(),
                            slug: "preview".into(),
                            github_owner: String::new(),
                            github_repo: String::new(),
                            github_sync_enabled: false,
                            baseline_branch: "main".into(),
                            repo_path: root.to_string_lossy().into_owned(),
                            run_command: None,
                            paper_id: None,
                            created_at: 1,
                            updated_at: 1,
                        })
                        .unwrap();
                    let package = material::create("project").unwrap();
                    material::upload(
                        &package.id,
                        "project",
                        "安全/页面.html",
                        b"<script>unsafe()</script>",
                    )
                    .unwrap();
                    let package = material::finalize(&package.id, "project").unwrap();
                    let file = &package.files[0];
                    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                    let address = listener.local_addr().unwrap();
                    let app = axum::Router::new()
                        .route("/api/materials/limits", get(limits))
                        .route("/api/materials/{id}/{source}/download", get(download))
                        .route("/api/materials/{id}/{source}/preview", get(preview));
                    let server = tokio::spawn(async move {
                        axum::serve(listener, app).await.unwrap();
                    });
                    let client = crate::net::loopback_client().build().unwrap();
                    let limits_json: serde_json::Value = client
                        .get(format!("http://{address}/api/materials/limits"))
                        .send()
                        .await
                        .unwrap()
                        .json()
                        .await
                        .unwrap();
                    assert_eq!(limits_json["maxFileBytes"], 100 * 1024 * 1024);
                    assert_eq!(limits_json["maxArchiveBytes"], 512 * 1024 * 1024);
                    assert_eq!(limits_json["chunkBytes"], 4 * 1024 * 1024);
                    let dl = client
                        .get(format!(
                            "http://{address}/api/materials/{}/{}/download",
                            package.id, file.id
                        ))
                        .send()
                        .await
                        .unwrap();
                    assert!(dl.status().is_success());
                    assert_eq!(dl.text().await.unwrap(), "<script>unsafe()</script>");
                    let url = format!(
                        "http://{address}/api/materials/{}/{}/preview",
                        package.id, file.id
                    );
                    let response = client.get(&url).send().await.unwrap();
                    assert!(response.status().is_success());
                    assert_eq!(
                        response.headers()[header::CONTENT_TYPE],
                        "text/plain; charset=utf-8"
                    );
                    assert_eq!(response.headers()[header::CONTENT_DISPOSITION], "inline");
                    assert_eq!(
                        response.headers()[header::X_CONTENT_TYPE_OPTIONS],
                        "nosniff"
                    );
                    assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
                    assert!(response.headers()[header::CONTENT_SECURITY_POLICY]
                        .to_str()
                        .unwrap()
                        .contains("sandbox"));
                    assert_eq!(response.text().await.unwrap(), "<script>unsafe()</script>");
                    assert_eq!(
                        serde_json::to_value(material::inspect(&package.id).unwrap()).unwrap(),
                        serde_json::to_value(&package).unwrap()
                    );
                    let path = material::original(&package.id, "project", &file.id).unwrap();
                    std::fs::write(path, "tampered").unwrap();
                    let response = client.get(&url).send().await.unwrap();
                    assert_eq!(response.status(), reqwest::StatusCode::BAD_REQUEST);
                    assert!(response.text().await.unwrap().contains("原件已变化"));
                    let foreign = material::create("not-registered").unwrap();
                    material::upload(&foreign.id, "not-registered", "data.txt", b"private")
                        .unwrap();
                    let foreign = material::finalize(&foreign.id, "not-registered").unwrap();
                    assert_eq!(
                        client
                            .get(format!(
                                "http://{address}/api/materials/{}/{}/preview",
                                foreign.id, foreign.files[0].id
                            ))
                            .send()
                            .await
                            .unwrap()
                            .status(),
                        reqwest::StatusCode::NOT_FOUND
                    );
                    server.abort();
                    let _ = server.await;
                });
            return;
        }
        let root = std::env::temp_dir().join(format!(
            "orx-material-preview-http-{}",
            uuid::Uuid::new_v4()
        ));
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", TEST, "--nocapture"])
            .env(CHILD, "1")
            .env("ORX_DATA_DIR", &root)
            .output()
            .unwrap();
        let _ = std::fs::remove_dir_all(root);
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
    }
}
