//! Loopback HTTP surface for local service discovery, Windows/Linux/macOS
//! scientific software overrides, authorized root scanning, and project claiming.

use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::Json;
use serde::Deserialize;
use serde_json::json;

use super::harnesses::{require_loopback_get_origin, require_loopback_origin};
use super::{bad_request, blocking_api, ApiResult, AppState};
use crate::local;
use crate::store::Store;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SetSoftwareReq {
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SetDatabaseReq {
    #[serde(default)]
    pub path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct AddRootReq {
    pub path: String,
    #[serde(default)]
    pub label: Option<String>,
}

pub(super) async fn manifest(headers: HeaderMap) -> ApiResult {
    require_loopback_get_origin(&headers)?;
    blocking_api(move || {
        let store = Store::open()?;
        let data = local::discovery::build_manifest(&store).map_err(bad_request)?;
        Ok(Json(json!(data)))
    })
    .await
}

pub(super) async fn rescan(State(state): State<AppState>, headers: HeaderMap) -> ApiResult {
    require_loopback_origin(&headers)?;
    let data = blocking_api(move || {
        let store = Store::open()?;
        let manifest = local::discovery::build_manifest(&store).map_err(bad_request)?;
        Ok(Json(json!(manifest)))
    })
    .await?;
    state
        .chat
        .emit_event("local.service.scanned", json!({ "ok": true }));
    Ok(data)
}

pub(super) async fn set_software(
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(req): Json<SetSoftwareReq>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let result = blocking_api(move || {
        let software = local::discovery::set_software_override(&id, req.path.as_deref())
            .map_err(bad_request)?;
        Ok(Json(json!({ "software": software })))
    })
    .await?;
    state
        .chat
        .emit_event("local.service.scanned", json!({ "ok": true }));
    Ok(result)
}

pub(super) async fn set_database_dir(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<SetDatabaseReq>,
) -> ApiResult {
    require_loopback_origin(&headers)?;
    let result = blocking_api(move || {
        let database =
            local::discovery::set_database_dir(req.path.as_deref()).map_err(bad_request)?;
        Ok(Json(json!({ "database": database })))
    })
    .await?;
    state
        .chat
        .emit_event("local.service.scanned", json!({ "ok": true }));
    Ok(result)
}

pub(super) async fn list_roots(headers: HeaderMap) -> ApiResult {
    require_loopback_get_origin(&headers)?;
    blocking_api(move || {
        let cfg = local::discovery::load_config().map_err(bad_request)?;
        let owner = local::platform_gateway::active_user_id();
        let roots: Vec<_> = local::discovery::visible_roots(&cfg, owner.as_deref())
            .into_iter()
            .cloned()
            .collect();
        let datasets = local::discovery::scan_authorized_roots(&cfg, owner.as_deref());
        Ok(Json(json!({
            "roots": roots,
            "datasets": datasets,
        })))
    })
    .await
}

pub(super) async fn add_root(headers: HeaderMap, Json(req): Json<AddRootReq>) -> ApiResult {
    require_loopback_origin(&headers)?;
    blocking_api(move || {
        let owner = local::platform_gateway::active_user_id();
        let roots =
            local::discovery::add_authorized_root(&req.path, req.label.as_deref(), owner.clone())
                .map_err(bad_request)?;
        let cfg = local::discovery::load_config().map_err(bad_request)?;
        let datasets = local::discovery::scan_authorized_roots(&cfg, owner.as_deref());
        Ok(Json(json!({
            "roots": roots,
            "datasets": datasets,
        })))
    })
    .await
}

pub(super) async fn remove_root(headers: HeaderMap, Path(id): Path<String>) -> ApiResult {
    require_loopback_origin(&headers)?;
    blocking_api(move || {
        let owner = local::platform_gateway::active_user_id();
        let roots =
            local::discovery::remove_authorized_root(&id, owner.as_deref()).map_err(bad_request)?;
        let cfg = local::discovery::load_config().map_err(bad_request)?;
        let datasets = local::discovery::scan_authorized_roots(&cfg, owner.as_deref());
        Ok(Json(json!({
            "roots": roots,
            "datasets": datasets,
        })))
    })
    .await
}

pub(super) async fn claim_unowned_projects(headers: HeaderMap) -> ApiResult {
    require_loopback_origin(&headers)?;
    blocking_api(move || {
        let Some(uid) = local::platform_gateway::active_user_id() else {
            return Err(bad_request("请先登录云端账号后再认领历史本地项目"));
        };
        let store = Store::open()?;
        let claimed = store.claim_unowned_local_projects(&uid)?;
        Ok(Json(json!({ "claimed": claimed })))
    })
    .await
}
