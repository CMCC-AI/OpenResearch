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

pub(super) fn sync_same_email_owner_after_connect(
    previous: Option<&local::platform_gateway::ActiveAccountContext>,
    status: &local::platform_gateway::PlatformGatewayStatus,
) {
    let (Some(user), Some(account_url)) = (status.user.as_ref(), status.account_url.as_deref())
    else {
        return;
    };
    if !crate::store::data_dir().join("orx.db").exists() {
        return;
    }
    let result = (|| -> crate::error::Result<()> {
        let store = Store::open()?;
        store.backfill_local_project_owner_context(&user.id, &user.email, account_url)?;
        let from_owner = previous
            .filter(|prev| {
                prev.user_id != user.id
                    && !prev.email.trim().is_empty()
                    && prev.email.eq_ignore_ascii_case(&user.email)
                    && !prev.account_url.eq_ignore_ascii_case(account_url)
            })
            .map(|prev| prev.user_id.as_str());
        let migrated =
            store.migrate_local_projects_owner(&crate::store::ProjectOwnerMigrationPlan {
                target_user_id: &user.id,
                target_email: Some(&user.email),
                target_account_url: Some(account_url),
                project_id: None,
                from_owner_user_id: from_owner,
                include_unowned: false,
                include_same_email: true,
                include_other_owners: false,
            })?;
        let mut old_owners = migrated.old_owner_ids;
        if let Some(prev_uid) = from_owner {
            if !old_owners.iter().any(|id| id == prev_uid) {
                old_owners.push(prev_uid.to_string());
            }
        }
        if !old_owners.is_empty() {
            local::discovery::migrate_authorized_roots_owner(&old_owners, false, false, &user.id)?;
        }
        Ok(())
    })();
    if let Err(err) = result {
        eprintln!("orx up: same-email local project migration failed: {err:#}");
    }
}

pub(super) async fn claim_unowned_projects(headers: HeaderMap) -> ApiResult {
    require_loopback_origin(&headers)?;
    blocking_api(move || {
        let Some(account) = local::platform_gateway::active_account() else {
            return Err(bad_request("请先登录云端账号后再认领历史本地项目"));
        };
        let store = Store::open()?;
        let migrated =
            store.migrate_local_projects_owner(&crate::store::ProjectOwnerMigrationPlan {
                target_user_id: &account.user_id,
                target_email: Some(&account.email),
                target_account_url: Some(&account.account_url),
                project_id: None,
                from_owner_user_id: None,
                include_unowned: true,
                include_same_email: true,
                include_other_owners: false,
            })?;
        let migrated_roots = local::discovery::migrate_authorized_roots_owner(
            &migrated.old_owner_ids,
            true,
            false,
            &account.user_id,
        )
        .unwrap_or(0);
        Ok(Json(json!({
            "claimed": migrated.migrated_projects,
            "migratedJobs": migrated.migrated_jobs,
            "migratedRoots": migrated_roots,
        })))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sync_same_email_owner_migrates_legacy_staging_but_keeps_colleague_isolated() {
        let dir = std::env::temp_dir().join(format!("orx-ls-sync-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let prev_data_dir = std::env::var_os("ORX_DATA_DIR");
        std::env::set_var("ORX_DATA_DIR", &dir);

        let store = Store::open_at(dir.clone()).unwrap();
        for (id, name) in [("legacy-staging", "Legacy"), ("colleague", "Colleague")] {
            store
                .create_local_project(&local::model::LocalProject {
                    id: id.into(),
                    name: name.into(),
                    slug: id.into(),
                    github_owner: String::new(),
                    github_repo: String::new(),
                    github_sync_enabled: false,
                    baseline_branch: "main".into(),
                    repo_path: format!("/tmp/{id}"),
                    run_command: None,
                    paper_id: None,
                    created_at: 1,
                    updated_at: 1,
                })
                .unwrap();
        }
        store
            .set_local_project_owner("legacy-staging", Some("staging-uid"))
            .unwrap();
        store
            .set_local_project_owner_context(
                "colleague",
                Some("colleague-uid"),
                Some("colleague@research.local"),
                Some("http://127.0.0.1:4901"),
            )
            .unwrap();
        drop(store);

        let previous = local::platform_gateway::ActiveAccountContext {
            user_id: "staging-uid".into(),
            email: "owner@research.local".into(),
            account_url: "http://127.0.0.1:4900".into(),
        };
        let status = local::platform_gateway::PlatformGatewayStatus {
            connected: true,
            account_url: Some("http://127.0.0.1:4901".into()),
            configured_account_url: "http://127.0.0.1:4901".into(),
            installer_account_url: None,
            account_url_mismatch: false,
            user: Some(local::platform_gateway::GatewayUser {
                id: "prod-uid".into(),
                email: "OWNER@research.local".into(),
                name: "Owner".into(),
                is_admin: true,
            }),
            deep_literature_url: None,
            gateway_enabled: false,
            model_count: 0,
            synced_at_ms: Some(1),
            offline: false,
            last_error: None,
            node_id: None,
            expires_at: None,
            has_refresh_token: false,
        };

        sync_same_email_owner_after_connect(Some(&previous), &status);

        let store = Store::open_at(dir.clone()).unwrap();
        assert_eq!(
            store.get_local_project_owner("legacy-staging").unwrap(),
            Some("prod-uid".into())
        );
        assert_eq!(
            store.get_local_project_owner("colleague").unwrap(),
            Some("colleague-uid".into())
        );
        drop(store);

        match prev_data_dir {
            Some(v) => std::env::set_var("ORX_DATA_DIR", v),
            None => std::env::remove_var("ORX_DATA_DIR"),
        }
        let _ = std::fs::remove_dir_all(&dir);
    }
}
