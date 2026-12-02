use std::sync::Arc;

use axum::body::Body;
use axum::extract::ws::WebSocketUpgrade;
use axum::extract::{DefaultBodyLimit, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, RequestExt as _, Router};
use futures::TryStreamExt as _;

use super::probe::*;
use super::{
    disconnect_session, install_and_connect, reconnect_session, reconnect_session_inner,
    update_session_if_current, validated_dev_origin, RemoteInstallPathsInfo, RemoteSession,
    DASHBOARD_PROTOCOL,
};
use crate::commands::remote_host::{ControlResponse, HostDescriptor};
use crate::error::{anyhow, Result};

pub(super) fn gateway_router(session: Arc<RemoteSession>) -> Router {
    Router::new()
        .route("/_orx/runtime", get(gateway_runtime))
        .route("/_orx/ssh/connect", get(gateway_ssh_connect))
        .route("/_orx/ssh/repair", get(gateway_ssh_repair))
        .route("/_orx/install", post(gateway_install))
        .route("/_orx/reconnect", post(gateway_reconnect))
        .route("/_orx/start-host", post(gateway_start_new_host))
        .route("/_orx/disconnect", post(gateway_disconnect))
        .route(
            "/_orx/stop-host",
            get(gateway_stop_host_preview).post(gateway_stop_host),
        )
        .fallback(gateway_fallback)
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
        .layer(middleware::from_fn(crate::commands::up::track_active))
        .layer(middleware::from_fn(gateway_loopback_guard))
        .with_state(session)
}

pub(super) async fn gateway_ssh_connect(
    State(session): State<Arc<RemoteSession>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
    Query(req): Query<crate::commands::up::SshConnectReq>,
) -> Response {
    let expected_host = session.info.read().await.host.clone();
    if req.host.trim() != expected_host {
        return gateway_error(
            StatusCode::BAD_REQUEST,
            "SSH host does not match this session.".into(),
        );
    }
    crate::commands::up::ssh_connect_to_target(headers, ws, req, session.target.clone()).await
}

pub(super) async fn gateway_ssh_repair(
    State(session): State<Arc<RemoteSession>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let (host, command) = {
        let info = session.info.read().await;
        (info.host.clone(), info.repair_command.clone())
    };
    let Some(command) = command else {
        return gateway_error(
            StatusCode::BAD_REQUEST,
            "No repair is pending for this session.".into(),
        );
    };
    // The command stays server-derived: the client only asks for it to run.
    crate::commands::up::ssh_run_to_target(headers, ws, host, session.target.clone(), command).await
}

pub(crate) async fn loopback_guard(request: Request, next: Next) -> Response {
    loopback_guard_inner(request, next, true).await
}

pub(super) async fn gateway_loopback_guard(request: Request, next: Next) -> Response {
    loopback_guard_inner(request, next, false).await
}

pub(super) async fn loopback_guard_inner(
    request: Request,
    next: Next,
    allow_dev_origin: bool,
) -> Response {
    let host = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok());
    let Some(host) = host.filter(|value| loopback_host(value)) else {
        return secure_response(gateway_error(
            StatusCode::BAD_REQUEST,
            "Invalid Host header.".into(),
        ));
    };
    let websocket = request
        .headers()
        .get(header::UPGRADE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("websocket"));
    let unsafe_method = !matches!(
        *request.method(),
        axum::http::Method::GET | axum::http::Method::HEAD | axum::http::Method::OPTIONS
    );
    if (unsafe_method || websocket)
        && request
            .headers()
            .get("sec-fetch-site")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| value.eq_ignore_ascii_case("cross-site"))
    {
        return secure_response(gateway_error(
            StatusCode::FORBIDDEN,
            "Cross-site requests are not allowed.".into(),
        ));
    }
    if unsafe_method || websocket {
        let origin = request
            .headers()
            .get(header::ORIGIN)
            .and_then(|value| value.to_str().ok());
        let expected = format!("http://{host}");
        let allowed_dev = allow_dev_origin.then(validated_dev_origin).flatten();
        let valid = origin.is_none() && !websocket
            || origin
                .is_some_and(|value| value == expected || allowed_dev.as_deref() == Some(value));
        if !valid {
            return secure_response(gateway_error(
                StatusCode::FORBIDDEN,
                "Invalid Origin header.".into(),
            ));
        }
    }
    secure_response(next.run(request).await)
}

pub(super) fn secure_response(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    headers.insert(
        "cross-origin-opener-policy",
        HeaderValue::from_static("same-origin"),
    );
    if headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("text/html"))
    {
        headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
        headers.insert(
            "content-security-policy",
            HeaderValue::from_static("frame-ancestors 'none'"),
        );
    }
    response
}

pub(super) fn loopback_host(value: &str) -> bool {
    let host = if value.starts_with('[') {
        value
            .split_once(']')
            .map(|(host, _)| host.trim_start_matches('['))
            .unwrap_or(value)
    } else {
        value.split_once(':').map(|(host, _)| host).unwrap_or(value)
    };
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|address| address.is_loopback())
}

pub(super) async fn gateway_runtime(
    State(session): State<Arc<RemoteSession>>,
) -> Json<serde_json::Value> {
    Json(serde_json::json!({
        "kind": "ssh",
        "version": env!("CARGO_PKG_VERSION"),
        "dashboardProtocol": DASHBOARD_PROTOCOL,
        "session": session.info.read().await.clone(),
    }))
}

pub(super) async fn gateway_install(
    State(session): State<Arc<RemoteSession>>,
    Json(paths): Json<RemoteInstallPathsInfo>,
) -> Response {
    match install_and_connect(session, paths).await {
        Ok(info) => Json(serde_json::json!(info)).into_response(),
        Err(error) => gateway_error(StatusCode::BAD_REQUEST, error.to_string()),
    }
}

pub(super) async fn gateway_reconnect(State(session): State<Arc<RemoteSession>>) -> Response {
    Json(serde_json::json!(reconnect_session(session).await)).into_response()
}

pub(super) async fn gateway_start_new_host(State(session): State<Arc<RemoteSession>>) -> Response {
    {
        let mut info = session.info.write().await;
        info.can_start_new_host = false;
    }
    Json(serde_json::json!(
        reconnect_session_inner(session, true).await
    ))
    .into_response()
}

pub(super) async fn gateway_disconnect(State(session): State<Arc<RemoteSession>>) -> Response {
    disconnect_session(&session).await;
    Json(serde_json::json!(session.info.read().await.clone())).into_response()
}

pub(super) async fn gateway_stop_host_preview(
    State(session): State<Arc<RemoteSession>>,
) -> Response {
    match remote_stop_context(&session).await {
        Ok((descriptor, preview, _, _)) => Json(serde_json::json!({
            "instanceId": descriptor.instance_id,
            "activeTurnCount": preview.active_turn_count,
            "queuedMessageCount": preview.queued_message_count,
            "pendingPermissionCount": preview.pending_permission_count,
            "activeRunCount": preview.active_run_count,
            "attachmentCount": preview.attachment_count,
        }))
        .into_response(),
        Err(error) => gateway_error(StatusCode::CONFLICT, error.to_string()),
    }
}

pub(super) async fn gateway_stop_host(
    State(session): State<Arc<RemoteSession>>,
    Json(request): Json<crate::commands::remote_host::StopRequest>,
) -> Response {
    let result = async {
        let (_, _, remote_orx, paths) = remote_stop_context(&session).await?;
        let body = format!("{}\n", serde_json::to_string(&request)?);
        let output = crate::jobs::ssh::ssh_run(
            &session.target,
            &remote_host_cmd(&remote_orx.path, &paths, "stop")?,
            Some(&body),
        )
        .await?;
        parse_control_response(&output)
            .ok_or_else(|| anyhow!("The remote OpenResearch host returned an invalid response."))
    }
    .await;
    match result {
        Ok(ControlResponse::Accepted) => {
            let generation = disconnect_session(&session).await;
            update_session_if_current(&session, generation, |info| {
                info.can_start_new_host = true;
            })
            .await;
            (
                StatusCode::ACCEPTED,
                Json(serde_json::json!({ "accepted": true })),
            )
                .into_response()
        }
        Ok(ControlResponse::Conflict {
            error,
            descriptor,
            preview,
        }) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": error,
                "instanceId": descriptor.instance_id,
                "activeTurnCount": preview.active_turn_count,
                "queuedMessageCount": preview.queued_message_count,
                "pendingPermissionCount": preview.pending_permission_count,
                "activeRunCount": preview.active_run_count,
                "attachmentCount": preview.attachment_count,
            })),
        )
            .into_response(),
        Ok(ControlResponse::Error { error }) => gateway_error(StatusCode::CONFLICT, error),
        Ok(_) => gateway_error(
            StatusCode::BAD_GATEWAY,
            "Unexpected remote OpenResearch stop response.".into(),
        ),
        Err(error) => gateway_error(StatusCode::BAD_GATEWAY, error.to_string()),
    }
}

pub(super) async fn remote_stop_context(
    session: &RemoteSession,
) -> Result<(
    HostDescriptor,
    crate::commands::remote_host::StopPreview,
    RemoteOrx,
    RemoteInstallPaths,
)> {
    let host = session.info.read().await.host.clone();
    let paths = remote_install_paths(&session.target, &host).await?;
    let remote_orx = find_remote_orx(&session.target, &host)
        .await?
        .ok_or_else(|| anyhow!("OpenResearch is no longer installed on '{host}'."))?;
    let (descriptor, preview) =
        remote_host_control_status(&session.target, &remote_orx.path, &paths)
            .await?
            .ok_or_else(|| anyhow!("The persistent OpenResearch host is not running."))?;
    Ok((descriptor, preview, remote_orx, paths))
}

pub(super) fn gateway_error(status: StatusCode, error: String) -> Response {
    (status, Json(serde_json::json!({ "error": error }))).into_response()
}

pub(super) async fn gateway_fallback(
    State(session): State<Arc<RemoteSession>>,
    request: Request,
) -> Response {
    let path = request.uri().path();
    if path == "/api" || path.starts_with("/api/") {
        let Some(route) = session.route.read().await.clone() else {
            return gateway_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "The remote OpenResearch connection is unavailable.".into(),
            );
        };
        return proxy_request(
            &session.client,
            request,
            &format!("http://127.0.0.1:{}", route.port),
            Some(&route.token),
        )
        .await;
    }
    if let Some(origin) = &session.dev_origin {
        return proxy_request(&session.client, request, origin, None).await;
    }
    crate::commands::up::spa(request.uri().clone()).await
}

pub(super) async fn proxy_request(
    client: &reqwest::Client,
    mut request: Request,
    origin: &str,
    bearer: Option<&str>,
) -> Response {
    let browser_origin = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(|host| format!("http://{host}"))
        .unwrap_or_default();
    let websocket = request
        .headers()
        .get(header::UPGRADE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("websocket"));
    let downstream_upgrade = websocket.then(|| hyper::upgrade::on(&mut request));
    let path = request
        .uri()
        .path_and_query()
        .map(|value| value.as_str())
        .unwrap_or("/");
    let url = format!("{origin}{path}");
    let method = request.method().clone();
    let (parts, body) = request.with_limited_body().into_parts();
    let mut headers = sanitized_request_headers(parts.headers, origin, bearer);
    if websocket {
        headers.insert(header::CONNECTION, HeaderValue::from_static("Upgrade"));
        headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
    }
    let mut upstream = client.request(method, &url).headers(headers);
    if !websocket {
        upstream = upstream.body(reqwest::Body::wrap_stream(body.into_data_stream()));
    }
    let response = match upstream.send().await {
        Ok(response) => response,
        Err(error) => {
            return gateway_error(
                StatusCode::BAD_GATEWAY,
                format!("Remote request failed: {error}"),
            )
        }
    };
    if websocket {
        return proxy_websocket(
            response,
            downstream_upgrade.expect("upgrade present"),
            &browser_origin,
            origin,
        )
        .await;
    }
    proxy_http_response(response, &browser_origin, origin)
}

pub(super) fn connection_header_names(headers: &HeaderMap) -> Vec<HeaderName> {
    headers
        .get_all(header::CONNECTION)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(','))
        .filter_map(|value| HeaderName::from_bytes(value.trim().as_bytes()).ok())
        .collect()
}

pub(super) fn hop_by_hop(name: &HeaderName, nominated: &[HeaderName]) -> bool {
    nominated.iter().any(|candidate| candidate == name)
        || matches!(
            name.as_str(),
            "connection"
                | "keep-alive"
                | "proxy-authenticate"
                | "proxy-authorization"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
        )
}

pub(super) fn sanitized_request_headers(
    source: HeaderMap,
    origin: &str,
    bearer: Option<&str>,
) -> HeaderMap {
    let had_referer = source.contains_key(header::REFERER);
    let nominated = connection_header_names(&source);
    let mut headers = HeaderMap::new();
    for (name, value) in &source {
        if hop_by_hop(name, &nominated)
            || matches!(
                name.as_str(),
                "host"
                    | "authorization"
                    | "cookie"
                    | "forwarded"
                    | "x-forwarded-for"
                    | "x-forwarded-host"
                    | "x-forwarded-proto"
                    | "origin"
                    | "referer"
            )
        {
            continue;
        }
        headers.append(name, value.clone());
    }
    if let Ok(value) = HeaderValue::from_str(origin) {
        headers.insert(header::ORIGIN, value);
    }
    if let Ok(url) = reqwest::Url::parse(origin) {
        if let Some(authority) = url.host_str().map(|host| match url.port() {
            Some(port) => format!("{host}:{port}"),
            None => host.to_string(),
        }) {
            if let Ok(value) = HeaderValue::from_str(&authority) {
                headers.insert(header::HOST, value);
            }
        }
    }
    if had_referer {
        if let Ok(value) = HeaderValue::from_str(&format!("{origin}/")) {
            headers.insert(header::REFERER, value);
        }
    }
    if let Some(token) = bearer {
        if let Ok(value) = HeaderValue::from_str(&format!("Bearer {token}")) {
            headers.insert(header::AUTHORIZATION, value);
        }
    }
    headers
}

pub(super) fn proxy_http_response(
    response: reqwest::Response,
    browser_origin: &str,
    upstream_origin: &str,
) -> Response {
    let status = response.status();
    let nominated = connection_header_names(response.headers());
    let mut builder = Response::builder().status(status);
    for (name, value) in response.headers() {
        if hop_by_hop(name, &nominated)
            || name == header::SET_COOKIE
            || name.as_str().starts_with("access-control-")
        {
            continue;
        }
        if name == header::LOCATION {
            if let Ok(location) = value.to_str() {
                if let Some(rewritten) =
                    rewrite_loopback_location(location, browser_origin, upstream_origin)
                {
                    builder = builder.header(name, rewritten);
                    continue;
                }
            }
        }
        builder = builder.header(name, value);
    }
    let stream = response.bytes_stream().map_err(std::io::Error::other);
    builder
        .body(Body::from_stream(stream))
        .unwrap_or_else(|error| gateway_error(StatusCode::BAD_GATEWAY, error.to_string()))
}

pub(super) fn rewrite_loopback_location(
    location: &str,
    browser_origin: &str,
    upstream_origin: &str,
) -> Option<String> {
    let url = reqwest::Url::parse(location).ok()?;
    let upstream = reqwest::Url::parse(upstream_origin).ok()?;
    if url.port_or_known_default() != upstream.port_or_known_default()
        || !url.host_str().is_some_and(|host| {
            host == "localhost"
                || host
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
        })
    {
        return None;
    }
    let mut rewritten = format!("{}{}", browser_origin, url.path());
    if let Some(query) = url.query() {
        rewritten.push('?');
        rewritten.push_str(query);
    }
    if let Some(fragment) = url.fragment() {
        rewritten.push('#');
        rewritten.push_str(fragment);
    }
    Some(rewritten)
}

pub(super) async fn proxy_websocket(
    response: reqwest::Response,
    downstream_upgrade: hyper::upgrade::OnUpgrade,
    browser_origin: &str,
    upstream_origin: &str,
) -> Response {
    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        return proxy_http_response(response, browser_origin, upstream_origin);
    }
    let headers = response.headers().clone();
    let upstream_upgrade = response.upgrade();
    tokio::spawn(async move {
        let (Ok(downstream), Ok(upstream)) = (downstream_upgrade.await, upstream_upgrade.await)
        else {
            return;
        };
        let mut downstream = hyper_util::rt::TokioIo::new(downstream);
        let mut upstream = upstream;
        let _ = tokio::io::copy_bidirectional(&mut downstream, &mut upstream).await;
    });
    let mut builder = Response::builder().status(StatusCode::SWITCHING_PROTOCOLS);
    for name in [
        header::CONNECTION,
        header::UPGRADE,
        header::SEC_WEBSOCKET_ACCEPT,
        header::SEC_WEBSOCKET_EXTENSIONS,
        header::SEC_WEBSOCKET_PROTOCOL,
    ] {
        if let Some(value) = headers.get(&name) {
            builder = builder.header(name, value);
        }
    }
    builder
        .body(Body::empty())
        .unwrap_or_else(|error| gateway_error(StatusCode::BAD_GATEWAY, error.to_string()))
}
