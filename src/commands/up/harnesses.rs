use super::*;

pub(super) async fn list_local_models() -> ApiResult {
    blocking_api(move || Ok(Json(local::local_models::list()?))).await
}

pub(super) async fn discover_local_models(
    Json(req): Json<local::local_models::Probe>,
) -> ApiResult {
    let models = local::local_models::discover(&req)
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(json!({ "models": models })))
}

pub(super) async fn check_local_model(Path(id): Path<String>) -> ApiResult {
    let connection = local::local_models::read()?
        .remove(&id)
        .ok_or_else(|| not_found("local model connection"))?;
    let models = local::local_models::discover(&local::local_models::Probe {
        base_url: connection.base_url,
        api_key: connection.api_key,
    })
    .await
    .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(json!({ "models": models })))
}

pub(super) async fn connect_local_model(
    State(state): State<AppState>,
    Json(req): Json<local::local_models::Connect>,
) -> ApiResult {
    let model = local::local_models::connect(req)
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    *state.harnesses.lock().await = None;
    Ok(Json(json!({ "model": model })))
}

pub(super) async fn remove_local_model(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    local::local_models::remove(&id)?;
    *state.harnesses.lock().await = None;
    Ok(Json(json!({ "ok": true })))
}

// --- harnesses ---------------------------------------------------------------

const HARNESS_CACHE_TTL: Duration = Duration::from_secs(60);

/// When no harness is ready yet (e.g. clean Windows before OpenCode is installed),
/// allow a shorter refresh window so installing the CLI externally takes effect quickly.
const NO_READY_HARNESS_CACHE_TTL: Duration = Duration::from_secs(10);

/// Minimum age before a still-pending or promotion-blocked entry may re-arm a
/// catalog fill — bounds how often a non-converging state can buy a sweep.
const FILL_RETRY_FLOOR: Duration = Duration::from_secs(5);

#[derive(Deserialize, Default)]
pub(super) struct HarnessQuery {
    pub(super) refresh: Option<u8>,
    #[allow(dead_code)]
    pub(super) retry: Option<u8>,
    /// With `refresh=1`, re-detect only this harness instead of every one.
    pub(super) harness: Option<String>,
}

pub(super) async fn harness_snapshot(Path(id): Path<String>) -> ApiResult {
    let info = local::harness::detect_harness_snapshot(&id)
        .await
        .ok_or_else(|| not_found("harness"))?;
    Ok(Json(json!(info)))
}

pub(super) async fn list_harnesses(
    State(state): State<AppState>,
    Query(q): Query<HarnessQuery>,
) -> Json<Value> {
    Json(harnesses_payload(&state, &q).await)
}

/// The shared detection path behind `GET /api/harnesses` and the startup
/// preflight: the snapshot pass runs under the cache lock, so whoever arrives
/// first does the probing and everyone else in the TTL window reads the same
/// entry — no duplicate sweep at boot. `refresh=1` and the background fill
/// detect before taking the lock, so a slow probe never stalls a reader.
///
/// A plain request answers with the snapshot pass — install/auth/readiness,
/// without the model-catalog children that made cold calls take seconds — and
/// a background fill replaces the entry with the full catalog, then tells the
/// dashboard to re-read it. `refresh=1` still runs the full probe inline: an
/// explicit re-check wants the real answer, and the UI shows its own spinner.
/// With `harness=<id>` it probes only that harness (unless a fill is running)
/// and serves the cache with it patched in.
pub(super) async fn harnesses_payload(state: &AppState, q: &HarnessQuery) -> Value {
    if let (Some(1), Some(id)) = (q.refresh, q.harness.as_deref()) {
        if !state
            .harness_fill_in_flight
            .load(std::sync::atomic::Ordering::Acquire)
        {
            if let Some(info) = local::harness::detect_harness(id).await {
                publish_harness(state, &info).await;
            }
        }
    } else if q.refresh == Some(1) {
        let harnesses = local::harness::detect_harnesses().await;
        let payload = finish_harnesses_payload(harnesses);
        let cached_at = std::time::Instant::now();
        *state.harnesses.lock().await = Some((cached_at, payload.clone()));
        return payload;
    }
    let mut cache = state.harnesses.lock().await;
    if let Some((at, payload)) = cache.as_ref() {
        let wants_fill = payload_is_provisional(payload);
        let no_ready = payload["harnesses"]
            .as_array()
            .is_some_and(|all| !all.iter().any(|h| h["agentReady"] == true));
        if at.elapsed() >= HARNESS_CACHE_TTL
            || (no_ready && at.elapsed() >= NO_READY_HARNESS_CACHE_TTL)
            || (wants_fill && at.elapsed() >= FILL_RETRY_FLOOR)
        {
            spawn_catalog_fill(state.clone(), *at);
        }
        return payload.clone();
    }
    seed_harnesses_locked(state, &mut cache).await
}

/// Commit one harness's full detection after setup or a sign-in changed it.
pub(super) async fn publish_harness(state: &AppState, info: &local::harness::HarnessInfo) {
    let mut cache = state.harnesses.lock().await;
    let claim = cache.is_some();
    if !claim {
        seed_harnesses_locked(state, &mut cache).await;
    }
    let Some((at, payload)) = cache.as_mut() else {
        return;
    };
    let Some(slot) = payload["harnesses"]
        .as_array_mut()
        .and_then(|all| all.iter_mut().find(|h| h["id"].as_str() == Some(info.id)))
    else {
        return;
    };
    *slot = json!(info);
    if claim {
        *at = std::time::Instant::now();
    }
    drop(cache);
    state.chat.emit_event("harness.catalog", json!({}));
}

async fn seed_harnesses_locked(
    state: &AppState,
    cache: &mut Option<(std::time::Instant, Value)>,
) -> Value {
    let harnesses = local::harness::detect_harnesses_snapshot().await;
    let payload = finish_harnesses_payload(harnesses);
    let cached_at = std::time::Instant::now();
    *cache = Some((cached_at, payload.clone()));
    spawn_catalog_fill(state.clone(), cached_at);
    payload
}

fn finish_harnesses_payload(harnesses: Vec<local::harness::HarnessInfo>) -> Value {
    json!({ "harnesses": harnesses })
}

/// True while any entry still waits on the background catalog fill.
pub(super) fn payload_is_provisional(payload: &Value) -> bool {
    payload["harnesses"].as_array().is_some_and(|all| {
        all.iter()
            .any(|h| h["catalogPending"].as_bool() == Some(true))
    })
}

fn spawn_catalog_fill(state: AppState, snapshot_at: std::time::Instant) {
    if state
        .harness_fill_in_flight
        .swap(true, std::sync::atomic::Ordering::SeqCst)
    {
        return;
    }
    tokio::spawn(async move {
        let _fill = FillGuard(state.harness_fill_in_flight.clone());
        let mut stream = std::pin::pin!(local::harness::detect_harnesses_each());
        let mut ordered = Vec::new();
        while let Some((index, info)) = futures::StreamExt::next(&mut stream).await {
            let mut published = false;
            {
                let mut cache = state.harnesses.lock().await;
                if let Some((at, payload)) = cache.as_mut() {
                    if *at == snapshot_at {
                        if let Some(slot) = payload["harnesses"].as_array_mut().and_then(|all| {
                            all.iter_mut().find(|h| h["id"].as_str() == Some(info.id))
                        }) {
                            *slot = json!(info);
                            published = true;
                        }
                    }
                }
            }
            if !published {
                ordered.push((index, info));
                continue;
            }
            state.chat.emit_event("harness.catalog", json!({}));
            ordered.push((index, info));
        }
        ordered.sort_by_key(|(index, _)| *index);
        let harnesses: Vec<local::harness::HarnessInfo> =
            ordered.into_iter().map(|(_, info)| info).collect();
        let payload = finish_harnesses_payload(harnesses);
        let committed = {
            let mut cache = state.harnesses.lock().await;
            if !matches!(cache.as_ref(), Some((at, _)) if *at == snapshot_at) {
                false
            } else {
                let filled_at = std::time::Instant::now();
                *cache = Some((filled_at, payload));
                true
            }
        };
        if !committed {
            return;
        }
        state.chat.emit_event("harness.catalog", json!({}));
    });
}

/// Clears the single-flight flag however the fill task exits once polled —
/// including the superseded-swap early return and a dropped future. (A task
/// dropped before its first poll leaks the flag, but that only happens at
/// runtime shutdown, where no fill will ever be wanted again.)
struct FillGuard(Arc<std::sync::atomic::AtomicBool>);

impl Drop for FillGuard {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

static SYSTEM_BROWSER_AUTH: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ConnectPlatformGatewayReq {
    account_url: String,
    token: String,
    #[serde(default)]
    user: Option<local::platform_gateway::GatewayUser>,
    #[serde(default)]
    deep_literature_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AuthorizePlatformGatewayReq {
    #[serde(default)]
    account_url: Option<String>,
    #[serde(default)]
    device_name: Option<String>,
    #[serde(default)]
    open_in_system_browser: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateAccountUrlReq {
    #[serde(default)]
    account_url: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct CallbackPlatformGatewayQuery {
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    error: Option<String>,
}

fn is_loopback_host_header(headers: &HeaderMap) -> bool {
    let Some(host) = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return false;
    };
    let hostname = if let Some(rest) = host.strip_prefix('[') {
        rest.split(']').next().unwrap_or("")
    } else {
        host.split(':').next().unwrap_or("")
    };
    hostname.eq_ignore_ascii_case("localhost")
        || hostname
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

pub(super) fn require_loopback_origin(headers: &HeaderMap) -> std::result::Result<(), ApiError> {
    if !is_loopback_host_header(headers) {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "仅允许从本机回环地址访问".into(),
        ));
    }
    let site = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok());
    let trusted = match site {
        Some("same-origin") => true,
        None => same_origin(headers),
        _ => false,
    };
    if !trusted {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "请在本地工作台确认该操作".into(),
        ));
    }
    Ok(())
}

pub(super) fn require_loopback_get_origin(
    headers: &HeaderMap,
) -> std::result::Result<(), ApiError> {
    if !is_loopback_host_header(headers) {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "仅允许从本机回环地址访问".into(),
        ));
    }
    if let Some(site) = headers.get("sec-fetch-site").and_then(|v| v.to_str().ok()) {
        if site != "same-origin" {
            return Err(ApiError(
                StatusCode::FORBIDDEN,
                "跨站请求已被本地工作台拒绝".into(),
            ));
        }
    }
    if headers.contains_key(axum::http::header::ORIGIN) && !same_origin(headers) {
        return Err(ApiError(
            StatusCode::FORBIDDEN,
            "跨来源请求已被本地工作台拒绝".into(),
        ));
    }
    Ok(())
}

pub(super) async fn platform_gateway_status(headers: HeaderMap) -> ApiResult {
    require_loopback_get_origin(&headers)?;
    blocking_api(move || Ok(Json(json!(local::platform_gateway::status()?)))).await
}

pub(super) async fn connect_platform_gateway(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ConnectPlatformGatewayReq>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let previous = local::platform_gateway::active_account();
    let status = local::platform_gateway::connect_with_token(
        &req.account_url,
        &req.token,
        req.user,
        req.deep_literature_url,
    )
    .await
    .map_err(|e| bad_request(e.to_string()))?;
    let status_for_sync = status.clone();
    let _ = tokio::task::spawn_blocking(move || {
        local_service::sync_same_email_owner_after_connect(previous.as_ref(), &status_for_sync);
    })
    .await;
    *state.harnesses.lock().await = None;
    state
        .chat
        .emit_event("platform.gateway", json!({ "status": "connected" }));
    Ok(Json(json!(status)))
}

pub(super) async fn refresh_platform_gateway(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let status = local::platform_gateway::refresh()
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    *state.harnesses.lock().await = None;
    state
        .chat
        .emit_event("platform.gateway", json!({ "status": "refreshed" }));
    Ok(Json(json!(status)))
}

pub(super) async fn disconnect_platform_gateway(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    local::platform_gateway::disconnect()
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    *state.harnesses.lock().await = None;
    state
        .chat
        .emit_event("platform.gateway", json!({ "status": "disconnected" }));
    Ok(Json(json!({ "ok": true })))
}

pub(super) async fn quota_platform_gateway(headers: HeaderMap) -> ApiResult {
    require_loopback_get_origin(&headers)?;
    let quota = local::platform_gateway::fetch_quota()
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(quota))
}

pub(super) async fn update_platform_account_url(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<UpdateAccountUrlReq>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let raw = req.account_url;
    let payload = blocking_api(move || {
        let updated = local::platform_gateway::save_account_url(raw.as_deref())?;
        let status = local::platform_gateway::status()?;
        Ok(Json(json!({
            "accountUrl": updated,
            "accountUrlMismatch": status.account_url_mismatch,
        })))
    })
    .await?;
    state.chat.emit_event(
        "platform.gateway",
        json!({ "status": "account_url_updated" }),
    );
    Ok(payload)
}

pub(super) async fn platform_gateway_history(headers: HeaderMap) -> ApiResult {
    require_loopback_get_origin(&headers)?;
    let data = local::platform_gateway::fetch_history_index()
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(data))
}

pub(super) async fn create_platform_gateway_history(
    headers: HeaderMap,
    Json(payload): Json<Value>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let data = local::platform_gateway::archive_history_item(payload)
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(data))
}

pub(super) async fn delete_platform_gateway_history(
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let data = local::platform_gateway::delete_history_item(&id)
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(data))
}

pub(super) async fn platform_gateway_devices(headers: HeaderMap) -> ApiResult {
    require_loopback_get_origin(&headers)?;
    let data = local::platform_gateway::list_devices()
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(data))
}

pub(super) async fn revoke_platform_gateway_device(
    headers: HeaderMap,
    Path(id): Path<String>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let data = local::platform_gateway::revoke_device(&id)
        .await
        .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(data))
}

#[derive(Deserialize)]
pub(super) struct CaseDetailQuery {
    meta: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct CaseAssetQuery {
    name: Option<String>,
}

fn case_proxy_error_response(err: crate::error::Error) -> Response {
    let msg = err.to_string();
    let status = if msg.contains("暂不支持桌面端代理") {
        StatusCode::NOT_IMPLEMENTED
    } else if msg.contains("尚未连接云端账号")
        || msg.contains("已失效")
        || msg.contains("已过期")
        || msg.contains("已撤销")
    {
        StatusCode::UNAUTHORIZED
    } else {
        StatusCode::BAD_GATEWAY
    };
    (status, Json(json!({ "error": msg }))).into_response()
}

fn stream_case_proxy_response(upstream: reqwest::Response, is_head: bool) -> Response {
    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut builder = Response::builder().status(status);
    let upstream_headers = upstream.headers();
    for name in [
        "content-type",
        "content-length",
        "content-encoding",
        "content-range",
        "accept-ranges",
        "content-disposition",
        "content-security-policy",
        "etag",
        "last-modified",
        "x-content-type-options",
        "x-openresearch-presentation",
        "x-case-json-bytes",
        "x-token-quota-request-id",
        "x-accel-buffering",
    ] {
        if let Some(value) = upstream_headers.get(name) {
            builder = builder.header(name, value);
        }
    }
    builder = builder.header("cache-control", "private, no-store");
    let body = if is_head {
        axum::body::Body::empty()
    } else {
        axum::body::Body::from_stream(upstream.bytes_stream())
    };
    builder
        .body(body)
        .unwrap_or_else(|_| StatusCode::BAD_GATEWAY.into_response())
}

pub(super) async fn platform_gateway_cases(headers: HeaderMap) -> Response {
    if let Err(err) = require_loopback_get_origin(&headers) {
        return err.into_response();
    }
    let locale = crate::locale::Locale::from_headers(&headers);
    match local::platform_gateway::proxy_public_case_request(
        reqwest::Method::GET,
        "/api/platform/local-client/cases",
        None,
        None,
        Some(locale.as_tag()),
    )
    .await
    {
        Ok(upstream) => stream_case_proxy_response(upstream, false),
        Err(err) => case_proxy_error_response(err),
    }
}

pub(super) async fn platform_gateway_case_detail(
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<CaseDetailQuery>,
) -> Response {
    if let Err(err) = require_loopback_get_origin(&headers) {
        return err.into_response();
    }
    let locale = crate::locale::Locale::from_headers(&headers);
    if !local::platform_gateway::is_valid_uuid(&id) {
        let msg = if locale == crate::locale::Locale::ZhCn {
            "案例不存在或尚未发布"
        } else {
            "Case not found or not yet published"
        };
        return (StatusCode::NOT_FOUND, Json(json!({ "error": msg }))).into_response();
    }
    let meta_only = query.meta.as_deref() == Some("1");
    let path_suffix = if meta_only {
        format!("/api/platform/local-client/cases/{id}?meta=1")
    } else {
        format!("/api/platform/local-client/cases/{id}")
    };
    let accept_encoding = if !meta_only
        && headers
            .get(axum::http::header::ACCEPT_ENCODING)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.to_ascii_lowercase().contains("gzip"))
    {
        Some("gzip")
    } else {
        None
    };
    match local::platform_gateway::proxy_public_case_request(
        reqwest::Method::GET,
        &path_suffix,
        accept_encoding,
        None,
        Some(locale.as_tag()),
    )
    .await
    {
        Ok(upstream) => stream_case_proxy_response(upstream, false),
        Err(err) => case_proxy_error_response(err),
    }
}

pub(super) async fn platform_gateway_case_asset(
    method: axum::http::Method,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<CaseAssetQuery>,
) -> Response {
    if let Err(err) = require_loopback_get_origin(&headers) {
        return err.into_response();
    }
    let locale = crate::locale::Locale::from_headers(&headers);
    let not_found_msg = if locale == crate::locale::Locale::ZhCn {
        "案例文件不存在或案例已下架"
    } else {
        "Case file not found or case is unpublished"
    };
    let Some(name) = query.name.as_deref() else {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": not_found_msg })),
        )
            .into_response();
    };
    if !local::platform_gateway::is_valid_uuid(&id)
        || !local::platform_gateway::is_valid_case_asset_name(name)
    {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": not_found_msg })),
        )
            .into_response();
    }
    let is_head = method == axum::http::Method::HEAD;
    let req_method = if is_head {
        reqwest::Method::HEAD
    } else {
        reqwest::Method::GET
    };
    let range = headers
        .get(axum::http::header::RANGE)
        .and_then(|v| v.to_str().ok())
        .filter(|v| !is_head && local::platform_gateway::is_valid_range_header(v));
    let path_suffix = format!(
        "/api/platform/local-client/cases/{id}/assets?name={}",
        urlencoding::encode(name)
    );
    match local::platform_gateway::proxy_public_case_request(
        req_method,
        &path_suffix,
        None,
        range,
        Some(locale.as_tag()),
    )
    .await
    {
        Ok(upstream) => stream_case_proxy_response(upstream, is_head),
        Err(err) => case_proxy_error_response(err),
    }
}

pub(super) async fn platform_gateway_case_file(
    headers: HeaderMap,
    Path((id, file_id)): Path<(String, String)>,
) -> Response {
    if let Err(err) = require_loopback_get_origin(&headers) {
        return err.into_response();
    }
    let locale = crate::locale::Locale::from_headers(&headers);
    if !local::platform_gateway::is_valid_uuid(&id)
        || !local::platform_gateway::is_valid_uuid(&file_id)
    {
        let msg = if locale == crate::locale::Locale::ZhCn {
            "成果文件不存在或案例已下架"
        } else {
            "Artifact file not found or case is unpublished"
        };
        return (StatusCode::NOT_FOUND, Json(json!({ "error": msg }))).into_response();
    }
    let path_suffix = format!("/api/platform/local-client/cases/{id}/files/{file_id}");
    match local::platform_gateway::proxy_public_case_request(
        reqwest::Method::GET,
        &path_suffix,
        None,
        None,
        Some(locale.as_tag()),
    )
    .await
    {
        Ok(upstream) => stream_case_proxy_response(upstream, false),
        Err(err) => case_proxy_error_response(err),
    }
}

pub(super) async fn platform_gateway_literature_proxy(
    method: axum::http::Method,
    headers: HeaderMap,
    Path(rest): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    body_bytes: axum::body::Bytes,
) -> Response {
    let is_head = method == axum::http::Method::HEAD;
    let is_read = method == axum::http::Method::GET || is_head;
    if is_read {
        if let Err(err) = require_loopback_get_origin(&headers) {
            return err.into_response();
        }
    } else if let Err(err) = require_loopback_origin(&headers) {
        return err.into_response();
    }
    let Ok(req_method) = reqwest::Method::from_bytes(method.as_str().as_bytes()) else {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    };
    if !local::platform_gateway::is_valid_literature_proxy_path(&req_method, &rest) {
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "不支持的文献代理路径" })),
        )
            .into_response();
    }
    let range = headers
        .get(axum::http::header::RANGE)
        .and_then(|v| v.to_str().ok())
        .filter(|v| !is_head && local::platform_gateway::is_valid_range_header(v));
    let content_type = headers
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let raw_body = if body_bytes.is_empty() {
        None
    } else {
        Some((body_bytes.to_vec(), content_type))
    };
    let locale = crate::locale::Locale::from_headers(&headers);
    match local::platform_gateway::proxy_literature_request(
        req_method,
        &rest,
        raw_query.as_deref(),
        raw_body,
        range,
        Some(locale.as_tag()),
    )
    .await
    {
        Ok(upstream) => stream_case_proxy_response(upstream, is_head),
        Err(err) => case_proxy_error_response(err),
    }
}

pub(super) async fn platform_gateway_paper_tracking_root(
    method: axum::http::Method,
    headers: HeaderMap,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    body_bytes: axum::body::Bytes,
) -> ApiResult {
    forward_paper_tracking_proxy(method, headers, "", raw_query, body_bytes).await
}

pub(super) async fn platform_gateway_paper_tracking_proxy(
    method: axum::http::Method,
    headers: HeaderMap,
    Path(rest): Path<String>,
    axum::extract::RawQuery(raw_query): axum::extract::RawQuery,
    body_bytes: axum::body::Bytes,
) -> ApiResult {
    forward_paper_tracking_proxy(method, headers, &rest, raw_query, body_bytes).await
}

async fn forward_paper_tracking_proxy(
    method: axum::http::Method,
    headers: HeaderMap,
    rest: &str,
    raw_query: Option<String>,
    body_bytes: axum::body::Bytes,
) -> ApiResult {
    let is_read = method == axum::http::Method::GET || method == axum::http::Method::HEAD;
    if is_read {
        require_loopback_get_origin(&headers)?;
    } else {
        require_loopback_origin(&headers)?;
    }
    let locale = crate::locale::Locale::from_headers(&headers);
    let req_method = match method {
        axum::http::Method::GET => reqwest::Method::GET,
        axum::http::Method::POST => reqwest::Method::POST,
        axum::http::Method::PATCH => reqwest::Method::PATCH,
        axum::http::Method::DELETE => reqwest::Method::DELETE,
        _ => {
            return Err(bad_request(
                locale.text("Unsupported request method", "不支持的请求方法"),
            ))
        }
    };
    let payload = if body_bytes.is_empty() || is_read {
        None
    } else {
        Some(serde_json::from_slice::<Value>(&body_bytes).map_err(|_| {
            bad_request(locale.text("Request body is not valid JSON", "请求体不是合法 JSON"))
        })?)
    };
    let data = local::platform_gateway::proxy_paper_tracking(
        req_method,
        rest,
        raw_query.as_deref(),
        payload,
        Some(locale.as_tag()),
    )
    .await
    .map_err(|e| bad_request(e.to_string()))?;
    Ok(Json(data))
}

pub(super) async fn platform_gateway_admin_proxy(
    method: axum::http::Method,
    headers: HeaderMap,
    Path(_rest): Path<String>,
    axum::extract::RawQuery(_raw_query): axum::extract::RawQuery,
    _body_bytes: axum::body::Bytes,
) -> Response {
    let is_read = method == axum::http::Method::GET || method == axum::http::Method::HEAD;
    if is_read {
        if let Err(err) = require_loopback_get_origin(&headers) {
            return err.into_response();
        }
    } else if let Err(err) = require_loopback_origin(&headers) {
        return err.into_response();
    }
    (
        StatusCode::FORBIDDEN,
        Json(json!({
            "error": "桌面客户端不支持直接调用平台管理接口，请在系统浏览器中打开网页管理后台操作"
        })),
    )
        .into_response()
}

pub(super) async fn authorize_platform_gateway(
    headers: HeaderMap,
    Json(req): Json<AuthorizePlatformGatewayReq>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let account_url = req
        .account_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(local::platform_gateway::default_account_url);
    let host = headers
        .get(axum::http::header::HOST)
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| bad_request("缺少本地服务 Host 头"))?;
    let callback_origin = format!("http://{host}");
    let device_name = req
        .device_name
        .unwrap_or_else(|| "MobileSci Desktop".to_string());
    let authorize_url =
        local::platform_gateway::start_authorize(&account_url, &callback_origin, &device_name)
            .map_err(|e| bad_request(e.to_string()))?;
    SYSTEM_BROWSER_AUTH.store(
        req.open_in_system_browser,
        std::sync::atomic::Ordering::SeqCst,
    );
    if req.open_in_system_browser {
        crate::browser::open_browser(&authorize_url);
    }
    Ok(Json(json!({
        "authorizeUrl": authorize_url,
        "openedInBrowser": req.open_in_system_browser,
    })))
}

pub(super) async fn callback_platform_gateway(
    State(state): State<AppState>,
    Query(q): Query<CallbackPlatformGatewayQuery>,
) -> axum::response::Response {
    use axum::response::{Html, IntoResponse, Redirect};
    let via_system_browser = SYSTEM_BROWSER_AUTH.swap(false, std::sync::atomic::Ordering::SeqCst);
    if let Some(err) = q.error.filter(|s| !s.trim().is_empty()) {
        let escaped = html_escape(&err);
        return (
            StatusCode::BAD_REQUEST,
            Html(format!(
                "<!doctype html><meta charset='utf-8'><body style='font-family:system-ui;padding:32px'><h2>本地客户端授权失败</h2><p>{escaped}</p><p><a href='/projects'>返回工作台</a></p></body>"
            )),
        )
            .into_response();
    }
    let (Some(code), Some(state_param)) = (q.code, q.state) else {
        return (
            StatusCode::BAD_REQUEST,
            Html("<!doctype html><meta charset='utf-8'><body style='font-family:system-ui;padding:32px'><h2>缺少授权参数</h2><p><a href='/projects'>返回工作台</a></p></body>"),
        )
            .into_response();
    };
    let previous = local::platform_gateway::active_account();
    match local::platform_gateway::complete_callback(&code, &state_param).await {
        Ok(status) => {
            let status_for_sync = status.clone();
            let _ = tokio::task::spawn_blocking(move || {
                local_service::sync_same_email_owner_after_connect(
                    previous.as_ref(),
                    &status_for_sync,
                );
            })
            .await;
            *state.harnesses.lock().await = None;
            state
                .chat
                .emit_event("platform.gateway", json!({ "status": "connected" }));
            if via_system_browser {
                let email = html_escape(
                    status
                        .user
                        .as_ref()
                        .map(|u| u.email.as_str())
                        .unwrap_or("MobileSci 用户"),
                );
                Html(format!(
                    "<!doctype html><meta charset='utf-8'><title>授权成功</title><body style='font-family:system-ui;max-width:460px;margin:64px auto;padding:24px;line-height:1.6'><h2>本机客户端授权成功</h2><p>已连接账号 <strong>{email}</strong>。您现在可以关闭此浏览器标签页，返回 MobileSci 桌面客户端继续使用。</p><p><a href='/projects'>直接在浏览器查看本地工作台</a></p></body>"
                ))
                .into_response()
            } else {
                Redirect::to("/projects").into_response()
            }
        }
        Err(err) => {
            let escaped = html_escape(&err.to_string());
            (
                StatusCode::BAD_REQUEST,
                Html(format!(
                    "<!doctype html><meta charset='utf-8'><body style='font-family:system-ui;padding:32px'><h2>连接云端账号失败</h2><p>{escaped}</p><p><a href='/projects'>返回工作台</a></p></body>"
                )),
            )
                .into_response()
        }
    }
}

fn html_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}
