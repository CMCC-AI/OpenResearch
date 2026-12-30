use super::*;

pub(super) fn hosted_mode_enabled() -> bool {
    std::env::var("ORX_HOSTED_MODE").ok().is_some_and(|v| {
        let trimmed = v.trim();
        trimmed == "1" || trimmed.eq_ignore_ascii_case("true")
    })
}

fn has_segment_prefix(path: &str, prefix: &str) -> bool {
    path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('/'))
}

pub(super) fn is_hosted_mode_blocked_path(path: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "/api/internal",
        "/api/remote",
        "/api/update",
        "/api/overleaf",
        "/api/files/abs",
        "/api/settings/data-dir",
        "/api/settings/desktop",
        "/api/settings/ssh",
        "/api/settings/commands",
        "/api/settings/openresearch",
        "/api/settings/env",
        "/api/settings/hf",
        "/api/settings/modal",
        "/api/settings/tinker",
        "/api/settings/k8s",
        "/api/settings/local/usage",
        "/api/local-models",
        "/api/platform-gateway",
        "/api/local-service",
    ];
    if PREFIXES
        .iter()
        .any(|prefix| has_segment_prefix(path, prefix))
    {
        return true;
    }
    matches!(
        path,
        "/api/project-path/pick" | "/api/git/install" | "/api/harnesses/setup"
    ) || (path.starts_with("/api/projects/") && path.contains("/file/overleaf"))
        || (path.starts_with("/api/")
            && (path.ends_with("/file/open") || path.ends_with("/file/reveal")))
}

pub(super) async fn enforce_hosted_mode(request: axum::extract::Request, next: Next) -> Response {
    if is_hosted_mode_blocked_path(request.uri().path()) {
        return StatusCode::NOT_FOUND.into_response();
    }
    next.run(request).await
}

pub(super) async fn require_remote_auth(
    State(auth): State<RemoteAuth>,
    request: axum::extract::Request,
    next: Next,
) -> Response {
    let path = request.uri().path();
    if remote_route_forbidden(path) {
        return ApiError(
            StatusCode::FORBIDDEN,
            "This action is unavailable in an SSH workspace.".into(),
        )
        .into_response();
    }
    let provided = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(|value| Sha256::digest(value.as_bytes()));
    let session = provided
        .as_ref()
        .is_some_and(|digest| auth.matches_attachment(digest));
    let callback = is_remote_callback_route(request.method(), path)
        && provided
            .as_ref()
            .is_some_and(|digest| auth.matches_callback(digest));
    if session || callback {
        next.run(request).await
    } else {
        ApiError(
            StatusCode::UNAUTHORIZED,
            "Remote session authentication required.".into(),
        )
        .into_response()
    }
}

pub(super) fn remote_route_forbidden(path: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "/api/remote",
        "/api/settings/desktop",
        "/api/settings/env",
        "/api/files/abs",
        "/api/overleaf",
        "/api/platform-gateway",
        "/api/local-service",
        "/api/mcp",
    ];
    if PREFIXES
        .iter()
        .any(|prefix| has_segment_prefix(path, prefix))
    {
        return true;
    }
    matches!(
        path,
        "/api/project-path/pick"
            | "/api/git/install"
            | "/api/update"
            | "/api/update/check"
            | "/api/update/apply"
            | "/api/update/open-installer"
            | "/api/update/restart"
            | "/api/update/auto"
            | "/api/update/install-cli"
            | "/api/settings/data-dir"
            | "/api/settings/data-dir/move"
            | "/api/settings/openresearch/ssh-key"
            | "/api/settings/openresearch/login"
            | "/api/settings/commands/run"
            | "/api/harnesses/setup"
    ) || (path.starts_with("/api/projects/")
        && (path.contains("/file/overleaf")
            || path.ends_with("/file/open")
            || path.ends_with("/file/reveal")))
}

pub(super) fn is_remote_callback_route(method: &Method, path: &str) -> bool {
    if let Some(rest) = path.strip_prefix("/api/metabolomics/projects/") {
        if let Some((proj_id, tail)) = rest.split_once('/') {
            if !proj_id.is_empty() {
                if method == Method::GET {
                    return tail == "jobs"
                        || tail
                            .strip_prefix("jobs/")
                            .is_some_and(|id| !id.is_empty() && !id.contains('/'));
                }
                if method == Method::POST {
                    return tail == "jobs"
                        || tail
                            .strip_prefix("jobs/")
                            .and_then(|s| s.strip_suffix("/cancel"))
                            .is_some_and(|id| !id.is_empty() && !id.contains('/'));
                }
            }
        }
    }
    if method == Method::GET {
        // `orx agent spawn`'s install preflight (read-only).
        return path
            .strip_prefix("/api/harnesses/")
            .and_then(|path| path.strip_suffix("/snapshot"))
            .is_some_and(|id| !id.is_empty() && !id.contains('/'));
    }
    if method != Method::POST {
        return false;
    }
    path == "/api/runs"
        || path
            .strip_prefix("/api/runs/")
            .and_then(|path| path.strip_suffix("/cancel"))
            .is_some_and(|id| !id.is_empty() && !id.contains('/'))
}

// --- error plumbing -------------------------------------------------------

/// JSON error responses: `{"error": "..."}` with an explicit status.
#[derive(Debug)]
pub(super) struct ApiError(pub(super) StatusCode, pub(super) String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

/// JSON error response carrying a stable machine-readable `code` alongside the message.
pub(super) fn coded_error_response(
    status: StatusCode,
    code: &'static str,
    message: impl Into<String>,
) -> Response {
    (
        status,
        Json(json!({ "error": message.into(), "code": code })),
    )
        .into_response()
}

impl From<crate::error::Error> for ApiError {
    fn from(err: crate::error::Error) -> Self {
        Self(StatusCode::INTERNAL_SERVER_ERROR, err.to_string())
    }
}

pub(super) fn bad_request(err: impl std::fmt::Display) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, err.to_string())
}

pub(super) fn not_found(what: &str) -> ApiError {
    ApiError(StatusCode::NOT_FOUND, format!("{what} not found"))
}

pub(super) type ApiResult = std::result::Result<Json<Value>, ApiError>;

/// Refuse an operation that would write the store while a data-dir move is in
/// progress — the move relies on nothing new touching the old dir mid-flight.
pub(super) fn reject_if_moving(state: &AppState) -> std::result::Result<(), ApiError> {
    if state
        .data_dir_move_in_progress
        .load(std::sync::atomic::Ordering::SeqCst)
    {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "A data-directory move is in progress. Try again once it finishes.".into(),
        ));
    }
    Ok(())
}

pub(super) fn reject_if_stopping(state: &AppState) -> std::result::Result<(), ApiError> {
    if state.stopping.load(Ordering::SeqCst) {
        return Err(ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "The persistent OpenResearch host is stopping.".into(),
        ));
    }
    Ok(())
}
