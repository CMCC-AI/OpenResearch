use super::*;

/// Serialize a project for the UI, injecting the absolute artifacts directory
/// so the dashboard can recognize artifact paths in chat links. `filesDir` is
/// retained as a compatibility alias for older clients. Every project the UI
/// receives must go through this — the SSE `project.updated` diff (fired on
/// every visit, since `open_project` bumps `updated_at`) and `create_project`
/// upsert into the same `projects` state as `list_projects`.
pub(super) fn project_json(p: &local::model::LocalProject) -> Value {
    project_json_with_artifacts_dir(p, local::files::files_dir_display(p))
}

pub(super) fn project_json_with_artifacts_dir(
    p: &local::model::LocalProject,
    artifacts_dir: String,
) -> Value {
    // LocalProject is all String/Option/i64, so this can't realistically fail;
    // fail loud rather than emit a malformed `null` project if it ever does.
    let mut v = serde_json::to_value(p).expect("LocalProject serializes");
    if let Value::Object(map) = &mut v {
        let dir = Value::String(artifacts_dir);
        map.insert("artifactsDir".into(), dir.clone());
        map.insert("filesDir".into(), dir);
        map.insert("path".into(), Value::String(p.repo_path.clone()));
        map.insert("isQuickChat".into(), Value::Bool(p.is_quick_chat()));
        map.insert("githubEnabled".into(), Value::Bool(p.github_enabled()));
        map.insert(
            "githubUrl".into(),
            p.github_url().map(Value::String).unwrap_or(Value::Null),
        );
        map.insert(
            "hasMetabolomicsWorkspace".into(),
            Value::Bool(local::metabolomics::project_has_metabolomics_workspace(p)),
        );
        map.insert(
            "hasAi4NetWorkspace".into(),
            Value::Bool(local::ai4net::project_has_ai4net_workspace(p)),
        );
    }
    v
}

pub(super) fn project_owner_matches(owner: Option<&str>, active: Option<&str>) -> bool {
    if hosted_mode_enabled() {
        return true;
    }
    owner == active
}

pub(super) fn ensure_project_access(store: &Store, id: &str) -> std::result::Result<(), ApiError> {
    if hosted_mode_enabled() || id == local::projects::QUICK_CHAT_PROJECT_ID {
        return Ok(());
    }
    let owner = store.get_local_project_owner(id)?;
    let active = local::platform_gateway::active_user_id();
    if owner.as_deref() != active.as_deref() {
        let msg = match (owner.as_deref(), active.as_deref()) {
            (None, Some(_)) => "当前账号无权访问未认领的历史本地研究项目（请在账号设置页一键认领）",
            (Some(_), Some(_)) => "当前账号无权访问其他账号或其他环境的本地研究项目",
            (Some(_), None) => "当前未连接云端账号，无法访问已归属的本地研究项目",
            (None, None) => "当前账号无权访问其他账号的本地研究项目",
        };
        return Err(ApiError(StatusCode::FORBIDDEN, msg.into()));
    }
    Ok(())
}

pub(super) async fn list_projects() -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let active = local::platform_gateway::active_user_id();
        let owners = if hosted_mode_enabled() {
            HashMap::new()
        } else {
            store.list_local_project_owners()?
        };
        let projects = store.list_local_projects()?;
        let projects: Vec<Value> = projects
            .iter()
            .filter(|project| !project.is_quick_chat())
            .filter(|project| {
                let owner = owners.get(&project.id).and_then(|o| o.as_deref());
                project_owner_matches(owner, active.as_deref())
            })
            .map(project_json)
            .collect();
        Ok(Json(json!({ "projects": projects })))
    })
    .await
}

pub(super) async fn list_project_activity(State(state): State<AppState>) -> ApiResult {
    let busy: HashSet<String> = state.chat.busy_sessions().await.into_iter().collect();
    tokio::task::spawn_blocking(move || -> Result<Json<Value>> {
        let store = Store::open()?;
        let active_user = local::platform_gateway::active_user_id();
        let owners = if hosted_mode_enabled() {
            HashMap::new()
        } else {
            store.list_local_project_owners()?
        };
        let mut active_agents = HashMap::<String, usize>::new();
        for (session_id, project_id) in store.list_chat_session_project_ids()? {
            // Side chats stay out of project agent counts.
            if busy.contains(&session_id)
                && store
                    .get_chat_session(&session_id)?
                    .is_some_and(|session| session.side_parent_session_id.is_none())
            {
                *active_agents.entry(project_id).or_default() += 1;
            }
        }
        let activity = store
            .list_project_activity_summaries()?
            .into_iter()
            .filter(|summary| summary.project_id != local::projects::QUICK_CHAT_PROJECT_ID)
            .filter(|summary| {
                let owner = owners.get(&summary.project_id).and_then(|o| o.as_deref());
                project_owner_matches(owner, active_user.as_deref())
            })
            .map(|summary| {
                let active_agents = active_agents.get(&summary.project_id).copied().unwrap_or(0);
                json!({
                    "projectId": summary.project_id,
                    "activeAgents": active_agents,
                    "totalAgents": summary.total_agents,
                    "runningExperiments": summary.running_experiments,
                    "totalExperiments": summary.total_experiments,
                    "lastMessageAt": summary.last_message_at,
                    "lastActivityAt": summary.last_activity_at,
                })
            })
            .collect::<Vec<_>>();
        Ok(Json(json!({ "activity": activity })))
    })
    .await
    .map_err(|error| ApiError::from(anyhow!("project activity task failed: {error}")))?
    .map_err(ApiError::from)
}

#[derive(Deserialize)]
pub(super) struct ProjectPathStatusQ {
    pub(super) path: Option<String>,
}

pub(super) async fn install_git() -> ApiResult {
    // Spawned, so a page reload mid-install cannot orphan the extractor.
    tokio::spawn(local::portable_git::install())
        .await
        .map_err(|error| ApiError::from(anyhow!("Git install task failed: {error}")))?
        // `:#` keeps the cause (DNS, TLS, proxy) behind the outer context.
        .map_err(|error| {
            eprintln!("orx up: Git install failed: {error:#}");
            ApiError(StatusCode::INTERNAL_SERVER_ERROR, format!("{error:#}"))
        })?;
    Ok(Json(json!({})))
}

pub(super) async fn project_path_status(Query(q): Query<ProjectPathStatusQ>) -> ApiResult {
    tokio::task::spawn_blocking(move || -> Result<Json<Value>> {
        let git_version = local::git::version();
        let Some(path) = q.path.filter(|path| !path.trim().is_empty()) else {
            return Ok(Json(json!({
                "gitVersion": git_version,
                "gitInstallable": cfg!(windows) && git_version.is_none(),
                "resolvedPath": null,
                "exists": null,
                "directory": null,
                "empty": null,
                "initialized": null,
                "gitState": null,
            })));
        };
        let resolved = local::projects::expand_path(&path)?;
        let exists = resolved.exists();
        let directory = resolved.is_dir();
        let empty = if directory {
            Some(std::fs::read_dir(&resolved)?.next().is_none())
        } else {
            None
        };
        let git_state =
            (git_version.is_some() && directory).then(|| local::git::repository_state(&resolved));
        let initialized = git_state.is_some_and(local::git::RepositoryState::is_initialized);
        let github_publication = initialized
            .then(|| local::git::github_publication(&resolved))
            .flatten();
        Ok(Json(json!({
            "gitVersion": git_version,
            "resolvedPath": resolved.to_string_lossy(),
            "exists": exists,
            "directory": directory,
            "empty": empty,
            "initialized": initialized,
            "gitState": git_state.map(local::git::RepositoryState::as_str),
            "githubOwner": github_publication.as_ref().map(|(owner, _)| owner),
            "githubRepo": github_publication.as_ref().map(|(_, repo)| repo),
        })))
    })
    .await
    .map_err(|error| ApiError::from(anyhow!("project path task failed: {error}")))?
    .map_err(bad_request)
}

pub(super) async fn pick_project_folder() -> ApiResult {
    let path = tokio::task::spawn_blocking(crate::folder_picker::pick_folder)
        .await
        .map_err(|error| ApiError::from(anyhow!("folder picker task failed: {error}")))?
        .map_err(bad_request)?;
    Ok(Json(json!({
        "path": path.map(|path| path.to_string_lossy().into_owned()),
    })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateProjectReq {
    name: String,
    path: String,
    run_command: Option<String>,
    paper_id: Option<String>,
    clone_url: Option<String>,
    #[serde(default)]
    create_folder: bool,
    #[serde(default)]
    require_new_folder: bool,
    #[serde(default)]
    initialize_git: bool,
    #[serde(default)]
    metabolomics_workspace: bool,
    #[serde(default)]
    ai4net_workspace: bool,
    github_sync_enabled: Option<bool>,
    /// UI locale, for the starter prompts warmed up in the background.
    locale: Option<String>,
    starter_agent: Option<local::starter::Agent>,
}

pub(super) async fn create_project(
    State(state): State<AppState>,
    Json(req): Json<CreateProjectReq>,
) -> ApiResult {
    reject_if_moving(&state)?;
    let create_admission = state
        .project_lifecycle
        .admit("__project_create__")
        .ok_or_else(|| bad_request("project creation is unavailable"))?;
    reject_if_moving(&state)?;
    let name = req.name.trim().to_string();
    if name.is_empty() {
        return Err(bad_request("name is required"));
    }
    let locale = req.locale.unwrap_or_else(|| "en".to_string());
    let path = req.path;
    let create_folder = req.create_folder;
    let require_new_folder = req.require_new_folder;
    let initialize_git = req.initialize_git;
    let clone_url = req.clone_url.filter(|url| !url.trim().is_empty());
    let paper_id = req
        .paper_id
        .map(|paper_id| paper_id.trim().to_string())
        .filter(|paper_id| !paper_id.is_empty());
    // A paper with no linked repository starts blank, seeded with its PDF — the
    // only content such a project has, so a failed download fails the request.
    let paper_pdf = match (paper_id.as_deref(), clone_url.as_deref()) {
        (Some(id), None) => Some(
            crate::client::fetch_paper_pdf(id)
                .await
                .map_err(bad_request)?,
        ),
        _ => None,
    };
    let github_sync_enabled = req
        .github_sync_enabled
        .unwrap_or_else(crate::config::github_for_new_projects);
    let repo_size_kb = match clone_url.as_deref() {
        Some(url) => local::github::public_repo_size_kb(url).await,
        None => None,
    };
    let shallow_clone = local::github::should_shallow_clone(repo_size_kb);
    let run_command = req.run_command;
    let metabolomics_workspace = req.metabolomics_workspace;
    let ai4net_workspace = req.ai4net_workspace;
    let creation_guard = state.project_creation_lock.lock().await;
    let result = tokio::task::spawn_blocking(move || -> Result<local::model::LocalProject> {
        let store = Store::open()?;
        let project = local::projects::create_project(
            &store,
            &name,
            &path,
            local::projects::CreateProjectOptions {
                create_folder,
                require_new_folder,
                initialize_git,
                clone_url,
                shallow_clone,
                run_command,
                paper_id,
                paper_pdf,
            },
        )?;
        if !hosted_mode_enabled() {
            if let Some(account) = local::platform_gateway::active_account() {
                store.set_local_project_owner_context(
                    &project.id,
                    Some(&account.user_id),
                    Some(&account.email),
                    Some(&account.account_url),
                )?;
            } else {
                store.set_local_project_owner_context(&project.id, None, None, None)?;
            }
        }
        if metabolomics_workspace {
            local::metabolomics::ensure_workbench_state(&project)?;
        }
        if ai4net_workspace {
            local::ai4net::ensure_workbench_state(&project)?;
        }
        Ok(project)
    })
    .await
    .map_err(|e| anyhow!("project task failed: {e}"))?;
    let project = result.map_err(bad_request)?;
    // Starter prompts take a model call; start it now so the empty chat that
    // opens next usually finds them cached.
    local::starter::warm(project.clone(), locale, req.starter_agent);
    drop(creation_guard);
    let _project_admission = state
        .project_lifecycle
        .admit(&project.id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    drop(create_admission);
    let (project, github_publication_error) = if github_sync_enabled {
        match push_project_for_sync(project.clone(), &state).await {
            Ok((project, _)) => (project, None),
            Err(error) => {
                let project = Store::open()?
                    .get_local_project(&project.id)?
                    .unwrap_or(project);
                (project, Some(error.to_string()))
            }
        }
    } else {
        (project, None)
    };
    Ok(Json(json!({
        "project": project_json(&project),
        "githubPublicationError": github_publication_error,
    })))
}

pub(super) async fn get_project(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    if id == local::projects::QUICK_CHAT_PROJECT_ID {
        let _creation_guard = state.project_creation_lock.lock().await;
        return blocking_api(move || {
            let store = Store::open()?;
            let project = local::projects::ensure_quick_chat_project(&store)?;
            Ok(Json(json!({ "project": project_json(&project) })))
        })
        .await;
    }
    blocking_api(move || {
        let store = Store::open()?;
        ensure_project_access(&store, &id)?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        Ok(Json(json!({ "project": project_json(&project) })))
    })
    .await
}

fn project_git_json(
    project: &local::model::LocalProject,
    github_status: local::github::Status,
) -> Value {
    let path = std::path::Path::new(&project.repo_path);
    let initialized = local::git::is_repository(path);
    let branch = initialized
        .then(|| local::git::require_current_branch(path).ok())
        .flatten();
    let clean = initialized
        .then(|| local::git::is_clean(path).ok())
        .flatten();
    let remotes = if initialized {
        local::git::remotes(path)
            .unwrap_or_default()
            .into_iter()
            .map(|(name, url)| json!({ "name": name, "url": url }))
            .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    let (name, email, name_source, email_source) = if initialized {
        local::git::identity(path)
    } else {
        (None, None, None, None)
    };
    let sync_status = project.github_enabled().then(|| {
        local::git::publication_sync_status(
            path,
            &project.baseline_branch,
            &project.github_owner,
            &project.github_repo,
        )
    });
    json!({
        "path": project.repo_path,
        "gitVersion": local::git::version(),
        "initialized": initialized,
        "baselineBranch": project.baseline_branch,
        "currentBranch": branch,
        "clean": clean,
        "remotes": remotes,
        "identity": {
            "name": name,
            "email": email,
            "nameSource": name_source,
            "emailSource": email_source,
        },
        "github": {
            "ghInstalled": github_status.installed,
            "authenticated": github_status.authenticated,
            "enabled": project.github_enabled(),
            "owner": project.github_owner,
            "repo": project.github_repo,
            "url": project.github_url(),
            "syncStatus": sync_status,
        },
    })
}

pub(super) async fn project_git_status(Path(id): Path<String>) -> ApiResult {
    let github_status = local::github::status().await;
    tokio::task::spawn_blocking(move || {
        let project = Store::open()?
            .get_local_project(&id)?
            .ok_or_else(|| anyhow!("project not found"))?;
        Ok(Json(project_git_json(&project, github_status)))
    })
    .await
    .map_err(|error| ApiError::from(anyhow!("git task failed: {error}")))?
}

pub(super) async fn initialize_project_git(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    reject_if_moving(&state)?;
    let _admission = state
        .project_lifecycle
        .admit(&id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    reject_if_moving(&state)?;
    let _lock = project_publication_lock(&state, &id).await;
    let _creation_guard = state.project_creation_lock.lock().await;
    let github_status = local::github::status().await;
    tokio::task::spawn_blocking(move || {
        let store = Store::open()?;
        let mut project = store
            .get_local_project(&id)?
            .ok_or_else(|| anyhow!("project not found"))?;
        let path = std::path::Path::new(&project.repo_path);
        local::git::initialize_repository(path)?;
        local::git::validate_project_repository(path)?;
        project.baseline_branch = local::git::require_current_branch(path)?;
        store.update_local_project(&project)?;
        Ok(Json(project_git_json(&project, github_status)))
    })
    .await
    .map_err(|error| ApiError::from(anyhow!("git task failed: {error}")))?
}

fn push_project(project: &local::model::LocalProject) -> Result<()> {
    if !project.github_enabled() {
        return Err(anyhow!(
            "Enable GitHub syncing for this project before pushing."
        ));
    }
    let path = std::path::Path::new(&project.repo_path);
    local::git::add_github_remote(path, &project.github_owner, &project.github_repo)?;
    local::git::push_all(
        path,
        &project.baseline_branch,
        &project.github_owner,
        &project.github_repo,
    )
}

fn github_push_was_rejected(error: &str) -> bool {
    let error = error.to_ascii_lowercase();
    error.contains("403")
        || error.contains("permission denied")
        || error.contains("write access")
        || error.contains("archived")
        || error.contains("read-only")
        || error.contains("repository not found")
        || error.contains("authentication failed")
        || error.contains("could not read username")
}

async fn create_independent_project_repository(
    mut project: local::model::LocalProject,
    chat: &ChatHost,
) -> Result<local::model::LocalProject> {
    let inspected = project.clone();
    let legacy = local::blocking::run(move || -> Result<Vec<String>> {
        let store = Store::open()?;
        let mut legacy = Vec::new();
        for session in store.list_chat_sessions_by_project(&inspected.id)? {
            let worktree =
                local::git::existing_session_worktree_path(&store, &inspected, &session.id)?;
            if worktree != local::git::session_worktree_path(&inspected.id, &session.id) {
                legacy.push(session.id);
            }
        }
        Ok(legacy)
    })
    .await??;
    // The worker owns the affected slots until git has actually finished.
    let migrating = project.clone();
    let affected = legacy.clone();
    chat.while_idle(&legacy, move || {
        local::git::migrate_legacy_project_worktrees(&migrating, &affected)
    })
    .await?;
    let source_repository = project
        .has_github_repository()
        .then(|| (project.github_owner.clone(), project.github_repo.clone()));
    let path = project.repo_path.clone();
    let reroot_shallow = local::blocking::run(move || {
        local::git::prepare_shallow_repository_for_publication(std::path::Path::new(&path))
    })
    .await??;
    let (owner, repo) = local::github::create_project_repo(&project.slug).await?;
    if reroot_shallow {
        let path = project.repo_path.clone();
        let baseline = project.baseline_branch.clone();
        local::blocking::run(move || {
            local::git::reroot_shallow_repository(
                std::path::Path::new(&path),
                &baseline,
                source_repository.as_ref(),
            )
        })
        .await??;
    }
    project.github_owner = owner;
    project.github_repo = repo;
    project.github_sync_enabled = false;
    let saved = project.clone();
    local::blocking::run(move || Store::open()?.update_local_project(&saved)).await??;
    Ok(project)
}

async fn push_project_for_sync(
    project: local::model::LocalProject,
    state: &AppState,
) -> Result<(local::model::LocalProject, local::github::Status)> {
    // Register before detaching so disconnect cannot let deletion, a data-dir
    // move or an automatic restart overtake an actual publication worker.
    let admission = state
        .project_lifecycle
        .admit(&project.id)
        .ok_or_else(|| anyhow!("project deletion is in progress"))?;
    if DRAINING.load(Ordering::SeqCst) {
        return Err(anyhow!(
            "OpenResearch is restarting; try again once it is ready."
        ));
    }
    reject_if_stopping(state).map_err(|error| anyhow!(error.1))?;
    reject_if_moving(state).map_err(|error| anyhow!(error.1))?;
    let state = state.clone();
    tokio::spawn(async move {
        let _admission = admission;
        let _publication = project_publication_lock(&state, &project.id).await;
        reject_if_stopping(&state).map_err(|error| anyhow!(error.1))?;
        reject_if_moving(&state).map_err(|error| anyhow!(error.1))?;
        let project = local::blocking::run(move || {
            Store::open()?
                .get_local_project(&project.id)?
                .ok_or_else(|| anyhow!("project not found"))
        })
        .await??;
        push_project_for_sync_inner(project, &state.chat).await
    })
    .await
    .map_err(|error| anyhow!("project publication task failed: {error}"))?
}

async fn push_project_for_sync_inner(
    mut project: local::model::LocalProject,
    chat: &ChatHost,
) -> Result<(local::model::LocalProject, local::github::Status)> {
    let github_status = local::github::status().await;
    if !github_status.installed {
        return Err(anyhow!(
            "GitHub CLI (`gh`) is required — install it from https://cli.github.com."
        ));
    }
    if !github_status.authenticated {
        return Err(anyhow!("Authenticate GitHub first with `gh auth login`."));
    }

    let mut using_existing_repository = project.has_github_repository();
    if using_existing_repository {
        let can_push = local::github::repo_meta(&project.github_owner, &project.github_repo)
            .await?
            .is_some_and(|meta| meta.can_push && !meta.archived);
        if !can_push {
            project = create_independent_project_repository(project, chat).await?;
            using_existing_repository = false;
        }
    } else {
        project = create_independent_project_repository(project, chat).await?;
        using_existing_repository = false;
    }

    let push_once = |project: &local::model::LocalProject| {
        let mut project = project.clone();
        project.github_sync_enabled = true;
        tokio::task::spawn_blocking(move || push_project(&project))
    };
    let first_push = push_once(&project)
        .await
        .map_err(|error| anyhow!("Git push task failed: {error}"))?;
    if let Err(error) = first_push {
        if !using_existing_repository || !github_push_was_rejected(&error.to_string()) {
            return Err(error);
        }
        project = create_independent_project_repository(project, chat).await?;
        push_once(&project)
            .await
            .map_err(|error| anyhow!("Git push task failed: {error}"))??;
    }

    project.github_sync_enabled = true;
    let saved = project.clone();
    local::blocking::run(move || Store::open()?.update_local_project(&saved)).await??;
    Ok((project, github_status))
}

pub(super) async fn enable_project_github(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    reject_if_moving(&state)?;
    let _admission = state
        .project_lifecycle
        .admit(&id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    reject_if_moving(&state)?;
    let store = Store::open()?;
    ensure_project_access(&store, &id)?;
    let project = store
        .get_local_project(&id)?
        .ok_or_else(|| not_found("project"))?;
    let (project, github_status) = push_project_for_sync(project, &state)
        .await
        .map_err(bad_request)?;
    let git_status = project_git_json(&project, github_status);
    Ok(Json(
        json!({ "project": project_json(&project), "git": git_status }),
    ))
}

pub(super) async fn disable_project_github(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    reject_if_moving(&state)?;
    let _admission = state
        .project_lifecycle
        .admit(&id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    reject_if_moving(&state)?;
    let _lock = project_publication_lock(&state, &id).await;
    let store = Store::open()?;
    let mut project = store
        .get_local_project(&id)?
        .ok_or_else(|| not_found("project"))?;
    project.github_sync_enabled = false;
    store.update_local_project(&project)?;
    let github_status = local::github::status().await;
    Ok(Json(json!({
        "project": project_json(&project),
        "git": project_git_json(&project, github_status),
    })))
}

pub(super) async fn push_project_github(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    reject_if_moving(&state)?;
    let _admission = state
        .project_lifecycle
        .admit(&id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    reject_if_moving(&state)?;
    let _lock = project_publication_lock(&state, &id).await;
    let project = Store::open()?
        .get_local_project(&id)?
        .ok_or_else(|| not_found("project"))?;
    let project_for_push = project.clone();
    let github_status = local::github::status().await;
    let git_status = tokio::task::spawn_blocking(move || -> Result<Value> {
        push_project(&project_for_push)?;
        Ok(project_git_json(&project_for_push, github_status))
    })
    .await
    .map_err(|error| ApiError::from(anyhow!("git task failed: {error}")))?
    .map_err(bad_request)?;
    Ok(Json(
        json!({ "project": project_json(&project), "git": git_status }),
    ))
}

pub(super) async fn github_account() -> ApiResult {
    Ok(Json(
        json!({ "login": local::github::viewer_login().await.ok() }),
    ))
}

#[derive(Deserialize)]
pub(super) struct ProjectRepoPreviewQuery {
    name: String,
}

pub(super) async fn github_project_repo_preview(
    Query(q): Query<ProjectRepoPreviewQuery>,
) -> ApiResult {
    let candidate = local::projects::project_slug_preview(&Store::open()?, q.name.trim())?;
    let repo = local::github::available_project_repo_name(&candidate)
        .await
        .map_err(bad_request)?;
    Ok(Json(json!({ "repo": repo })))
}

#[derive(Deserialize)]
pub(super) struct RepoAccessQuery {
    owner: String,
    repo: String,
}

pub(super) async fn github_repo_access(Query(q): Query<RepoAccessQuery>) -> ApiResult {
    let owner = q.owner.trim();
    let repo = q.repo.trim();
    if owner.is_empty() || repo.is_empty() {
        return Err(bad_request("owner and repo are required"));
    }
    let meta = local::github::repo_meta(owner, repo)
        .await
        .map_err(bad_request)?;
    Ok(Json(json!({
        "canPush": meta.is_some_and(|meta| meta.can_push && !meta.archived),
    })))
}

/// Mark a project visited: bumps updated_at, which drives the recency sort
/// and the SSE project.updated diff.
pub(super) async fn open_project(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        ensure_project_access(&store, &id)?;
        store.touch_local_project(&id)?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        Ok(Json(json!({ "project": project_json(&project) })))
    })
    .await
}

/// Present-vs-absent for PATCH fields: absent = leave, null = clear.
fn double_option<'de, D>(d: D) -> std::result::Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(d).map(Some)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateProjectReq {
    name: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    run_command: Option<Option<String>>,
}

pub(super) async fn update_project(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<UpdateProjectReq>,
) -> ApiResult {
    blocking_api(move || {
        reject_if_moving(&state)?;
        let _admission = state
            .project_lifecycle
            .admit(&id)
            .ok_or_else(|| bad_request("project deletion is in progress"))?;
        reject_if_moving(&state)?;
        if req.name.is_none() && req.run_command.is_none() {
            return Err(bad_request(
                "nothing to update: pass name and/or runCommand",
            ));
        }
        let store = Store::open()?;
        let mut project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        if let Some(name) = req.name {
            if name.trim().is_empty() {
                return Err(bad_request("name cannot be empty"));
            }
            project.name = name.trim().to_string();
        }
        if let Some(cmd) = req.run_command {
            project.run_command = cmd.filter(|c| !c.trim().is_empty());
        }
        store.update_local_project(&project)?;
        // Re-read: update bumps updated_at, which is also what fires the SSE
        // project.updated diff.
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        Ok(Json(json!({ "project": project_json(&project) })))
    })
    .await
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeleteProjectQuery {
    #[serde(default)]
    delete_folder: bool,
}

/// Delete a project and everything hanging off it. Refuses while runs are in
/// flight (deleting their rows would strand the supervisor mid-job) — but
/// requests their cancellation, so a retry shortly after goes through. The
/// registered repository folder is kept unless explicitly moved to recovery.
pub(super) async fn delete_project(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(options): Query<DeleteProjectQuery>,
) -> ApiResult {
    reject_if_moving(&state)?;
    if id == local::projects::QUICK_CHAT_PROJECT_ID {
        return Err(bad_request("cannot delete built-in quick chat workspace"));
    }
    let _deleting_project = state
        .project_lifecycle
        .begin_delete(&id)
        .ok_or_else(|| bad_request("project has an operation or deletion in progress"))?;
    reject_if_moving(&state)?;
    let store = Store::open()?;
    ensure_project_access(&store, &id)?;
    let project = store
        .get_local_project(&id)?
        .ok_or_else(|| not_found("project"))?;
    let in_flight: Vec<_> = store
        .list_runs_by_project(&id)?
        .into_iter()
        .filter(|r| !is_terminal(&r.status))
        .collect();
    if !in_flight.is_empty() {
        let mut failures = Vec::new();
        for run in &in_flight {
            if let Err(err) = crate::commands::exp::request_local_run_cancel(
                &store,
                &run.id,
                "Cancel requested because the project is being deleted.",
            ) {
                failures.push(format!("{}: {err}", run.id));
            }
        }
        if !failures.is_empty() {
            let requested = in_flight.len() - failures.len();
            return Err(bad_request(format!(
                "{requested} run(s) cancellation requested; cancellation failed for {}",
                failures.join(", ")
            )));
        }
        return Err(bad_request(format!(
            "{} run(s) still in flight — cancellation requested; retry once they stop",
            in_flight.len()
        )));
    }
    // Abort any in-flight chat turns before their rows disappear, and clean up
    // each session's serve child + worktree (the rows cascade with the project).
    let sessions = store.list_chat_sessions_by_project(&id)?;
    let mut _session_deletions = Vec::with_capacity(sessions.len());
    for session in &sessions {
        _session_deletions.push(
            state
                .chat
                .begin_session_delete(&session.id)
                .ok_or_else(|| bad_request("a chat session deletion is already in progress"))?,
        );
    }
    for session in &sessions {
        state.chat.clear_queue(&session.id)?;
        let _ = state.chat.interrupt(&session.id).await;
        state.chat.opencode.kill_session(&session.id).await;
    }
    let mut protected = Vec::new();
    if options.delete_folder {
        protected.extend([crate::store::data_dir(), crate::config::config_dir()]);
        protected.extend(dirs::home_dir());
        protected.push(std::env::current_dir().map_err(crate::error::Error::from)?);
        protected.push(std::env::current_exe().map_err(crate::error::Error::from)?);
        protected.retain(|path| path.exists());
    }
    let recovery_path =
        local::projects::delete_project(&store, &project, options.delete_folder, &protected)
            .map_err(|err| bad_request(err.to_string()))?;
    for session in &sessions {
        local::chat::cleanup_session_transcript_artifacts(&session.id);
        // Keep worktree paths valid after relocating the repository.
        let mut cleanup_project = project.clone();
        if let Some(recovery) = &recovery_path {
            cleanup_project.repo_path = recovery.to_string_lossy().into_owned();
        }
        local::chat::cleanup_session_worktree(&cleanup_project, &session.id);
    }
    Ok(Json(json!({ "ok": true, "recoveryPath": recovery_path })))
}

pub(super) async fn list_experiments(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let experiments = store.list_experiments_by_project(&id)?;
        Ok(Json(json!({ "experiments": experiments })))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ArchiveExperimentRequest {
    direction: String,
    archived: bool,
}

pub(super) async fn set_experiment_archive(
    Path(id): Path<String>,
    Json(request): Json<ArchiveExperimentRequest>,
) -> ApiResult {
    blocking_api(move || {
        let direction = match request.direction.as_str() {
            "ancestors" => local::experiments::ArchiveDirection::Ancestors,
            "descendants" => local::experiments::ArchiveDirection::Descendants,
            "only" => local::experiments::ArchiveDirection::Only,
            "region" => local::experiments::ArchiveDirection::Region,
            "taskRegion" => local::experiments::ArchiveDirection::TaskRegion,
            _ => {
                return Err(bad_request(
                    "direction must be ancestors, descendants, only, region, or taskRegion",
                ))
            }
        };
        let mut store = Store::open()?;
        if store.get_local_experiment(&id)?.is_none() {
            return Err(not_found("experiment"));
        }
        let ids = local::experiments::set_archived(&mut store, &id, direction, request.archived)?;
        Ok(Json(json!({ "ids": ids })))
    })
    .await
}
