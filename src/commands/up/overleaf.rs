use super::*;

// --- overleaf ------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct OverleafFileQ {
    path: String,
    session_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct OverleafFileReq {
    path: String,
    session_id: Option<String>,
    /// Only on link: the project URL the user pasted.
    #[serde(default)]
    project: Option<String>,
    /// Only on sync: how the user settled files both sides changed, keyed by
    /// the checkout-relative path the panel showed them.
    #[serde(default)]
    resolve: std::collections::BTreeMap<String, String>,
    /// Only on live: open the channel again after Overleaf refused it.
    #[serde(default)]
    retry: bool,
}

pub(super) fn overleaf_link_json(link: Option<&crate::store::OverleafLink>) -> Value {
    let Some(link) = link else {
        return Value::Null;
    };
    let project = link.project();
    json!({
        "projectId": project.id,
        "host": project.live_host(),
        "url": project.web_url(),
    })
}

pub(super) fn overleaf_state_json(link: Option<&crate::store::OverleafLink>) -> Value {
    json!({
        "hasToken": local::overleaf::token().is_some(),
        "hasSession": local::overleaf_live::session().is_some(),
        "link": overleaf_link_json(link),
    })
}

pub(super) async fn overleaf_settings() -> ApiResult {
    blocking_api(move || {
        Ok(Json(json!({
            "hasToken": local::overleaf::token().is_some(),
            "hasSession": local::overleaf_live::session().is_some(),
        })))
    })
    .await
}

#[derive(Deserialize)]
pub(super) struct SetOverleafTokenReq {
    token: String,
}

/// Stored as given: the bridge is the only thing that can say whether a token
/// works, and it needs a project to say it about. `link_overleaf` is where a
/// bad token surfaces.
pub(super) async fn set_overleaf_token(Json(req): Json<SetOverleafTokenReq>) -> ApiResult {
    blocking_api(move || {
        let token = req.token.trim().to_string();
        if token.is_empty() {
            return Err(bad_request("token is required"));
        }
        // A newline would add a second field to the credential line the helper
        // feeds git.
        if token
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || !c.is_ascii())
        {
            return Err(bad_request(
                "That does not look like an Overleaf token — it has spaces, line breaks, or characters a token does not contain. Copy it again from Overleaf's Account Settings.",
            ));
        }
        local::overleaf::set_token(&token)?;
        Ok(Json(json!({ "hasToken": true })))
    })
    .await
}

pub(super) async fn delete_overleaf_token() -> ApiResult {
    blocking_api(move || {
        local::overleaf::clear_token()?;
        Ok(Json(json!({ "hasToken": false })))
    })
    .await
}

#[derive(Deserialize)]
pub(super) struct SetOverleafSessionReq {
    session: String,
    /// The Overleaf site the cookie is for: the paper's linked host when the
    /// panel asks, www.overleaf.com from Settings.
    #[serde(default)]
    host: Option<String>,
}

/// The browser session cookie the live channel signs in with. Like the token,
/// only a connection can say whether it works; `start_overleaf_live` is where
/// a stale one surfaces.
pub(super) async fn set_overleaf_session(Json(req): Json<SetOverleafSessionReq>) -> ApiResult {
    blocking_api(move || {
        let host = req.host.as_deref().unwrap_or(local::overleaf::CLOUD_HOST);
        local::overleaf_live::set_session(host, &req.session).map_err(bad_request)?;
        Ok(Json(json!({ "hasSession": true })))
    })
    .await
}

pub(super) async fn delete_overleaf_session() -> ApiResult {
    blocking_api(move || {
        local::overleaf_live::clear_session()?;
        Ok(Json(json!({ "hasSession": false })))
    })
    .await
}

#[derive(Deserialize)]
pub(super) struct ImportOverleafSessionReq {
    /// The site to find a cookie for; the paper's linked host, or the cloud.
    #[serde(default)]
    host: Option<String>,
}

/// Read the session cookie from a signed-in browser on this machine, so the
/// user need not paste it. Reading a Chromium store asks the Keychain for its
/// key, which is the one prompt the user sees; a store with no Overleaf cookie
/// is a 400 that tells them to sign in there or paste instead.
pub(super) async fn import_overleaf_session(
    Json(req): Json<ImportOverleafSessionReq>,
) -> ApiResult {
    blocking_api(move || {
        let host = req
            .host
            .as_deref()
            .unwrap_or(local::overleaf::CLOUD_HOST)
            .to_string();
        if !local::browser_cookies::SUPPORTED {
            return Err(bad_request(
                "Importing from a browser works on macOS only. Paste the cookie instead.",
            ));
        }
        let imported = local::browser_cookies::import_session(&host)
            .map_err(bad_request)?
            .ok_or_else(|| {
                bad_request(
                    "No Overleaf session was found in a browser on this machine. Sign in to Overleaf in your browser, or paste the cookie.",
                )
            })?;
        local::overleaf_live::set_session(&host, &imported.cookie).map_err(bad_request)?;
        Ok(Json(json!({ "hasSession": true, "source": imported.source })))
    })
    .await
}

pub(super) fn overleaf_live_json(key: &str, status: Option<local::overleaf_live::Status>) -> Value {
    json!({
        "key": key,
        "status": status.map(|status| status.json()),
    })
}

/// The live session a paper tab would use. Building it is also the
/// permission check: a paper that is not linked, or a path that is not a
/// paper, gets the same 400 the sync would.
pub(super) struct LiveTarget {
    project: local::overleaf::Project,
    /// The paper's folder, canonical, as `resolve_project_tex` hands it out.
    dir: std::path::PathBuf,
    scope: local::overleaf_live::Scope,
}

impl LiveTarget {
    fn key(&self) -> String {
        local::overleaf_live::key_for(&self.project, &self.dir, &self.scope)
    }
}

/// The paper's folder — the Overleaf project's root, on disk.
pub(super) fn paper_dir(full: &std::path::Path) -> std::result::Result<&std::path::Path, ApiError> {
    full.parent()
        .ok_or_else(|| ApiError::from(anyhow!("{} has no parent directory", full.display())))
}

pub(super) fn overleaf_live_target(
    id: &str,
    path: &str,
    session_id: Option<&str>,
) -> std::result::Result<LiveTarget, ApiError> {
    let (rel, _, full) = resolve_project_tex(id, path, session_id)?;
    let link = Store::open()?
        .overleaf_link(id, &rel)?
        .ok_or_else(|| bad_request("This paper is not linked to an Overleaf project yet."))?;
    let dir = paper_dir(&full)?.to_path_buf();
    Ok(LiveTarget {
        project: link.project(),
        dir,
        scope: local::overleaf_live::Scope {
            project_id: id.to_string(),
            session_id: session_id.map(str::to_string),
            folder: local::overleaf::folder_of(&rel),
        },
    })
}

/// Open the live channel for this paper, or keep it open: the tab calls this
/// again while it stays on the file, and a session nobody asks after closes.
pub(super) async fn start_overleaf_live(
    Path(id): Path<String>,
    Json(req): Json<OverleafFileReq>,
) -> ApiResult {
    blocking_api(move || {
        let target = overleaf_live_target(&id, &req.path, req.session_id.as_deref())?;
        let (host, cookie) = local::overleaf_live::session()
            .ok_or_else(|| bad_request("Add an Overleaf session cookie in Settings first."))?;
        // The cookie signs in to one site; it goes nowhere else.
        if host != target.project.live_host() {
            return Err(bad_request(format!(
                "The saved session cookie is for {host}, but this paper is linked to a project on {}. Add one for that site.",
                target.project.live_host()
            )));
        }
        let config = local::overleaf_live::Config {
            project: target.project,
            dir: target.dir,
            cookie,
            scope: target.scope,
        };
        let (key, status) = local::overleaf_live::start(config, req.retry);
        Ok(Json(overleaf_live_json(&key, Some(status))))
    })
    .await
}

pub(super) async fn stop_overleaf_live(
    Path(id): Path<String>,
    Query(q): Query<OverleafFileQ>,
) -> ApiResult {
    blocking_api(move || {
        let key = overleaf_live_target(&id, &q.path, q.session_id.as_deref())?.key();
        local::overleaf_live::stop(&key);
        Ok(Json(overleaf_live_json(&key, None)))
    })
    .await
}

pub(super) async fn overleaf_link(
    Path(id): Path<String>,
    Query(q): Query<OverleafFileQ>,
) -> ApiResult {
    blocking_api(move || {
        let (rel, ..) = resolve_project_tex(&id, &q.path, q.session_id.as_deref())?;
        let store = Store::open()?;
        let link = store.overleaf_link(&id, &rel)?;
        Ok(Json(overleaf_state_json(link.as_ref())))
    })
    .await
}

/// Link this `.tex` to an Overleaf project, proving the account can reach it
/// before the link is stored — so a plan without Git integration is reported
/// here, once, rather than on every later push.
pub(super) async fn link_overleaf(
    Path(id): Path<String>,
    Json(req): Json<OverleafFileReq>,
) -> ApiResult {
    blocking_api(move || {
        let (rel, _, full) = resolve_project_tex(&id, &req.path, req.session_id.as_deref())?;
        let token = local::overleaf::token()
            .ok_or_else(|| bad_request("Add an Overleaf Git authentication token first."))?;
        let raw = req.project.unwrap_or_default();
        let project = local::overleaf::parse_project(&raw).map_err(bad_request)?;
        local::overleaf::probe(&project, &token).map_err(|e| bad_request(e.to_string()))?;
        let store = Store::open()?;
        let link = crate::store::OverleafLink {
            overleaf_project_id: project.id,
            host: project.host,
            head: String::new(),
            baseline: Default::default(),
            root: String::new(),
        };
        store.set_overleaf_link(&id, &rel, &link)?;
        // Relinked: nothing may keep writing the folder on the old project's
        // behalf, and what was agreed with it says nothing about the new one.
        local::overleaf_live::stop_dir(paper_dir(&full)?);
        Ok(Json(overleaf_state_json(Some(&link))))
    })
    .await
}

/// Validates the path but does not resolve it: unlinking a paper that has since
/// been deleted or renamed must still work, or the link would outlive any way
/// to remove it.
pub(super) async fn unlink_overleaf(
    Path(id): Path<String>,
    Query(q): Query<OverleafFileQ>,
) -> ApiResult {
    blocking_api(move || {
        let (rel, _) = validated_project_file_path(&q.path)?;
        // An unlinked folder must stop following; the target only resolves
        // while the paper still exists, which is the only time it could be.
        if let Ok(target) = overleaf_live_target(&id, &rel, q.session_id.as_deref()) {
            local::overleaf_live::stop_dir(&target.dir);
        }
        let store = Store::open()?;
        store.clear_overleaf_link(&id, &rel)?;
        Ok(Json(overleaf_state_json(None)))
    })
    .await
}

/// Bring the paper and the linked Overleaf project into step, both ways. Like a
/// failed compile, a refusal is the answer the user came for, so it comes back
/// as a 400 carrying Overleaf's own words.
pub(super) async fn sync_overleaf(
    Path(id): Path<String>,
    Json(req): Json<OverleafFileReq>,
) -> ApiResult {
    blocking_api(move || {
        let (rel, root, full) = resolve_project_tex(&id, &req.path, req.session_id.as_deref())?;
        let (token, link) = linked(&id, &rel)?;
        let root = root.to_string_lossy().to_string();
        // An agreement reached against another checkout says nothing about this
        // one: starting from none makes every difference a conflict, which is
        // the safe direction when we cannot tell who moved.
        let baseline = if link.root == root {
            link.baseline.clone()
        } else {
            Default::default()
        };
        let project = link.project();
        let folder = local::overleaf::folder_of(&rel);
        let mut resolutions = std::collections::BTreeMap::new();
        for (path, how) in &req.resolve {
            let how = match how.as_str() {
                "take-overleaf" => local::overleaf::Resolution::TakeOverleaf,
                "keep-local" => local::overleaf::Resolution::KeepLocal,
                other => return Err(bad_request(format!("unknown resolution {other:?}"))),
            };
            if let Some(path) = local::overleaf::from_checkout(folder.as_deref(), path) {
                resolutions.insert(path, how);
            }
        }
        // The live channel writes the same files; it waits while the sync
        // does, then starts again from what the sync agreed on.
        // Held so the channel is let go even if the sync unwinds; a folder
        // left paused would look live while syncing nothing.
        let paused = local::overleaf_live::pause(paper_dir(&full)?);
        let outcome = local::overleaf::collect(&full).and_then(|payload| {
            local::overleaf::sync(&payload, &project, &token, &baseline, &resolutions)
        });
        if let Ok(outcome) = &outcome {
            paused.synced(&outcome.baseline);
        }
        drop(paused);
        let outcome = outcome.map_err(|e| bad_request(e.to_string()))?;
        let store = Store::open()?;
        store.set_overleaf_link(
            &id,
            &rel,
            &crate::store::OverleafLink {
                head: outcome.head.clone(),
                baseline: outcome.baseline.clone(),
                root,
                ..link
            },
        )?;
        Ok(Json(json!({
            "ok": true,
            "pulled": local::overleaf::to_checkout(folder.as_deref(), &outcome.pulled),
            "pushed": local::overleaf::to_checkout(folder.as_deref(), &outcome.pushed),
            "conflicts": local::overleaf::to_checkout(folder.as_deref(), &outcome.conflicts),
            "note": outcome.note,
        })))
    })
    .await
}

/// Whether Overleaf has moved since the last sync — one `ls-remote`, no clone,
/// so a linked paper can be watched while its tab is open without a transfer
/// every time.
pub(super) async fn overleaf_status(
    Path(id): Path<String>,
    Query(q): Query<OverleafFileQ>,
) -> ApiResult {
    blocking_api(move || {
        let (rel, ..) = resolve_project_tex(&id, &q.path, q.session_id.as_deref())?;
        let (token, link) = linked(&id, &rel)?;
        let head = local::overleaf::remote_head(&link.project(), &token)
            .map_err(|e| bad_request(e.to_string()))?;
        Ok(Json(json!({ "remoteChanged": head != link.head })))
    })
    .await
}

/// The token and link a sync needs, or the 400 that says which is missing.
pub(super) fn linked(
    id: &str,
    path: &str,
) -> std::result::Result<(String, crate::store::OverleafLink), ApiError> {
    let token = local::overleaf::token()
        .ok_or_else(|| bad_request("Add an Overleaf Git authentication token first."))?;
    let link = Store::open()?
        .overleaf_link(id, path)?
        .ok_or_else(|| bad_request("This paper is not linked to an Overleaf project yet."))?;
    Ok((token, link))
}

/// The no-plan path: a page that posts the paper straight into a new Overleaf
/// project. Served rather than built in the browser because the files it
/// carries are read from the checkout, and returned as HTML because Overleaf
/// takes them as a form POST.
pub(super) async fn overleaf_upload(
    Path(id): Path<String>,
    Query(q): Query<OverleafFileQ>,
) -> Response {
    let built = tokio::task::spawn_blocking(move || {
        let (_, _, full) = resolve_project_tex(&id, &q.path, q.session_id.as_deref())
            .map_err(|e| anyhow!("{}", e.1))?;
        let payload = local::overleaf::collect(&full)?;
        local::overleaf::upload_form_html(&payload)
    })
    .await;
    match built {
        Ok(Ok(html)) => Html(html).into_response(),
        Ok(Err(e)) => (
            StatusCode::BAD_REQUEST,
            Html(format!(
                "<!doctype html><meta charset=\"utf-8\"><p>{}</p>",
                local::overleaf::escape(&e.to_string())
            )),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Html(format!("<!doctype html><meta charset=\"utf-8\"><p>{e}</p>")),
        )
            .into_response(),
    }
}
