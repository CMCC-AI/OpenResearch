use super::*;

/// Cap on file bytes served to the viewer (mirrors openresearch.sh).
const FILE_READ_LIMIT: u64 = 512_000;

/// Resolve which on-disk checkout answers a file/code request for a project.
///
/// The chat session's worktree is where the agent actually works, so it can
/// hold files the hub clone's checkout never sees. When `session_id` is given
/// it must be this project's session (the authorization boundary, which also
/// pins the worktree dir to a store-issued id); a missing worktree (pruned, or
/// never created) degrades to the clone rather than erroring, but any other
/// worktree failure is reported, not papered over. Returns the canonicalized
/// root and whether it is the `"worktree"` or the `"clone"`.
pub(super) fn resolve_checkout_root(
    store: &Store,
    project: &local::model::LocalProject,
    session_id: Option<&str>,
) -> std::result::Result<(std::path::PathBuf, &'static str), ApiError> {
    let session_id = session_id.map(str::trim).filter(|s| !s.is_empty());
    let worktree = match session_id {
        Some(s) => {
            let session = store
                .get_chat_session(s)?
                .filter(|sess| sess.project_id == project.id)
                .ok_or_else(|| not_found("chat session"))?;
            let dir = local::git::existing_session_worktree_path(store, project, &session.id)
                .map_err(|e| ApiError::from(anyhow!("session worktree unavailable: {e}")))?;
            match crate::paths::canonicalize(&dir) {
                Ok(p) => Some(p),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
                Err(e) => return Err(ApiError::from(anyhow!("session worktree unavailable: {e}"))),
            }
        }
        None => None,
    };
    match worktree {
        Some(r) => Ok((r, "worktree")),
        None => Ok((
            crate::paths::canonicalize(&project.repo_path)
                .map_err(|e| ApiError::from(anyhow!("repo clone unavailable: {e}")))?,
            "clone",
        )),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CodeTreeQuery {
    /// Branch to list the committed tree of; absent lists a live checkout.
    r#ref: Option<String>,
    /// Chat session whose worktree to list (the live view the Worktree tab's
    /// Files pane wants). Absent falls back to the hub clone's checkout.
    /// Mutually exclusive with `ref` — a committed tree has no live worktree.
    session_id: Option<String>,
}

/// Cap on entries returned by the code-tree listing.
const CODE_TREE_LIMIT: usize = 20_000;

/// Flat file listing for the UI code browser. With `ref`: the committed tree
/// of that branch (local ref first, then origin's), independent of any
/// checkout. Without: the hub clone's checkout via `git ls-files`, so
/// gitignored trees are excluded and untracked-but-new files are included.
/// Paths are repo-relative; the client builds the nested tree.
pub(super) async fn project_code_tree(
    Path(id): Path<String>,
    Query(q): Query<CodeTreeQuery>,
) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let ref_name = q.r#ref.as_deref().map(str::trim).filter(|s| !s.is_empty());
        let session_id = q
            .session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if ref_name.is_some() && session_id.is_some() {
            return Err(bad_request("ref and sessionId are mutually exclusive"));
        }
        // Branch refs live in the shared object DB — any checkout resolves them;
        // for a live listing the session's worktree is the live view when given
        // (its untracked files the clone never sees), else the hub clone.
        let (root, root_kind) = resolve_checkout_root(&store, &project, session_id)?;
        let path = ref_name
            .is_none()
            .then(|| root.to_string_lossy().into_owned());
        let (root_kind, branch, mut entries) = match ref_name {
            Some(name) => {
                let sha = local::git::resolve_branch_commit(&root, name)?
                    .ok_or_else(|| not_found("branch"))?;
                let entries = local::git::list_tree_files(&root, &sha)?;
                ("branch", Some(name.to_string()), entries)
            }
            None => {
                let branch = local::git::current_branch(&root);
                let entries = local::git::list_worktree_files(&root)?;
                (root_kind, branch, entries)
            }
        };
        entries.sort();
        // During a merge conflict `ls-files --cached` emits an unmerged path
        // once per stage — collapse to one entry (they'd be duplicate keys).
        entries.dedup();
        let truncated = entries.len() > CODE_TREE_LIMIT;
        entries.truncate(CODE_TREE_LIMIT);
        Ok(Json(json!({
            "root": root_kind,
            "path": path,
            "branch": branch,
            "entries": entries,
            "truncated": truncated,
        })))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProjectFileQuery {
    path: String,
    /// Chat session whose worktree holds the file. Absent (or the worktree
    /// already pruned) falls back to the hub clone. Ignored when `ref` is given.
    session_id: Option<String>,
    /// Branch to read the committed file from, instead of a live checkout.
    r#ref: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ProjectFileResponse {
    path: String,
    content: String,
    truncated: bool,
    binary: bool,
    not_found: bool,
    root: &'static str,
    presentation: local::files::FilePresentation,
    version: Option<String>,
}

impl ProjectFileResponse {
    fn missing(
        path: String,
        root: &'static str,
        presentation: local::files::FilePresentation,
    ) -> Self {
        Self {
            path,
            content: String::new(),
            truncated: false,
            binary: false,
            not_found: true,
            root,
            presentation,
            version: None,
        }
    }

    fn non_text(
        path: String,
        root: &'static str,
        presentation: local::files::FilePresentation,
    ) -> Self {
        Self {
            path,
            content: String::new(),
            truncated: false,
            binary: true,
            not_found: false,
            root,
            presentation,
            version: None,
        }
    }

    fn text(
        path: String,
        root: &'static str,
        content: String,
        truncated: bool,
        binary: bool,
        presentation: local::files::FilePresentation,
        version: Option<String>,
    ) -> Self {
        Self {
            path,
            content,
            truncated,
            binary,
            not_found: false,
            root,
            presentation,
            version,
        }
    }
}

pub(super) fn file_version(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) fn file_version_on_disk(
    path: &std::path::Path,
) -> std::result::Result<String, ApiError> {
    let mut file = std::fs::File::open(path)
        .map_err(|error| ApiError::from(anyhow!("save failed: {error}")))?;
    let mut hasher = Sha256::new();
    std::io::copy(&mut file, &mut hasher)
        .map_err(|error| ApiError::from(anyhow!("save failed: {error}")))?;
    Ok(format!("{:x}", hasher.finalize()))
}

pub(super) fn validated_project_file_path(
    path: &str,
) -> std::result::Result<(String, std::path::PathBuf), ApiError> {
    let rel = path.trim().trim_start_matches("./").to_string();
    if rel.is_empty() || rel.len() > 1024 {
        return Err(bad_request("invalid path"));
    }
    let rel_path = std::path::PathBuf::from(&rel);
    let traversal = rel_path.is_absolute()
        || rel_path
            .components()
            .any(|c| !matches!(c, std::path::Component::Normal(_)));
    if traversal {
        return Err(bad_request("path must be repo-relative"));
    }
    Ok((rel, rel_path))
}

pub(super) fn decode_project_file_text(bytes: Vec<u8>, truncated: bool) -> (String, bool) {
    if bytes.contains(&0) {
        return (String::new(), true);
    }
    match String::from_utf8(bytes) {
        Ok(content) => (content, false),
        Err(error) if truncated && error.utf8_error().error_len().is_none() => {
            let valid_up_to = error.utf8_error().valid_up_to();
            let mut bytes = error.into_bytes();
            bytes.truncate(valid_up_to);
            (String::from_utf8(bytes).unwrap_or_default(), false)
        }
        Err(_) => (String::new(), true),
    }
}

/// One file for the UI file viewer. With `ref`: the committed content on that
/// branch (a streamed, capped `git cat-file` read), independent of any
/// checkout. Without: the project's checkout — the chat session's worktree
/// when `sessionId` is given, else the hub clone. Path is repo-relative;
/// traversal outside the checkout is rejected. The response's `root` says
/// which source actually answered, so the UI can flag fallback.
pub(super) async fn project_file(
    Path(id): Path<String>,
    Query(q): Query<ProjectFileQuery>,
) -> std::result::Result<Json<ProjectFileResponse>, ApiError> {
    tokio::task::spawn_blocking(move || {
        use std::io::Read as _;
        let (rel, rel_path) = validated_project_file_path(&q.path)?;

        let store = Store::open()?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let presentation = local::files::presentation_for_path(&rel);
        let ref_name = q.r#ref.as_deref().map(str::trim).filter(|s| !s.is_empty());
        if let Some(name) = ref_name {
            let (root, _) = resolve_checkout_root(&store, &project, None)?;
            let sha = local::git::resolve_branch_commit(&root, name)?
                .ok_or_else(|| not_found("branch"))?;
            if !matches!(
                presentation,
                local::files::FilePresentation::Text | local::files::FilePresentation::Unknown
            ) {
                return if local::git::file_size_at(&root, &sha, &rel)?.is_some() {
                    Ok(Json(ProjectFileResponse::non_text(
                        rel,
                        "branch",
                        presentation,
                    )))
                } else {
                    Ok(Json(ProjectFileResponse::missing(
                        rel,
                        "branch",
                        presentation,
                    )))
                };
            }
            // Streamed + capped: a committed multi-GB blob must not become a
            // multi-GB allocation. Missing path is an exit-code check inside
            // the helper (`cat-file -e`) — no error-message parsing.
            return match local::git::file_bytes_at_capped(&root, &sha, &rel, FILE_READ_LIMIT)? {
                Some((bytes, truncated)) => {
                    let (content, binary) = decode_project_file_text(bytes, truncated);
                    let presentation = if binary {
                        local::files::FilePresentation::Download
                    } else {
                        local::files::FilePresentation::Text
                    };
                    Ok(Json(ProjectFileResponse::text(
                        rel,
                        "branch",
                        content,
                        truncated,
                        binary,
                        presentation,
                        None,
                    )))
                }
                None => Ok(Json(ProjectFileResponse::missing(
                    rel,
                    "branch",
                    presentation,
                ))),
            };
        }
        let (root, root_kind) = resolve_checkout_root(&store, &project, q.session_id.as_deref())?;
        // Canonicalize so symlinks can't escape the checkout.
        let full = match crate::paths::canonicalize(root.join(&rel_path)) {
            Ok(p) => p,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Json(ProjectFileResponse::missing(
                    rel,
                    root_kind,
                    presentation,
                )))
            }
            Err(e) => return Err(ApiError::from(anyhow!("read failed: {e}"))),
        };
        if !full.starts_with(&root) {
            return Err(bad_request("path escapes repository"));
        }
        if full.is_dir() {
            return Err(bad_request("path is a directory"));
        }
        if !matches!(
            presentation,
            local::files::FilePresentation::Text | local::files::FilePresentation::Unknown
        ) {
            return Ok(Json(ProjectFileResponse::non_text(
                rel,
                root_kind,
                presentation,
            )));
        }
        let file = match std::fs::File::open(&full) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Json(ProjectFileResponse::missing(
                    rel,
                    root_kind,
                    presentation,
                )))
            }
            Err(e) => return Err(ApiError::from(anyhow!("read failed: {e}"))),
        };
        let mut buf = Vec::new();
        std::io::Read::take(file, FILE_READ_LIMIT + 1)
            .read_to_end(&mut buf)
            .map_err(|e| ApiError::from(anyhow!("read failed: {e}")))?;
        let truncated = buf.len() as u64 > FILE_READ_LIMIT;
        buf.truncate(FILE_READ_LIMIT as usize);
        let (content, binary) = decode_project_file_text(buf, truncated);
        let version = (!truncated && !binary).then(|| file_version(content.as_bytes()));
        let presentation = if binary {
            local::files::FilePresentation::Download
        } else {
            local::files::FilePresentation::Text
        };
        Ok(Json(ProjectFileResponse::text(
            rel,
            root_kind,
            content,
            truncated,
            binary,
            presentation,
            version,
        )))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("file task failed: {e}")))?
}

/// Upper bound on a single save — generous room to grow past the read cap while
/// still bounding one write.
pub(super) const FILE_WRITE_LIMIT: u64 = 8 * 1024 * 1024;

/// True when a repo-relative path steps into the `.git` metadata dir — writing
/// there (`config`, `hooks/*`) is an arbitrary-command vector. Case-insensitive
/// so `.GIT` can't slip past on macOS/Windows.
fn touches_git_dir(rel_path: &std::path::Path) -> bool {
    rel_path.components().any(
        |c| matches!(c, std::path::Component::Normal(name) if name.eq_ignore_ascii_case(".git")),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct WriteProjectFileReq {
    path: String,
    content: String,
    /// Chat session whose worktree owns the file; absent writes the hub clone.
    session_id: Option<String>,
    /// Exact version returned by the read endpoint. Older clients may omit it.
    expected_version: Option<String>,
}

enum WriteProjectFileOutcome {
    Saved(Value),
    Conflict {
        current_version: Option<String>,
        exists: bool,
    },
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum FileAction {
    Rename,
    Duplicate,
    Delete,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ManageFileReq {
    path: String,
    action: FileAction,
    new_name: Option<String>,
    session_id: Option<String>,
}

fn validated_file_name(name: Option<&str>) -> std::result::Result<&str, ApiError> {
    let name = name.map(str::trim).filter(|name| !name.is_empty());
    match name {
        Some(name)
            if name != "." && name != ".." && name.len() <= 255 && !name.contains(['/', '\\']) =>
        {
            Ok(name)
        }
        _ => Err(bad_request("invalid file name")),
    }
}

fn duplicate_file_name(name: &str, number: usize) -> String {
    let suffix = if number == 1 {
        " copy".to_string()
    } else {
        format!(" copy {number}")
    };
    match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => format!("{stem}{suffix}.{extension}"),
        _ => format!("{name}{suffix}"),
    }
}

/// API paths are `/`-separated; a Windows `PathBuf` would send backslashes back.
#[cfg(windows)]
fn api_rel_path(path: &std::path::Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[cfg(not(windows))]
fn api_rel_path(path: &std::path::Path) -> String {
    path.to_string_lossy().into_owned()
}

pub(super) fn manage_local_file(
    root: &std::path::Path,
    rel: &str,
    action: FileAction,
    new_name: Option<&str>,
    protect_git_dir: bool,
) -> std::result::Result<String, ApiError> {
    let (rel, rel_path) = validated_project_file_path(rel)?;
    if protect_git_dir && touches_git_dir(&rel_path) {
        return Err(bad_request("cannot manage files under .git"));
    }
    let root = crate::paths::canonicalize(root)
        .map_err(|e| ApiError::from(anyhow!("file root unavailable: {e}")))?;
    let source = root.join(&rel_path);
    let resolved = crate::paths::canonicalize(&source).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => not_found("file"),
        _ => ApiError::from(anyhow!("file unavailable: {e}")),
    })?;
    if !resolved.starts_with(&root) {
        return Err(bad_request("path escapes file root"));
    }
    if protect_git_dir && resolved.strip_prefix(&root).is_ok_and(touches_git_dir) {
        return Err(bad_request("cannot manage files under .git"));
    }
    if resolved.is_dir() {
        return Err(bad_request("path is a directory"));
    }

    let parent = source.parent().ok_or_else(|| bad_request("invalid path"))?;
    let parent = crate::paths::canonicalize(parent)
        .map_err(|e| ApiError::from(anyhow!("parent directory unavailable: {e}")))?;
    if !parent.starts_with(&root) {
        return Err(bad_request("path escapes file root"));
    }
    if matches!(action, FileAction::Delete) {
        std::fs::remove_file(&source).map_err(|e| ApiError::from(anyhow!("delete failed: {e}")))?;
        return Ok(rel);
    }

    if matches!(action, FileAction::Duplicate)
        && std::fs::symlink_metadata(&source)
            .map_err(|e| ApiError::from(anyhow!("file unavailable: {e}")))?
            .file_type()
            .is_symlink()
    {
        return Err(bad_request("cannot duplicate a symbolic link"));
    }
    let old_name = rel_path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| bad_request("invalid file name"))?;
    let destination_name = match action {
        FileAction::Rename => validated_file_name(new_name)?.to_string(),
        FileAction::Duplicate => {
            let mut number = 1;
            loop {
                let candidate = duplicate_file_name(old_name, number);
                match std::fs::symlink_metadata(parent.join(&candidate)) {
                    Ok(_) => number += 1,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => break candidate,
                    Err(error) => {
                        return Err(ApiError::from(anyhow!(
                            "could not choose a copy name: {error}"
                        )))
                    }
                }
            }
        }
        FileAction::Delete => unreachable!(),
    };
    let destination_rel = rel_path.with_file_name(&destination_name);
    if protect_git_dir && touches_git_dir(&destination_rel) {
        return Err(bad_request("cannot manage files under .git"));
    }
    if destination_rel == rel_path {
        return Ok(rel);
    }
    let destination = parent.join(&destination_name);
    match std::fs::symlink_metadata(&destination) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            return Err(bad_request("a file with that name already exists"));
        }
        Ok(_) => match crate::paths::canonicalize(&destination) {
            Ok(path) if path == resolved => {}
            Ok(_) | Err(_) => return Err(bad_request("a file with that name already exists")),
        },
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(ApiError::from(anyhow!("destination unavailable: {error}"))),
    }
    match action {
        FileAction::Rename => std::fs::rename(&source, &destination)
            .map_err(|e| ApiError::from(anyhow!("rename failed: {e}")))?,
        FileAction::Duplicate => {
            std::fs::copy(&source, &destination)
                .map_err(|e| ApiError::from(anyhow!("copy failed: {e}")))?;
        }
        FileAction::Delete => unreachable!(),
    }
    Ok(api_rel_path(&destination_rel))
}

pub(super) async fn manage_project_file(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<ManageFileReq>,
) -> ApiResult {
    reject_if_moving(&state)?;
    blocking_api(move || {
        let store = Store::open()?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let (root, root_kind) = resolve_checkout_root(&store, &project, req.session_id.as_deref())?;
        if req.session_id.is_some() && root_kind == "clone" {
            return Err(bad_request(
                "this session's worktree is no longer available — reload the files",
            ));
        }
        let path = manage_local_file(&root, &req.path, req.action, req.new_name.as_deref(), true)?;
        Ok(Json(json!({ "ok": true, "path": path })))
    })
    .await
}

/// Overwrite an existing text file in the project's live checkout with edited
/// content. Only the worktree/clone is writable — committed branch trees have no
/// `ref` path here and stay read-only. Traversal and symlink escapes are
/// rejected by canonicalizing the target and confirming it stays under the root.
pub(super) async fn write_project_file(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<WriteProjectFileReq>,
) -> std::result::Result<Response, ApiError> {
    reject_if_moving(&state)?;
    let outcome = tokio::task::spawn_blocking(move || {
        let (rel, rel_path) = validated_project_file_path(&req.path)?;
        if touches_git_dir(&rel_path) {
            return Err(bad_request("cannot edit files under .git"));
        }
        if req.content.len() as u64 > FILE_WRITE_LIMIT {
            return Err(bad_request("file too large to save"));
        }
        if !matches!(
            local::files::presentation_for_path(&rel),
            local::files::FilePresentation::Text | local::files::FilePresentation::Unknown
        ) {
            return Err(bad_request("not an editable text file"));
        }
        let store = Store::open()?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let (root, root_kind) = resolve_checkout_root(&store, &project, req.session_id.as_deref())?;
        // A session write that fell back to the clone means the worktree was
        // pruned mid-edit — refuse rather than silently write another checkout.
        if req.session_id.is_some() && root_kind == "clone" {
            return Err(bad_request(
                "this session's worktree is no longer available — reload the file",
            ));
        }
        // Canonicalize the existing target so a symlinked path can't escape the
        // checkout; a missing file means the editor's copy is stale.
        let full = match crate::paths::canonicalize(root.join(&rel_path)) {
            Ok(p) => p,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if req.expected_version.is_some() {
                    return Ok(WriteProjectFileOutcome::Conflict {
                        current_version: None,
                        exists: false,
                    });
                }
                return Err(not_found("file"));
            }
            Err(e) => return Err(ApiError::from(anyhow!("save failed: {e}"))),
        };
        if !full.starts_with(&root) {
            return Err(bad_request("path escapes repository"));
        }
        if full.is_dir() {
            return Err(bad_request("path is a directory"));
        }
        // ponytail: external writers do not share a lock; add platform file coordination if this race becomes observable.
        if let Some(expected) = req.expected_version.as_deref() {
            let current = file_version_on_disk(&full)?;
            if current != expected {
                return Ok(WriteProjectFileOutcome::Conflict {
                    current_version: Some(current),
                    exists: true,
                });
            }
        }
        std::fs::write(&full, req.content.as_bytes())
            .map_err(|e| ApiError::from(anyhow!("save failed: {e}")))?;
        // The live channel polls on a tick; a save through the dashboard is
        // told at once so a collaborator sees it without the wait.
        local::overleaf_live::nudge(&full);
        Ok(WriteProjectFileOutcome::Saved(json!({
            "ok": true,
            "root": root_kind,
            "bytesWritten": req.content.len(),
            "version": file_version(req.content.as_bytes()),
        })))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("file task failed: {e}")))??;

    Ok(match outcome {
        WriteProjectFileOutcome::Saved(value) => Json(value).into_response(),
        WriteProjectFileOutcome::Conflict {
            current_version,
            exists,
        } => (
            StatusCode::CONFLICT,
            Json(json!({
                "error": "file changed on disk",
                "code": "fileChanged",
                "currentVersion": current_version,
                "exists": exists,
            })),
        )
            .into_response(),
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct OpenProjectFileReq {
    path: String,
    session_id: Option<String>,
}

/// Canonical path of a checkout-relative file, confined to the checkout root.
fn confined_checkout_file(
    id: &str,
    req: &OpenProjectFileReq,
    verb: &str,
) -> Result<std::path::PathBuf, ApiError> {
    let (_, rel_path) = validated_project_file_path(&req.path)?;
    if touches_git_dir(&rel_path) {
        return Err(bad_request(format!("cannot {verb} files under .git")));
    }
    let store = Store::open()?;
    let project = store
        .get_local_project(id)?
        .ok_or_else(|| not_found("project"))?;
    let (root, _) = resolve_checkout_root(&store, &project, req.session_id.as_deref())?;
    let full = match crate::paths::canonicalize(root.join(&rel_path)) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(not_found("file")),
        Err(e) => return Err(ApiError::from(anyhow!("{verb} failed: {e}"))),
    };
    if !full.starts_with(&root) {
        return Err(bad_request("path escapes repository"));
    }
    Ok(full)
}

/// Open a checkout file in the machine's default app for its type (the user's
/// editor for source files). Resolves the same worktree/clone the reader uses
/// and confirms the file is inside it before handing the path to the OS opener.
pub(super) async fn open_project_file(
    Path(id): Path<String>,
    Json(req): Json<OpenProjectFileReq>,
) -> ApiResult {
    blocking_api(move || {
        let full = confined_checkout_file(&id, &req, "open")?;
        if full.is_dir() {
            return Err(bad_request("path is a directory"));
        }
        crate::editors::open_in_default_app(&full)
            .map_err(|e| ApiError::from(anyhow!("could not open file: {e}")))?;
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

/// Reveal a checkout file in the OS file manager; unlike open, directories are allowed.
pub(super) async fn reveal_project_file(
    Path(id): Path<String>,
    Json(req): Json<OpenProjectFileReq>,
) -> ApiResult {
    blocking_api(move || {
        let full = if req.path == "." {
            let store = Store::open()?;
            let project = store
                .get_local_project(&id)?
                .ok_or_else(|| not_found("project"))?;
            resolve_checkout_root(&store, &project, req.session_id.as_deref())?.0
        } else {
            confined_checkout_file(&id, &req, "reveal")?
        };
        crate::editors::reveal_in_file_manager(&full)
            .map_err(|e| ApiError::from(anyhow!("could not reveal file: {e}")))?;
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

/// Whether this machine can compile at all, so the dashboard can render a real
/// document by default and fall back to its approximate preview when it cannot.
pub(super) async fn latex_engine() -> ApiResult {
    blocking_api(move || {
        let engine = local::latex::find_engine();
        Ok(Json(json!({
            "engine": engine,
            "hint": engine.is_none().then(local::latex::install_hint),
            "installCommand": engine.is_none().then(local::latex::install_command).flatten(),
        })))
    })
    .await
}

/// Resolve a checkout `.tex` to (normalized repo-relative path, checkout root,
/// canonical file). Confines the path exactly like `open_project_file`, and
/// refuses a session whose worktree is gone for the same reason
/// `write_project_file` does: both compiling and syncing act on the file the
/// user is actually editing.
pub(super) fn resolve_project_tex(
    id: &str,
    path: &str,
    session_id: Option<&str>,
) -> std::result::Result<(String, std::path::PathBuf, std::path::PathBuf), ApiError> {
    let (rel, rel_path) = validated_project_file_path(path)?;
    if touches_git_dir(&rel_path) {
        return Err(bad_request("cannot read files under .git"));
    }
    if !rel.to_ascii_lowercase().ends_with(".tex") {
        return Err(bad_request("not a .tex file"));
    }
    let store = Store::open()?;
    let project = store
        .get_local_project(id)?
        .ok_or_else(|| not_found("project"))?;
    let (root, root_kind) = resolve_checkout_root(&store, &project, session_id)?;
    if session_id.is_some() && root_kind == "clone" {
        return Err(bad_request(
            "this session's worktree is no longer available — reload the file",
        ));
    }
    let full = match crate::paths::canonicalize(root.join(&rel_path)) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Err(not_found("file")),
        Err(e) => return Err(ApiError::from(anyhow!("could not read the file: {e}"))),
    };
    if !full.starts_with(&root) {
        return Err(bad_request("path escapes repository"));
    }
    if full.is_dir() {
        return Err(bad_request("path is a directory"));
    }
    Ok((rel, root, full))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CompileLatexReq {
    path: String,
    session_id: Option<String>,
}

/// Compile a checkout `.tex` file to a PDF beside it with the machine's own
/// LaTeX engine, so the dashboard's approximate preview has an exact
/// counterpart. Resolves and confines the path exactly like `open_project_file`;
/// a compile failure is a 200 carrying the log, not an error — the log is the
/// answer the user came for.
pub(super) async fn compile_project_latex(
    Path(id): Path<String>,
    Json(req): Json<CompileLatexReq>,
) -> ApiResult {
    blocking_api(move || {
        let (_, root, full) = resolve_project_tex(&id, &req.path, req.session_id.as_deref())?;
        // Asked here rather than inside `compile` so a machine that cannot build
        // *this* document gets a 400 with the install hint instead of a 500.
        if let Some(hint) = local::latex::missing_toolchain(&full) {
            return Err(bad_request(hint));
        }
        let result = local::latex::compile(&full)?;
        let pdf_path = match result.pdf.as_deref() {
            Some(pdf) => {
                Some(api_rel_path(pdf.strip_prefix(&root).map_err(|_| {
                    anyhow!("compiled PDF landed outside the checkout")
                })?))
            }
            None => None,
        };
        Ok(Json(json!({
            "ok": pdf_path.is_some(),
            "pdfPath": pdf_path,
            "engine": result.engine,
            "note": result.note,
            "hadErrors": result.had_errors,
            "log": result.log,
        })))
    })
    .await
}

enum RawProjectFileSource {
    Disk(std::fs::File),
    Git {
        repo: std::path::PathBuf,
        spec: String,
        size: u64,
    },
}

/// Byte-exact checkout file for browser-native media previews. It resolves the
/// same worktree/clone/branch source as `project_file`, but streams instead of
/// decoding or buffering the file in the API process.
pub(super) async fn project_raw_file(
    Path(id): Path<String>,
    Query(q): Query<ProjectFileQuery>,
    method: Method,
    headers: HeaderMap,
) -> std::result::Result<Response, ApiError> {
    let source = tokio::task::spawn_blocking(move || {
        let (rel, rel_path) = validated_project_file_path(&q.path)?;
        let store = Store::open()?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let ref_name = q.r#ref.as_deref().map(str::trim).filter(|s| !s.is_empty());
        if let Some(name) = ref_name {
            let (root, _) = resolve_checkout_root(&store, &project, None)?;
            let sha = local::git::resolve_branch_commit(&root, name)?
                .ok_or_else(|| not_found("branch"))?;
            let size =
                local::git::file_size_at(&root, &sha, &rel)?.ok_or_else(|| not_found("file"))?;
            // `rel` is right here: git never follows a symlink in a tree, it
            // serves the blob at that path.
            return Ok((
                rel.clone(),
                RawProjectFileSource::Git {
                    repo: root,
                    spec: format!("{sha}:{rel}"),
                    size,
                },
            ));
        }

        let (root, _) = resolve_checkout_root(&store, &project, q.session_id.as_deref())?;
        let full = crate::paths::canonicalize(root.join(rel_path)).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                not_found("file")
            } else {
                ApiError::from(anyhow!("read failed: {e}"))
            }
        })?;
        if !full.starts_with(&root) {
            return Err(bad_request("path escapes repository"));
        }
        if full.is_dir() {
            return Err(bad_request("path is a directory"));
        }
        let file =
            std::fs::File::open(&full).map_err(|e| ApiError::from(anyhow!("read failed: {e}")))?;
        // The resolved path, not `rel`: an in-repo symlink named `logo.png` must
        // not make `.env`'s bytes an image.
        Ok((
            full.to_string_lossy().into_owned(),
            RawProjectFileSource::Disk(file),
        ))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("file task failed: {e}")))??;

    let (type_path, source) = source;
    let presentation = local::files::presentation_for_path(&type_path);
    match source {
        RawProjectFileSource::Disk(file) => crate::commands::file_serve::disk_response(
            &type_path,
            file,
            presentation,
            &method,
            &headers,
            "no-cache",
        )
        .await
        .map_err(ApiError::from),
        RawProjectFileSource::Git { repo, spec, size } => {
            crate::commands::file_serve::git_response(
                &type_path,
                repo,
                spec,
                size,
                presentation,
                &method,
                &headers,
            )
            .await
            .map_err(ApiError::from)
        }
    }
}

#[derive(Deserialize)]
pub(super) struct AbsoluteFileQuery {
    path: String,
}

/// Validate an absolute-path request and resolve a leading `~`/`~/` to the home
/// dir (the shell never expands it for us, and agents inline `~/…` paths). The
/// display string stays as typed — it's what the tab shows and what the agent
/// wrote; only the returned `PathBuf` is home-expanded. `~otheruser` is left
/// alone and simply fails the absolute check. The bind is loopback-only and the
/// server runs as the user, so any file the user could read is fair game — this
/// only rejects malformed input, not location.
pub(super) fn validated_absolute_file_path(
    path: &str,
) -> std::result::Result<(String, std::path::PathBuf), ApiError> {
    let trimmed = path.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 {
        return Err(bad_request("invalid path"));
    }
    let resolved = match trimmed.strip_prefix('~') {
        Some(rest) if rest.is_empty() || rest.starts_with('/') => dirs::home_dir()
            .ok_or_else(|| bad_request("no home directory"))?
            .join(rest.trim_start_matches('/')),
        _ => std::path::PathBuf::from(trimmed),
    };
    if !resolved.is_absolute() {
        return Err(bad_request("path must be absolute"));
    }
    Ok((trimmed.to_string(), resolved))
}

/// One file by absolute path, for the UI file viewer — the escape hatch for a
/// file an agent references that lives outside the project's checkout and
/// artifacts (e.g. `/Users/me/.ssh/config`). Same decoded/capped body shape as
/// `project_file`; `root: "abs"`. Loopback-only and no auth, so it reads
/// whatever the user running `orx up` can read — matching how the raw variant
/// and the OS-open endpoint already expose the local disk.
pub(super) async fn absolute_file(
    Query(q): Query<AbsoluteFileQuery>,
) -> std::result::Result<Json<ProjectFileResponse>, ApiError> {
    tokio::task::spawn_blocking(move || {
        use std::io::Read as _;
        let (display, abs) = validated_absolute_file_path(&q.path)?;
        let presentation = local::files::presentation_for_path(&display);
        let full = match crate::paths::canonicalize(&abs) {
            Ok(p) => p,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Json(ProjectFileResponse::missing(
                    display,
                    "abs",
                    presentation,
                )))
            }
            Err(e) => return Err(ApiError::from(anyhow!("read failed: {e}"))),
        };
        if full.is_dir() {
            return Err(bad_request("path is a directory"));
        }
        if !matches!(
            presentation,
            local::files::FilePresentation::Text | local::files::FilePresentation::Unknown
        ) {
            return Ok(Json(ProjectFileResponse::non_text(
                display,
                "abs",
                presentation,
            )));
        }
        let file = match std::fs::File::open(&full) {
            Ok(f) => f,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return Ok(Json(ProjectFileResponse::missing(
                    display,
                    "abs",
                    presentation,
                )))
            }
            Err(e) => return Err(ApiError::from(anyhow!("read failed: {e}"))),
        };
        let mut buf = Vec::new();
        std::io::Read::take(file, FILE_READ_LIMIT + 1)
            .read_to_end(&mut buf)
            .map_err(|e| ApiError::from(anyhow!("read failed: {e}")))?;
        let truncated = buf.len() as u64 > FILE_READ_LIMIT;
        buf.truncate(FILE_READ_LIMIT as usize);
        let (content, binary) = decode_project_file_text(buf, truncated);
        let presentation = if binary {
            local::files::FilePresentation::Download
        } else {
            local::files::FilePresentation::Text
        };
        Ok(Json(ProjectFileResponse::text(
            display,
            "abs",
            content,
            truncated,
            binary,
            presentation,
            None,
        )))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("file task failed: {e}")))?
}

/// Byte-exact absolute-path file for browser-native media previews and
/// downloads — the streamed counterpart to `absolute_file`, mirroring
/// `project_raw_file` for arbitrary on-disk paths.
pub(super) async fn absolute_raw_file(
    Query(q): Query<AbsoluteFileQuery>,
    method: Method,
    headers: HeaderMap,
) -> std::result::Result<Response, ApiError> {
    let (type_path, file) = tokio::task::spawn_blocking(
        move || -> std::result::Result<(String, std::fs::File), ApiError> {
            let (_, abs) = validated_absolute_file_path(&q.path)?;
            let full = crate::paths::canonicalize(&abs).map_err(|e| {
                if e.kind() == std::io::ErrorKind::NotFound {
                    not_found("file")
                } else {
                    ApiError::from(anyhow!("read failed: {e}"))
                }
            })?;
            if full.is_dir() {
                return Err(bad_request("path is a directory"));
            }
            let file = std::fs::File::open(&full)
                .map_err(|e| ApiError::from(anyhow!("read failed: {e}")))?;
            // The resolved path: a symlink must not let the requested name
            // dictate the type of another file's contents.
            Ok((full.to_string_lossy().into_owned(), file))
        },
    )
    .await
    .map_err(|e| ApiError::from(anyhow!("file task failed: {e}")))??;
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

// --- project artifacts ----------------------------------------------------

/// Listing of the project's artifacts dir — the filesystem is the source of
/// truth; this scans it fresh on every call (and creates it if missing).
pub(super) async fn list_artifacts(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let listing = local::files::list(&project)?;
        Ok(Json(json!(listing)))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CaseArtifactsQuery {
    session_id: String,
    path: Option<String>,
    #[serde(default)]
    recursive: bool,
}

pub(super) async fn list_case_artifacts(
    Path(id): Path<String>,
    Query(q): Query<CaseArtifactsQuery>,
) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let project = store.get_local_project(&id)?.ok_or_else(|| not_found("project"))?;
        let session = store.get_chat_session(&q.session_id)?.ok_or_else(|| not_found("session"))?;
        if session.project_id != id || session.parent_session_id.is_some() || session.side_parent_session_id.is_some() {
            return Err(bad_request("请选择当前项目的主对话"));
        }
        let sessions = store.list_chat_sessions_by_project(&id)?;
        let mut selected = HashSet::from([q.session_id.clone()]);
        loop {
            let before = selected.len();
            for child in &sessions {
                if child.parent_session_id.as_ref().is_some_and(|parent| selected.contains(parent)) {
                    selected.insert(child.id.clone());
                }
            }
            if before == selected.len() { break; }
        }
        let mut roots = std::collections::BTreeMap::new();
        for child in &sessions {
            if !selected.contains(&child.id) { continue; }
            if let Some(study) = store.research_for_session(&child.id)? {
                if study.project_id != id { return Err(bad_request("研究成果不属于当前项目")); }
                roots.entry(format!("research/{}", study.id)).or_insert_with(|| session.title.clone().unwrap_or_else(|| "研究成果".into()));
            }
        }
        let paths: Vec<String> = roots.keys().cloned().collect();
        let base = local::files::files_dir(&project);
        let entries = local::files::case_entries(&base, &paths, q.path.as_deref(), q.recursive).map_err(bad_request)?;
        Ok(Json(json!({ "scope": "conversation-results", "sessionId": q.session_id,
            "dir": base.to_string_lossy(), "entries": entries, "truncated": false,
            "roots": roots.into_iter().map(|(path,title)| json!({"path":path,"title":title})).collect::<Vec<_>>() })))
    }).await
}

pub(super) async fn manage_artifact_file(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<ManageFileReq>,
) -> ApiResult {
    reject_if_moving(&state)?;
    blocking_api(move || {
        let store = Store::open()?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let root = local::files::ensure_dir(&project)?;
        let path = manage_local_file(&root, &req.path, req.action, req.new_name.as_deref(), false)?;
        Ok(Json(json!({ "ok": true, "path": path })))
    })
    .await
}

#[derive(Deserialize)]
pub(super) struct ArtifactPathQuery {
    path: String,
}

/// Delete a file or folder in the artifacts dir, by relative path.
pub(super) async fn delete_artifact(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(q): Query<ArtifactPathQuery>,
) -> ApiResult {
    reject_if_moving(&state)?;
    blocking_api(move || {
        let store = Store::open()?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        local::files::delete_entry(&project, &q.path)?;
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

/// Raw artifact bytes, by directory-relative path. `no-cache`: the same path can
/// be rewritten in place on disk.
pub(super) async fn serve_artifact(
    Path(id): Path<String>,
    Query(q): Query<ArtifactPathQuery>,
    method: Method,
    headers: HeaderMap,
) -> std::result::Result<Response, ApiError> {
    let (type_path, file) = tokio::task::spawn_blocking(move || {
        let store = Store::open()?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let path = local::files::file_path(&project, &q.path).map_err(|_| not_found("file"))?;
        let file = std::fs::File::open(&path).map_err(|_| not_found("file"))?;
        let metadata = file
            .metadata()
            .map_err(|e| ApiError::from(anyhow!("stat failed: {e}")))?;
        if !metadata.is_file() {
            return Err(not_found("file"));
        }
        // `file_path` canonicalized: type the response by what it resolved to.
        Ok((path.to_string_lossy().into_owned(), file))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("file task failed: {e}")))??;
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
