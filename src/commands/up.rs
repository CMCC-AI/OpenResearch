//! `orx up` — the local autoresearch dashboard server.
//!
//! One axum process on 127.0.0.1 serving three surfaces:
//!   /            embedded SPA (rust-embed over ui/dist, index.html fallback)
//!   /api/*       JSON over the local SQLite store + run-log files
//!   /api/events  SSE: 500ms store + log-file diff loop (serve.rs idiom)
//!
//! Fully local: no OpenResearch api anywhere on these paths (the /api/papers
//! routes proxy alphaXiv's public, token-free endpoints — needed because the
//! browser can't call api.alphaxiv.org cross-origin). The normal dashboard is
//! loopback-only; the hidden persistent-host mode also requires a session bearer.

use std::collections::{HashMap, HashSet};
#[cfg(test)]
use std::convert::Infallible;
use std::io::IsTerminal as _;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{header, HeaderMap, Method, StatusCode, Uri};
use axum::middleware::{self, Next};
#[cfg(test)]
use axum::response::sse::Sse;
use axum::response::{Html, IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine as _;
use portable_pty::{native_pty_system, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};
use tokio::sync::mpsc;

use crate::commands::remote_host::{DashboardLock, DashboardLockMode, HostDescriptor, RemoteAuth};
use crate::commands::up_remote::RemoteSessionStatus;
use crate::error::{anyhow, Result};
use crate::local;
use crate::local::autonomy::Autonomy;
use crate::local::chat::ChatHost;
use crate::local::is_terminal;
use crate::local::opencode::AgentHost;
use crate::store::{
    log_path, now_ms, SshHostTest, Store, StoredAgentSelection, StoredChatSession, StoredRun,
};
use crate::updates;
use crate::workspace_state::{GlobalWorkspaceState, WorkspaceState};
use crate::{browser, UpArgs};

mod chat;
pub(crate) mod compute_settings;
mod data_dir;
mod event_stream;
mod files;
mod harness_setup;
mod harnesses;
mod materials;
mod mcp;
mod message_delta;
mod overleaf;
mod papers;
mod projects;
mod runs;
mod settings;
mod skills;
#[cfg(test)]
mod submission_tests;
mod terminal;
mod updates_telemetry;
#[cfg(test)]
use chat::{chat_submission, new_chat_settings, read_chat_sessions, SendChatReq, SessionsQuery};
#[cfg(test)]
use event_stream::forward_chat_events;
use event_stream::{events, log_size, read_log_from, UPDATE_SAMPLE_INTERVAL};
#[cfg(test)]
use files::{
    decode_project_file_text, file_version, file_version_on_disk, manage_local_file,
    validated_absolute_file_path, FileAction,
};
use files::{
    resolve_checkout_root, resolve_project_tex, validated_project_file_path, FILE_WRITE_LIMIT,
};
#[cfg(test)]
use harnesses::{claude_entry_pending, overlay_claude_auth, payload_has_ready_claude};
use harnesses::{
    harnesses_payload, list_harnesses, payload_is_provisional, publish_harness, ClaudeCatalogQueue,
    HarnessQuery,
};
#[cfg(test)]
use papers::{deep_literature_origin, validate_literature_query, DeepLiteraturePage};
mod research;
use projects::project_json;
#[cfg(test)]
use projects::{project_json_with_artifacts_dir, project_path_status, ProjectPathStatusQ};
#[cfg(test)]
use runs::{absolute_config_dir, decode_local_response, require_caller_config_dir, CreateRunReq};
pub(crate) use runs::{
    cancel_run_via_up, chat_request_via_up, harness_install_via_up, submit_run_via_up,
    HarnessInstall,
};
#[cfg(test)]
use settings::{
    profile_settings_update, set_project_ui_state, set_ui_state, SetProfileReq, SetUiStateReq,
};
#[cfg(test)]
use terminal::{
    apply_resize, settings_command, ssh_connect_failure, start_pty, PtyEvent, PtySession,
    SshTerminalInput,
};
use terminal::{
    close_socket, continue_in_shell, reject_cross_origin, relay_pty, same_origin,
    session_checkout_root, start_pty_with_env, DEFAULT_PTY_SIZE,
};
pub(crate) use terminal::{ssh_connect_to_target, ssh_run_to_target, SshConnectReq};
mod workflow;
use compute_settings::*;

pub async fn run(args: UpArgs) -> Result<()> {
    updates::note_startup_image();
    let port = args.port;
    let persistent_host = args.remote_host;
    let remote_auth = if persistent_host {
        let callback = format!("{}{}", uuid::Uuid::new_v4(), uuid::Uuid::new_v4());
        local::chat::set_up_auth_token(callback.clone());
        Some(RemoteAuth::new(&callback))
    } else {
        None
    };
    let dashboard_lock = DashboardLock::acquire(
        &crate::commands::remote_host::canonical_data_dir()?,
        if persistent_host {
            DashboardLockMode::Exclusive
        } else {
            DashboardLockMode::Shared
        },
    )?;
    // Blocks only for a relaunched server, whose predecessor still holds the port.
    updates::await_replaced_parent();
    let backend_lock = tokio::task::spawn_blocking(updates::BackendLock::acquire)
        .await
        .ok()
        .flatten();
    // An install that finished while this process waited replaced the image it was started from.
    if backend_lock.is_some() && updates::newer_exe_on_disk().await {
        drop(backend_lock);
        let err = updates::relaunch(port);
        return Err(anyhow!("orx up: could not restart: {err}"));
    }
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .map_err(|error| anyhow!("Could not bind 127.0.0.1:{}: {}", port, error))?;
    let actual_port = listener.local_addr()?.port();
    // Open early so the schema exists before any request or agent spawn.
    {
        let store = Store::open()?;
        local::chat::reconcile_unfinished_turns(&store)?;
        for run in store.list_active_runs()? {
            if store.get_local_experiment(&run.experiment_id)?.is_some() {
                if let Err(err) = crate::commands::exp::spawn_detached_supervise(&run.id) {
                    eprintln!("could not recover supervisor for run {}: {err}", run.id);
                }
            }
        }
    }

    // Harnesses spawn lazily on the first message to one of their sessions;
    // no eager agent bring-up. (--no-agent is now a no-op kept for compat.)
    let agent = Arc::new(AgentHost::new(args.model.clone()));
    agent.start_reaper();
    let codex = Arc::new(local::codex::CodexHost::new());
    let claude = Arc::new(local::claude::ClaudeHost::new());
    claude.start_reaper();
    codex.start_reaper();
    let remote_instance_id = persistent_host.then(|| uuid::Uuid::new_v4().to_string());
    let stopping = Arc::new(AtomicBool::new(false));
    let state = AppState {
        agent: agent.clone(),
        chat: Arc::new(ChatHost::new(agent.clone(), codex.clone(), claude.clone())),
        claude: claude.clone(),
        harnesses: Arc::new(tokio::sync::Mutex::new(None)),
        project_lifecycle: Arc::new(ProjectLifecycle::default()),
        project_creation_lock: Arc::new(tokio::sync::Mutex::new(())),
        publication_locks: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
        harness_fill_in_flight: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        claude_catalog_queue: Arc::new(std::sync::Mutex::new(ClaudeCatalogQueue::default())),
        data_dir_move_in_progress: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        data_dir_gate: Arc::new(tokio::sync::Mutex::new(())),
        remote_sessions: crate::commands::up_remote::RemoteSessionManager::new(),
        remote_instance_id: remote_instance_id.clone(),
        stopping: stopping.clone(),
        dashboard_lock: Arc::new(std::sync::Mutex::new(Some(dashboard_lock))),
        restart: Arc::new(tokio::sync::Notify::new()),
    };
    // Plan-mode turns hand this port to the `orx mcp-gate` permission bridge.
    state.chat.set_up_port(actual_port);
    // Before any queue, notice or lease sweep can take a quit turn's slot.
    state.chat.resume_quit_turns().await;
    tokio::spawn(state.chat.clone().watch_turn_leases());
    {
        let chat = state.chat.clone();
        let moving = state.data_dir_move_in_progress.clone();
        let gate = state.data_dir_gate.clone();
        tokio::spawn(async move {
            let interval =
                Duration::from_millis((crate::store::CHAT_TURN_LEASE_TTL_MS + 1_000) as u64);
            loop {
                tokio::time::sleep(interval).await;
                if moving.load(std::sync::atomic::Ordering::SeqCst) {
                    continue;
                }
                let data_dir_guard = gate.clone().lock_owned().await;
                if moving.load(std::sync::atomic::Ordering::SeqCst) {
                    continue;
                }
                if let Err(err) = chat.reconcile_expired_turn_leases(data_dir_guard).await {
                    eprintln!("orx up: could not reconcile expired chat turns: {err}");
                }
            }
        });
    }

    spawn_agent_preflight(state.clone());
    // A fresh install's demo worktree takes ~15 sequential git spawns — build
    // it while the onboarding screen is up instead of inside the confirm click.
    // On Windows those spawns run at idle priority (see `demo::prewarm`) so
    // they only take cores the catalog fill's probes leave free. The data-dir
    // gate keeps it from racing a mid-flight directory move.
    if !persistent_host {
        let move_in_progress = state.data_dir_move_in_progress.clone();
        let gate = state.data_dir_gate.clone();
        tokio::task::spawn_blocking(move || local::demo::prewarm(move_in_progress, gate));
    }
    // Deliver explicitly registered run wake-ups once their chat becomes idle.
    tokio::spawn(local::chat::watch_runs(
        state.chat.clone(),
        state.data_dir_move_in_progress.clone(),
        state.data_dir_gate.clone(),
    ));
    tokio::spawn(adopt_orphaned_runs(
        state.data_dir_move_in_progress.clone(),
        state.data_dir_gate.clone(),
    ));
    spawn_claude_auth_monitor(
        state.chat.clone(),
        claude.clone(),
        state.harness_fill_in_flight.clone(),
    );
    spawn_background_tasks(remote_auth.is_none());
    if !persistent_host && !args.desktop_app {
        spawn_restart_when_idle(state.clone());
    }
    let live_events = state.chat.clone();
    local::overleaf_live::set_event_sink(Box::new(move |name, data| {
        live_events.emit_event(name, data)
    }));

    let app = router(state.clone(), remote_auth.clone());
    let url = format!("http://127.0.0.1:{actual_port}");
    let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);
    let control_server = if persistent_host {
        Some(
            crate::commands::remote_host::start_control_server(
                HostDescriptor {
                    instance_id: remote_instance_id.clone().expect("persistent instance id"),
                    hostname: crate::commands::remote_host::hostname(),
                    port: actual_port,
                    version: env!("CARGO_PKG_VERSION").into(),
                    dashboard_protocol: crate::commands::up_remote::DASHBOARD_PROTOCOL,
                    control_protocol: crate::commands::remote_host::CONTROL_PROTOCOL,
                },
                remote_auth.clone().expect("persistent remote auth"),
                state.chat.clone(),
                stopping.clone(),
                stop_tx,
            )
            .await?,
        )
    } else {
        None
    };
    // In an SSH session the loopback URL only works on the remote box and there's
    // no local browser to open — print forwarding guidance instead of the bare
    // URL, and skip the (futile) browser-open. Otherwise, today's local flow.
    if let Some(session) = crate::remote::detect_ssh_session() {
        eprint!("{}", session.instructions(actual_port));
    } else {
        eprintln!("orx up: dashboard on {url}");
        if let Some(warning) = crate::local::bash::missing_toolchain() {
            eprintln!("orx up: warning: {warning}");
        }
        if !args.desktop_app && !persistent_host && std::io::stderr().is_terminal() {
            eprintln!(
                "orx up: the OpenResearch desktop app opens these same projects: {}",
                crate::updates::desktop_app_download_url()
            );
        }
        if !args.no_browser {
            browser::open_dashboard(&url, crate::telemetry::UpLaunchMode::of(&args));
        }
    }

    // select! instead of graceful shutdown: open SSE streams never complete,
    // so waiting on connections would hang Ctrl-C forever.
    //
    // We wait on SIGTERM/SIGHUP as well as SIGINT: when this server is started
    // over SSH by `orx up --remote`, closing that tunnel (the launcher's Ctrl-C)
    // delivers SIGHUP here as the channel tears down — without handling it the
    // remote server would leak, staying bound to its port after the tunnel dies.
    let restart = state.restart.clone();
    let mut restarting = false;
    let explicit_stop = if persistent_host {
        tokio::select! {
            r = axum::serve(listener, app) => {
                r.map_err(|e| anyhow!("orx up: server error: {e}"))?;
                false
            }
            changed = stop_rx.changed() => changed.is_ok() && *stop_rx.borrow(),
            _ = restart.notified() => { restarting = true; false }
            _ = persistent_shutdown_signal() => false,
        }
    } else {
        tokio::select! {
            r = axum::serve(listener, app) => r.map_err(|e| anyhow!("orx up: server error: {e}"))?,
            _ = restart.notified() => restarting = true,
            _ = shutdown_signal() => eprintln!("orx up: shutting down"),
        }
        false
    };
    if persistent_host {
        stopping.store(true, std::sync::atomic::Ordering::SeqCst);
    }
    // Before agents go down: a turn their shutdown ends must not start the next queued message.
    state.chat.stop_admitting();
    if explicit_stop {
        state.chat.interrupt_all().await;
    } else {
        state.chat.stop_for_shutdown().await;
    }
    state.remote_sessions.shutdown().await;
    agent.shutdown().await;
    codex.shutdown().await;
    claude.shutdown().await;
    if let Some(server) = control_server {
        server.shutdown().await;
    }
    state.dashboard_lock.lock().unwrap().take();
    if restarting {
        drop(backend_lock);
        if !updates::newer_exe_on_disk().await {
            eprintln!("orx up: installing the update before restarting");
            let failures = updates::failure_count();
            if let Err(err) = updates::apply_now().await {
                eprintln!("orx up: {err} Restarting on this version.");
            }
            // Unless the updater counted it or still will, back off (deferred again, or it
            // never started), or the relaunch restarts straight back into this.
            if !updates::newer_exe_on_disk().await
                && updates::failure_count() == failures
                && !updates::updater_running()
            {
                updates::record_attempt(false);
            }
        }
        eprintln!("orx up: restarting");
        let err = updates::relaunch(actual_port);
        return Err(anyhow!("orx up: could not restart: {err}"));
    }
    Ok(())
}

/// The desktop app's quit. A stored permit covers a quit that lands before the
/// server is waiting for one.
static SHUTDOWN_REQUESTED: tokio::sync::Notify = tokio::sync::Notify::const_new();

#[cfg(desktop_app)]
pub(crate) fn request_shutdown() {
    SHUTDOWN_REQUESTED.notify_one();
}

/// Resolves when the process is asked to stop: SIGINT everywhere; on Unix also
/// SIGTERM and SIGHUP (SIGHUP is what an SSH tunnel delivers on disconnect, so
/// a `--remote`-launched server exits with its tunnel instead of leaking); and
/// [`request_shutdown`].
async fn shutdown_signal() {
    tokio::select! {
        _ = SHUTDOWN_REQUESTED.notified() => {}
        _ = os_shutdown_signal() => {}
    }
}

async fn os_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, Signal, SignalKind};
        // If a signal stream can't be installed, that arm simply never fires —
        // fall back to whatever handlers do register rather than aborting.
        async fn wait(s: &mut Option<Signal>) {
            match s {
                Some(s) => {
                    s.recv().await;
                }
                None => std::future::pending().await,
            }
        }
        let mut term = signal(SignalKind::terminate()).ok();
        let mut hup = signal(SignalKind::hangup()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = wait(&mut term) => {}
            _ = wait(&mut hup) => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

async fn persistent_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{signal, Signal, SignalKind};
        async fn wait(signal: &mut Option<Signal>) {
            match signal {
                Some(signal) => {
                    signal.recv().await;
                }
                None => std::future::pending().await,
            }
        }
        let mut term = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = wait(&mut term) => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[derive(Clone)]
struct AppState {
    agent: Arc<AgentHost>,
    chat: Arc<ChatHost>,
    claude: Arc<local::claude::ClaudeHost>,
    /// Harness detection cache — detection shells out to CLIs, so it's rate-
    /// limited to once per TTL unless the UI asks for a refresh.
    harnesses: Arc<tokio::sync::Mutex<Option<(std::time::Instant, Value)>>>,
    project_lifecycle: Arc<ProjectLifecycle>,
    project_creation_lock: Arc<tokio::sync::Mutex<()>>,
    publication_locks: Arc<tokio::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    /// Single-flight guard for the background catalog fill: without it every
    /// expired read would start its own full detection sweep.
    harness_fill_in_flight: Arc<std::sync::atomic::AtomicBool>,
    claude_catalog_queue: Arc<std::sync::Mutex<ClaudeCatalogQueue>>,
    /// Set while a data-dir move is running. New chat turns and run launches
    /// check it and refuse (409) so nothing starts writing the store mid-move —
    /// closing the window between the move's in-flight check and its completion.
    data_dir_move_in_progress: Arc<std::sync::atomic::AtomicBool>,
    /// Serializes wake-up store writes with a live data-directory move.
    data_dir_gate: Arc<tokio::sync::Mutex<()>>,
    remote_sessions: crate::commands::up_remote::RemoteSessionManager,
    remote_instance_id: Option<String>,
    stopping: Arc<AtomicBool>,
    dashboard_lock: Arc<std::sync::Mutex<Option<DashboardLock>>>,
    /// Fired by `POST /api/update/restart`; the serve loop relaunches on it.
    restart: Arc<tokio::sync::Notify>,
}

async fn project_publication_lock(
    state: &AppState,
    project_id: &str,
) -> tokio::sync::OwnedMutexGuard<()> {
    let lock = {
        let mut locks = state.publication_locks.lock().await;
        locks
            .entry(project_id.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(())))
            .clone()
    };
    lock.lock_owned().await
}

#[derive(Default)]
struct ProjectLifecycle {
    inner: Arc<std::sync::Mutex<ProjectLifecycleState>>,
}

#[derive(Default)]
struct ProjectLifecycleState {
    deleting: HashSet<String>,
    admissions: HashMap<String, usize>,
}

struct ProjectAdmissionLease {
    inner: Arc<std::sync::Mutex<ProjectLifecycleState>>,
    project_id: String,
}

impl Drop for ProjectAdmissionLease {
    fn drop(&mut self) {
        let mut state = self.inner.lock().unwrap();
        if let Some(count) = state.admissions.get_mut(&self.project_id) {
            *count -= 1;
            if *count == 0 {
                state.admissions.remove(&self.project_id);
            }
        }
    }
}

struct ProjectDeletionLease {
    inner: Arc<std::sync::Mutex<ProjectLifecycleState>>,
    project_id: String,
}

impl Drop for ProjectDeletionLease {
    fn drop(&mut self) {
        self.inner.lock().unwrap().deleting.remove(&self.project_id);
    }
}

impl ProjectLifecycle {
    fn admit(&self, project_id: &str) -> Option<ProjectAdmissionLease> {
        let mut state = self.inner.lock().unwrap();
        if state.deleting.contains(project_id) {
            return None;
        }
        *state.admissions.entry(project_id.to_string()).or_default() += 1;
        Some(ProjectAdmissionLease {
            inner: self.inner.clone(),
            project_id: project_id.to_string(),
        })
    }

    fn begin_delete(&self, project_id: &str) -> Option<ProjectDeletionLease> {
        let mut state = self.inner.lock().unwrap();
        if state.deleting.contains(project_id)
            || state
                .admissions
                .get("__project_create__")
                .copied()
                .unwrap_or_default()
                > 0
            || state
                .admissions
                .get(project_id)
                .copied()
                .unwrap_or_default()
                > 0
        {
            return None;
        }
        state.deleting.insert(project_id.to_string());
        Some(ProjectDeletionLease {
            inner: self.inner.clone(),
            project_id: project_id.to_string(),
        })
    }

    fn operation_count(&self) -> usize {
        let state = self.inner.lock().unwrap();
        state.admissions.values().copied().sum::<usize>() + state.deleting.len()
    }
}

fn router(state: AppState, remote_auth: Option<RemoteAuth>) -> Router {
    let app = Router::new()
        .route("/api/health", get(health))
        .route(
            "/api/workflow/agents",
            get(workflow::agents).post(workflow::create_agent),
        )
        .route(
            "/api/workflow/agents/{id}",
            axum::routing::put(workflow::update_agent).delete(workflow::delete_agent),
        )
        .route(
            "/api/workflow/agents/generate",
            post(workflow::generate_agent_draft),
        )
        .route("/api/workflow/skills", get(workflow::skills))
        .route("/api/workflow/skills/{name}", get(workflow::skill_detail))
        .route(
            "/api/mcp/servers",
            get(mcp::servers).post(mcp::create_server),
        )
        .route(
            "/api/mcp/servers/{id}",
            axum::routing::put(mcp::update_server).delete(mcp::delete_server),
        )
        .route("/api/mcp/test", post(mcp::test_server))
        .route("/api/mcp/parse", post(mcp::parse_config))
        .route("/api/mcp/import", post(mcp::import_config))
        .route("/api/mcp/proposals/{session_id}", get(mcp::proposals))
        .route("/api/mcp/proposals/{id}/decide", post(mcp::decide_proposal))
        .route(
            "/api/workflows",
            get(workflow::list_workflows).post(workflow::create_workflow),
        )
        .route(
            "/api/workflows/{id}",
            get(workflow::get_workflow)
                .put(workflow::save_workflow)
                .delete(workflow::delete_workflow),
        )
        .route(
            "/api/workflows/generate",
            post(workflow::generate_workflow_draft),
        )
        .route(
            "/api/workflows/route-criteria/polish",
            post(workflow::polish_route_criteria),
        )
        .route(
            "/api/projects/{project}/research/deliveries",
            get(research::deliveries),
        )
        .route(
            "/api/research/sessions/{id}/workflow-plan",
            post(workflow::submit_draft),
        )
        .route("/api/research/sessions/{id}", get(research::session))
        .route("/api/research/studies/{id}/end", post(research::end))
        .route("/api/research/studies/{id}/pause", post(research::pause))
        .route("/api/research/studies/{id}/resume", post(research::resume))
        .route(
            "/api/research/studies/{id}/switch-model",
            post(research::switch_model),
        )
        .route("/api/research/studies/{id}/package", get(research::package))
        .route(
            "/api/research/studies/{id}/delivery/file",
            get(research::delivery_file),
        )
        .route(
            "/api/research/studies/{id}/decisions/{decision}",
            post(research::decide),
        )
        .route(
            "/api/research/studies/{id}/tasks/{task_id}/submit",
            post(research::submit_human),
        )
        .route(
            "/api/research/studies/{id}/tasks/{task_id}/reopen",
            post(research::reopen_human),
        )
        .route("/api/onboarding/complete", post(complete_onboarding))
        .route(
            "/api/project-path/status",
            get(projects::project_path_status),
        )
        .route(
            "/api/project-path/pick",
            post(projects::pick_project_folder),
        )
        .route("/api/git/install", post(projects::install_git))
        .route(
            "/api/projects",
            get(projects::list_projects).post(projects::create_project),
        )
        .route(
            "/api/projects/starter-prompts/prewarm",
            post(runs::prewarm_starter_prompts),
        )
        .route(
            "/api/projects/activity",
            get(projects::list_project_activity),
        )
        .route(
            "/api/projects/{id}",
            get(projects::get_project)
                .patch(projects::update_project)
                .delete(projects::delete_project),
        )
        .route("/api/projects/{id}/open", post(projects::open_project))
        .route("/api/projects/{id}/git", get(projects::project_git_status))
        .route(
            "/api/projects/{id}/starter-prompts",
            get(runs::project_starter_prompts),
        )
        .route(
            "/api/projects/{id}/git/init",
            post(projects::initialize_project_git),
        )
        .route(
            "/api/projects/{id}/github",
            post(projects::enable_project_github),
        )
        .route(
            "/api/projects/{id}/github/disable",
            post(projects::disable_project_github),
        )
        .route(
            "/api/projects/{id}/github/push",
            post(projects::push_project_github),
        )
        .route("/api/github/account", get(projects::github_account))
        .route(
            "/api/github/project-repo-preview",
            get(projects::github_project_repo_preview),
        )
        .route("/api/github/repo-access", get(projects::github_repo_access))
        .route(
            "/api/projects/{id}/experiments",
            get(projects::list_experiments),
        )
        .route("/api/projects/{id}/runs", get(runs::list_project_runs))
        .route("/api/papers/search", get(papers::search_papers_api))
        .route("/api/papers/discover", get(papers::discover_papers_api))
        .route("/api/papers/resolve", get(papers::resolve_paper_api))
        .route(
            "/api/deep-literature/status",
            get(papers::deep_literature_status),
        )
        .route(
            "/api/deep-literature/papers",
            get(papers::deep_literature_papers),
        )
        .route("/api/compute/backends", get(runs::compute_backends))
        .route("/api/runs", post(runs::create_run))
        .route("/api/runs/{id}", get(runs::get_run))
        .route("/api/instances", get(runs::list_instances))
        .route("/api/runs/{id}/cancel", post(runs::cancel_run))
        .route("/api/runs/{id}/log", get(runs::run_log))
        .route("/api/runs/{id}/logs", get(runs::run_logs))
        .route("/api/runs/{id}/diff", get(runs::run_diff))
        .route("/api/experiments/{id}/diff", get(runs::experiment_diff))
        .route(
            "/api/experiments/{id}/archive",
            axum::routing::patch(projects::set_experiment_archive),
        )
        .route(
            "/api/experiments/{id}/commits",
            get(runs::experiment_commits),
        )
        .route(
            "/api/experiments/{id}/commits/{sha}/diff",
            get(runs::experiment_commit_diff),
        )
        .route(
            "/api/projects/{id}/working-tree",
            get(runs::project_working_tree),
        )
        .route(
            "/api/projects/{id}/code-tree",
            get(files::project_code_tree),
        )
        .route(
            "/api/projects/{id}/file",
            get(files::project_file)
                .put(files::write_project_file)
                .patch(files::manage_project_file),
        )
        .route("/api/projects/{id}/file/raw", get(files::project_raw_file))
        .route(
            "/api/projects/{id}/file/open",
            post(files::open_project_file),
        )
        .route(
            "/api/projects/{id}/file/reveal",
            post(files::reveal_project_file),
        )
        .route(
            "/api/projects/{id}/file/latex",
            post(files::compile_project_latex),
        )
        .route("/api/latex/engine", get(files::latex_engine))
        .route(
            "/api/projects/{id}/file/overleaf",
            get(overleaf::overleaf_link)
                .post(overleaf::link_overleaf)
                .delete(overleaf::unlink_overleaf),
        )
        .route(
            "/api/projects/{id}/file/overleaf/sync",
            post(overleaf::sync_overleaf),
        )
        .route(
            "/api/projects/{id}/file/overleaf/status",
            get(overleaf::overleaf_status),
        )
        .route(
            "/api/projects/{id}/file/overleaf/upload",
            get(overleaf::overleaf_upload),
        )
        .route("/api/overleaf/settings", get(overleaf::overleaf_settings))
        .route(
            "/api/overleaf/token",
            post(overleaf::set_overleaf_token).delete(overleaf::delete_overleaf_token),
        )
        .route(
            "/api/overleaf/session",
            post(overleaf::set_overleaf_session).delete(overleaf::delete_overleaf_session),
        )
        .route(
            "/api/overleaf/session/import",
            post(overleaf::import_overleaf_session),
        )
        .route(
            "/api/projects/{id}/file/overleaf/live",
            post(overleaf::start_overleaf_live).delete(overleaf::stop_overleaf_live),
        )
        .route("/api/files/abs", get(files::absolute_file))
        .route("/api/files/abs/raw", get(files::absolute_raw_file))
        .route(
            "/api/settings/ssh/config",
            get(ssh_config).put(save_ssh_config),
        )
        .route(
            "/api/projects/{id}/files",
            get(files::list_artifacts)
                .patch(files::manage_artifact_file)
                .delete(files::delete_artifact),
        )
        .route("/api/projects/{id}/files/file", get(files::serve_artifact))
        .route(
            "/api/projects/{id}/case-artifacts",
            get(files::list_case_artifacts),
        )
        .route(
            "/api/projects/{id}/terminal",
            get(terminal::project_terminal),
        )
        .route("/api/events", get(events))
        .route("/api/settings/hf", get(hf_settings).post(set_hf_token))
        .route(
            "/api/settings/tinker",
            get(tinker_settings).post(set_tinker_key),
        )
        .route(
            "/api/settings/k8s",
            get(k8s_settings).post(set_k8s_settings),
        )
        .route(
            "/api/settings/modal",
            get(modal_settings).post(set_modal_token),
        )
        .route(
            "/api/settings/env",
            get(settings::env_settings).post(settings::set_env_var),
        )
        .route(
            "/api/settings/env/{key}",
            axum::routing::delete(settings::delete_env_var),
        )
        .route(
            "/api/settings/data-dir",
            get(data_dir::data_dir_settings).post(data_dir::set_data_dir),
        )
        .route(
            "/api/settings/data-dir/validate",
            post(data_dir::validate_data_dir),
        )
        .route("/api/settings/data-dir/move", post(data_dir::move_data_dir))
        .route(
            "/api/settings/git",
            get(settings::git_settings).post(settings::set_git_settings),
        )
        .route(
            "/api/settings/projects",
            get(settings::project_defaults).post(settings::set_project_defaults),
        )
        .route(
            "/api/settings/telemetry",
            get(updates_telemetry::telemetry_settings)
                .post(updates_telemetry::set_telemetry_settings),
        )
        .route(
            "/api/telemetry/event",
            post(updates_telemetry::record_ui_event),
        )
        .route(
            "/api/telemetry/locale",
            post(updates_telemetry::set_dashboard_locale),
        )
        .route(
            "/api/settings/profile",
            get(settings::profile_settings).post(settings::set_profile_settings),
        )
        .route("/api/update", get(updates_telemetry::update_status))
        .route("/api/update/apply", post(updates_telemetry::apply_update))
        .route(
            "/api/update/restart",
            post(updates_telemetry::restart_after_update),
        )
        .route("/api/update/auto", post(updates_telemetry::set_auto_update))
        .route(
            "/api/update/install-cli",
            post(updates_telemetry::install_cli),
        )
        .route(
            "/api/settings/ui-state",
            get(settings::ui_state).post(settings::set_ui_state),
        )
        .route(
            "/api/projects/{id}/ui-state",
            get(settings::project_ui_state).post(settings::set_project_ui_state),
        )
        .route(
            "/api/settings/ssh",
            get(ssh_settings).post(save_ssh_settings),
        )
        .route("/api/settings/ssh/default", post(save_ssh_default))
        .route("/api/settings/ssh/master", get(ssh_master_status))
        .route("/api/settings/ssh/preflight", post(ssh_preflight))
        .route("/api/settings/ssh/connect", get(terminal::ssh_connect))
        .route(
            "/api/remote/sessions",
            get(terminal::remote_sessions).post(terminal::create_remote_session),
        )
        .route("/api/remote/sessions/{id}", get(terminal::remote_session))
        .route(
            "/api/remote/sessions/{id}/reconnect",
            post(terminal::reconnect_remote_session),
        )
        .route(
            "/api/remote/sessions/{id}/disconnect",
            post(terminal::disconnect_remote_session),
        )
        .route("/_orx/runtime", get(settings::local_runtime))
        .route(
            "/api/settings/slurm",
            get(slurm_settings).post(set_slurm_settings),
        )
        .route("/api/settings/slurm/preflight", post(slurm_preflight))
        .route(
            "/api/settings/ray",
            get(ray_settings).post(set_ray_settings),
        )
        .route("/api/settings/ray/preflight", post(ray_preflight))
        .route("/api/settings/compute", get(compute_settings))
        .route("/api/settings/compute/default", post(set_compute_default))
        .route("/api/settings/local", get(local_machine_settings))
        .route("/api/settings/openresearch", get(openresearch_settings))
        .route(
            "/api/settings/openresearch/login",
            get(terminal::openresearch_login),
        )
        .route(
            "/api/settings/commands/run",
            get(terminal::run_settings_command),
        )
        .route(
            "/api/settings/openresearch/ssh-key",
            get(terminal::openresearch_ssh_key),
        )
        .route(
            "/api/settings/lit-sources",
            get(settings::lit_sources_settings).post(settings::set_lit_sources_settings),
        )
        .route("/api/harnesses", get(harnesses::list_harnesses))
        .route(
            "/api/harnesses/{id}/snapshot",
            get(harnesses::harness_snapshot),
        )
        .route(
            "/api/harnesses/setup/commands",
            get(harness_setup::commands),
        )
        .route("/api/harnesses/setup", get(harness_setup::connect))
        .route(
            "/api/local-models",
            get(harnesses::list_local_models).post(harnesses::connect_local_model),
        )
        .route(
            "/api/local-models/discover",
            post(harnesses::discover_local_models),
        )
        .route(
            "/api/local-models/{id}/check",
            post(harnesses::check_local_model),
        )
        .route(
            "/api/local-models/{id}",
            axum::routing::delete(harnesses::remove_local_model),
        )
        .route("/api/skills", get(skills::list_skills))
        .route("/api/skills/{name}", get(skills::get_skill))
        .route(
            "/api/user-skills",
            get(skills::list_user_skills)
                .post(skills::upload_user_skill)
                .delete(skills::delete_user_skill),
        )
        .route(
            "/api/user-skills/{name}",
            axum::routing::put(skills::update_user_skill),
        )
        .route(
            "/api/user-skills/{name}/archive",
            get(skills::download_user_skill),
        )
        .route(
            "/api/skill-bindings",
            post(skills::bind_skill).delete(skills::unbind_skill),
        )
        .route(
            "/api/skill-bindings/legacy/{name}/demote",
            post(skills::demote_legacy_skill),
        )
        .route(
            "/api/latex-templates",
            get(skills::list_latex_templates)
                .post(skills::upload_latex_template)
                .delete(skills::delete_latex_template),
        )
        .route(
            "/api/chat/sessions",
            get(chat::list_chat_sessions).post(chat::create_chat_session),
        )
        .route(
            "/api/chat/sessions/{id}",
            get(chat::get_chat_session)
                .delete(chat::delete_chat_session)
                .patch(chat::update_chat_session),
        )
        .route("/api/chat/sessions/{id}/messages", get(chat::chat_messages))
        .route(
            "/api/chat/sessions/{id}/worktree",
            get(runs::session_worktree),
        )
        .route(
            "/api/chat/sessions/{id}/message",
            post(chat::send_chat_message),
        )
        .route(
            "/api/chat/sessions/{id}/submissions/{clientId}",
            get(chat::chat_submission),
        )
        .route(
            "/api/chat/sessions/{id}/shell",
            post(chat::run_shell_command),
        )
        .route(
            "/api/chat/sessions/{id}/compact",
            post(chat::compact_chat_session),
        )
        .route("/api/chat/native-sessions", get(chat::list_native_chats))
        .route(
            "/api/chat/native-sessions/import",
            post(chat::import_native_chat),
        )
        .route(
            "/api/chat/sessions/{id}/turns/{turnId}/recover",
            post(chat::recover_chat_turn),
        )
        .route("/api/chat/sessions/{id}/side", post(chat::open_side_chat))
        .route("/api/chat/sessions/{id}/fork", post(chat::fork_chat_turn))
        .route(
            "/api/chat/sessions/{id}/branch",
            post(chat::select_chat_branch),
        )
        .route(
            "/api/chat/sessions/{id}/interrupt",
            post(chat::interrupt_chat),
        )
        .route(
            "/api/chat/sessions/{id}/queue/{itemId}",
            axum::routing::delete(chat::cancel_queued_chat).post(chat::retry_queued_chat),
        )
        .route("/api/chat/sessions/{id}/respond", post(chat::respond_chat))
        // Internal: the `orx mcp-gate` permission bridge's long-poll (plan
        // mode). Token-authenticated in the handler; blocks until the surfaced
        // card is answered.
        .route("/api/internal/permissions", post(chat::bridge_permission))
        .route("/api/projects/{project}/materials", post(materials::create))
        .route(
            "/api/projects/{project}/materials/{id}",
            get(materials::manifest),
        )
        .route(
            "/api/projects/{project}/materials/{id}/files",
            axum::routing::put(materials::upload)
                .layer(DefaultBodyLimit::max(local::materials::MAX_FILE))
                .layer(middleware::from_fn(materials::limit_upload)),
        )
        .route(
            "/api/projects/{project}/materials/{id}/finalize",
            post(materials::finalize),
        )
        .route("/api/chat/attachments/{name}", get(chat::chat_attachment))
        .route("/api/materials/{id}", get(materials::inspect))
        .route("/api/materials/{id}/coverage", get(materials::coverage))
        .route(
            "/api/materials/{id}/{source}/citations/{event}",
            get(materials::citation_preview),
        )
        .route(
            "/api/materials/{id}/{source}/preview",
            get(materials::preview),
        )
        .route(
            "/api/materials/{id}/{source}/download",
            get(materials::download),
        )
        .route("/api/agent/status", get(agent_status))
        .fallback(spa)
        // Chat attachments (PDFs, images) ride as base64 in the send-message
        // JSON body; the 2 MB axum default rejects any real paper. Cap it well
        // above the client-side per-file limit so a full message still fits.
        .layer(DefaultBodyLimit::max(64 * 1024 * 1024))
        .with_state(state);
    let app = app
        .layer(middleware::from_fn(track_active))
        .layer(middleware::from_fn(
            crate::commands::up_remote::loopback_guard,
        ));
    let app = if hosted_mode_enabled() {
        app.layer(middleware::from_fn(enforce_hosted_mode))
    } else {
        app
    };
    match remote_auth {
        Some(auth) => app.layer(middleware::from_fn_with_state(auth, require_remote_auth)),
        None => app,
    }
}

fn hosted_mode_enabled() -> bool {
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

fn is_hosted_mode_blocked_path(path: &str) -> bool {
    if path == "/api/internal/permissions" {
        return false;
    }
    const PREFIXES: &[&str] = &[
        "/api/internal",
        "/api/remote",
        "/api/update",
        "/api/overleaf",
        "/api/settings/data-dir",
        "/api/settings/ssh",
        "/api/settings/commands",
        "/api/settings/openresearch",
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
    ) || (path.starts_with("/api/")
        && (path.ends_with("/file/open") || path.ends_with("/file/reveal")))
}

async fn enforce_hosted_mode(request: axum::extract::Request, next: Next) -> Response {
    if is_hosted_mode_blocked_path(request.uri().path()) {
        return StatusCode::NOT_FOUND.into_response();
    }
    next.run(request).await
}

async fn require_remote_auth(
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
    if path == "/api/internal/permissions" {
        return next.run(request).await;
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

fn remote_route_forbidden(path: &str) -> bool {
    matches!(
        path,
        "/api/project-path/pick"
            | "/api/git/install"
            | "/api/update"
            | "/api/update/apply"
            | "/api/update/restart"
            | "/api/update/auto"
            | "/api/update/install-cli"
            | "/api/settings/data-dir"
            | "/api/settings/data-dir/move"
            | "/api/settings/openresearch/ssh-key"
            | "/api/settings/openresearch/login"
            | "/api/settings/commands/run"
            | "/api/harnesses/setup"
    ) || path.starts_with("/api/remote/")
        || (path.starts_with("/api/projects/")
            && (path.ends_with("/file/open") || path.ends_with("/file/reveal")))
}

fn is_remote_callback_route(method: &Method, path: &str) -> bool {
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
struct ApiError(StatusCode, String);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({ "error": self.1 }))).into_response()
    }
}

impl From<crate::error::Error> for ApiError {
    fn from(err: crate::error::Error) -> Self {
        Self(StatusCode::INTERNAL_SERVER_ERROR, err.to_string())
    }
}

fn bad_request(err: impl std::fmt::Display) -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, err.to_string())
}

fn not_found(what: &str) -> ApiError {
    ApiError(StatusCode::NOT_FOUND, format!("{what} not found"))
}

type ApiResult = std::result::Result<Json<Value>, ApiError>;

// --- wire types -----------------------------------------------------------

/// The Run entity the API serves: StoredRun with `backend_json` parsed into an
/// object and cancellation intent exposed for pending UI state.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ApiRun {
    id: String,
    experiment_id: String,
    project_id: String,
    status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    backend: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    commit_sha: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result_markdown: Option<String>,
    created_at: i64,
    updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    ended_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exit_code: Option<i64>,
    cancel_requested: bool,
}

impl From<&StoredRun> for ApiRun {
    fn from(run: &StoredRun) -> Self {
        Self {
            id: run.id.clone(),
            experiment_id: run.experiment_id.clone(),
            project_id: run.project_id.clone(),
            status: run.status.clone(),
            backend: serde_json::from_str(&run.backend_json).ok(),
            command: Some(run.command.clone()).filter(|c| !c.is_empty()),
            commit_sha: run.commit_sha.clone(),
            result_markdown: run.result_markdown.clone(),
            created_at: run.created_at,
            updated_at: run.updated_at,
            ended_at: run.ended_at,
            exit_code: run.exit_code,
            cancel_requested: run.cancel_requested,
        }
    }
}

// --- basic routes ---------------------------------------------------------

async fn health(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "dashboardProtocol": crate::commands::up_remote::DASHBOARD_PROTOCOL,
        "instanceId": state.remote_instance_id,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompleteOnboardingReq {
    harness: String,
    model: Option<String>,
    permission_mode: Option<String>,
    reasoning_level: Option<String>,
    #[serde(default)]
    research_areas: Vec<String>,
    #[serde(default)]
    other_area: Option<String>,
    #[serde(default)]
    background: Option<String>,
    #[serde(default)]
    papers: Vec<crate::telemetry::ProfilePaper>,
}

const RESEARCH_AREAS: [&str; 4] = ["AI/ML", "Biology", "Physics", "Other"];

fn preferred_permission_mode(harness: &str, mode: Option<String>) -> Option<String> {
    match mode.as_deref() {
        Some("plan") => local::harness::effective_permission_id(harness, None),
        _ => mode,
    }
}

fn normalize_research_profile(
    research_areas: Vec<String>,
    other_area: Option<String>,
    background: Option<String>,
    papers: Vec<crate::telemetry::ProfilePaper>,
) -> std::result::Result<crate::telemetry::ResearchProfile, ApiError> {
    if research_areas.is_empty() {
        return Err(bad_request("choose at least one research area"));
    }
    let mut normalized_areas = Vec::with_capacity(research_areas.len());
    for area in research_areas {
        let area = area.trim().to_string();
        if !RESEARCH_AREAS.contains(&area.as_str()) {
            return Err(bad_request(format!("unknown research area: {area}")));
        }
        if normalized_areas.contains(&area) {
            return Err(bad_request(format!("duplicate research area: {area}")));
        }
        normalized_areas.push(area);
    }
    let other_area = other_area.filter(|value| !value.trim().is_empty());
    let includes_other = normalized_areas.iter().any(|area| area == "Other");
    if includes_other && other_area.is_none() {
        return Err(bad_request(
            "describe your research area when choosing Other",
        ));
    }
    if !includes_other && other_area.is_some() {
        return Err(bad_request(
            "choose Other before describing another research area",
        ));
    }
    Ok(crate::telemetry::ResearchProfile {
        research_areas: normalized_areas,
        other_area,
        background: background.filter(|value| !value.trim().is_empty()),
        papers,
    })
}

async fn complete_onboarding(
    State(state): State<AppState>,
    Json(req): Json<CompleteOnboardingReq>,
) -> ApiResult {
    reject_if_moving(&state)?;
    if !local::harness::is_chat_harness(&req.harness) {
        return Err(bad_request(format!("unknown harness: {}", req.harness)));
    }
    let nonempty = |value: Option<String>| value.filter(|item| !item.trim().is_empty());
    let permission_mode = nonempty(req.permission_mode);
    if permission_mode
        .as_deref()
        .is_some_and(|mode| local::harness::permission_mode_for(&req.harness, mode).is_none())
    {
        return Err(bad_request("invalid permission mode for selected harness"));
    }
    let selection = local::demo::DemoSelection {
        harness: req.harness,
        model: nonempty(req.model),
        permission_mode,
        reasoning_level: nonempty(req.reasoning_level),
    };
    let profile = normalize_research_profile(
        req.research_areas,
        req.other_area,
        req.background,
        req.papers,
    )?;
    let profile_for_event = profile.clone();
    let completion = tokio::task::spawn_blocking(move || -> Result<_> {
        let _ = crate::telemetry::set_profile(profile);
        let completion = local::demo::complete_onboarding(selection)?;
        let store = Store::open()?;
        store.set_preferred_agent(&StoredAgentSelection {
            harness: completion.selection.harness.clone(),
            model: completion.selection.model.clone(),
            service_tier: None,
            permission_mode: preferred_permission_mode(
                &completion.selection.harness,
                completion.selection.permission_mode.clone(),
            ),
            reasoning_level: completion.selection.reasoning_level.clone(),
        })?;
        store.set_onboarding_completed(true)?;
        Ok(completion)
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("demo seed task failed: {e}")))??;
    if completion.newly_created {
        crate::telemetry::capture_onboarding_completed();
        crate::telemetry::capture_onboarding_research_profile(&profile_for_event);
    }
    Ok(Json(json!({
        "project": project_json(&completion.project),
        "selection": completion.selection,
    })))
}

use crate::local::blocking::run as blocking_task;

/// Off-worker helper for synchronous API handlers.
async fn blocking_api<F>(f: F) -> ApiResult
where
    F: FnOnce() -> std::result::Result<Json<Value>, ApiError> + Send + 'static,
{
    blocking_task(f).await.map_err(ApiError::from)?
}

/// Keep update checks and telemetry delivery running for long-lived dashboards.
fn spawn_background_tasks(check_updates: bool) {
    if check_updates {
        tokio::spawn(async {
            loop {
                updates::periodic_update_pass().await;
                tokio::time::sleep(updates::PERIODIC_CHECK_INTERVAL).await;
            }
        });
    }
    tokio::spawn(async {
        loop {
            tokio::time::sleep(Duration::from_secs(60)).await;
            crate::telemetry::retry_outbox_async().await;
        }
    });
}

/// Requests and terminals in flight, which an automatic restart would cut off.
static ACTIVE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
/// An automatic restart is checking for idleness; new requests wait it out.
static DRAINING: AtomicBool = AtomicBool::new(false);

struct Active;

impl Active {
    fn new() -> Self {
        ACTIVE.fetch_add(1, Ordering::SeqCst);
        Active
    }
}

impl Drop for Active {
    fn drop(&mut self) {
        ACTIVE.fetch_sub(1, Ordering::SeqCst);
    }
}

pub(crate) async fn track_active(request: axum::extract::Request, next: Next) -> Response {
    // The dashboard holds its event stream open for as long as it is open.
    if request.uri().path() == "/api/events" {
        return next.run(request).await;
    }
    // Count first, then check: paired with the drain's set-then-count, one side always sees the other.
    let active = loop {
        let active = Active::new();
        if !DRAINING.load(Ordering::SeqCst) {
            break active;
        }
        drop(active);
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    next.run(request).await.map(|body| {
        axum::body::Body::new(ActiveBody {
            body,
            _active: active,
        })
    })
}

/// A response body that stays `Active` until hyper has sent or dropped it, so a
/// file still streaming after its handler returned isn't cut off by a restart.
struct ActiveBody {
    body: axum::body::Body,
    _active: Active,
}

impl axum::body::HttpBody for ActiveBody {
    type Data = axum::body::Bytes;
    type Error = axum::Error;

    fn poll_frame(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<std::result::Result<hyper::body::Frame<Self::Data>, Self::Error>>>
    {
        std::pin::Pin::new(&mut self.body).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.body.is_end_stream()
    }

    fn size_hint(&self) -> hyper::body::SizeHint {
        self.body.size_hint()
    }
}

const ORPHANED_RUN_SCAN_INTERVAL: Duration = Duration::from_secs(60);
/// SSH container launches record their handle before the job starts; leave them this long to finish.
const ORPHANED_RUN_SETTLE_MS: i64 = 5 * 60 * 1000;

/// Give a supervisor to every submitted local run that has none, so a launch
/// whose supervisor spawn failed (OR-334) is tracked instead of stuck `starting`.
async fn adopt_orphaned_runs(moving: Arc<AtomicBool>, gate: Arc<tokio::sync::Mutex<()>>) {
    // Runs whose spawn failure is already logged, so a stuck run logs once.
    let mut reported = HashSet::new();
    loop {
        tokio::time::sleep(ORPHANED_RUN_SCAN_INTERVAL).await;
        if moving.load(Ordering::SeqCst) {
            continue;
        }
        let _gate = gate.lock().await;
        if moving.load(Ordering::SeqCst) {
            continue;
        }
        match tokio::task::spawn_blocking(adopt_orphaned_runs_once).await {
            Ok(Ok(failures)) => {
                for (run_id, err) in failures {
                    if reported.insert(run_id.clone()) {
                        eprintln!("orx up: could not recover supervisor for run {run_id}: {err}");
                    }
                }
            }
            Ok(Err(err)) => {
                eprintln!("orx up: could not check runs for missing supervisors: {err}")
            }
            Err(_) => {}
        }
    }
}

/// Spawns the missing supervisors and returns the runs whose spawn failed.
fn adopt_orphaned_runs_once() -> Result<Vec<(String, crate::error::Error)>> {
    let store = Store::open()?;
    let mut failures = Vec::new();
    for run in store.list_active_runs()? {
        // Without a job handle the launch may still be submitting, and a supervisor would fail it.
        let submitted = crate::jobs::BackendDescriptor::parse(&run.backend_json)
            .is_ok_and(|descriptor| descriptor.job_id.is_some());
        if !submitted
            || now_ms() - run.updated_at < ORPHANED_RUN_SETTLE_MS
            || store.get_local_experiment(&run.experiment_id)?.is_none()
            || crate::commands::supervise::supervisor_running(&run.id)
        {
            continue;
        }
        if let Err(err) = crate::commands::exp::spawn_detached_supervise(&run.id) {
            failures.push((run.id, err));
        }
    }
    Ok(failures)
}

/// Relaunch into an update installed underneath this server once that interrupts nothing,
/// so a long-lived `orx up` stops launching runs and building sandboxes with old code.
fn spawn_restart_when_idle(state: AppState) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(UPDATE_SAMPLE_INTERVAL).await;
            let status = updates::status();
            // The cache can claim an install the exec target doesn't have; never restart in a loop.
            if !(status.auto_update
                && status.restart_required
                && (updates::deferred_update_due() || updates::newer_exe_on_disk().await))
            {
                continue;
            }
            if begin_restart(&state, 0).await {
                state.restart.notify_one();
                return;
            }
        }
    });
}

/// Serializes restart attempts; true once one committed, after which nothing reopens admission.
static RESTART_COMMITTED: tokio::sync::Mutex<bool> = tokio::sync::Mutex::const_new(false);

/// Stop admitting work and commit to a restart if nothing is in flight beyond
/// `own_requests` (the caller's). Returns false, and admits again, otherwise.
async fn begin_restart(state: &AppState, own_requests: usize) -> bool {
    let mut committed = RESTART_COMMITTED.lock().await;
    if *committed {
        return true;
    }
    DRAINING.store(true, Ordering::SeqCst);
    if ACTIVE.load(Ordering::SeqCst) <= own_requests
        && !state.data_dir_move_in_progress.load(Ordering::SeqCst)
        && state.project_lifecycle.operation_count() == 0
        && state.remote_sessions.list().await.iter().all(|session| {
            matches!(
                session.status,
                RemoteSessionStatus::Disconnected
                    | RemoteSessionStatus::NeedsInstall
                    | RemoteSessionStatus::NeedsUpdate
            )
        })
        && state.chat.stop_admitting_if_idle().await
    {
        *committed = true;
        return true;
    }
    DRAINING.store(false, Ordering::SeqCst);
    false
}

/// Startup summary of detected coding agents. Never blocks. It goes through
/// the same locked cache path as `/api/harnesses`, so the dashboard's first
/// call serves the preflight result instead of launching a second sweep.
fn spawn_agent_preflight(state: AppState) {
    tokio::spawn(async move {
        let payload = harnesses_payload(&state, &HarnessQuery::default()).await;
        let line: Vec<String> = payload["harnesses"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|h| {
                let name = h["name"].as_str().unwrap_or("agent");
                if h["agentReady"].as_bool() == Some(true) {
                    match h["account"].as_str() {
                        Some(acct) => format!("{name} ✓ ({acct})"),
                        None => format!("{name} ✓"),
                    }
                } else if h["installBroken"].as_bool() == Some(true) {
                    format!("{name} — installed but failed to run")
                } else if h["catalogPending"].as_bool() == Some(true) {
                    format!("{name} — checking…")
                } else if h["installed"].as_bool() == Some(true) {
                    format!(
                        "{name} — {}",
                        h["agentNote"].as_str().unwrap_or("not ready")
                    )
                } else {
                    format!("{name} — not installed")
                }
            })
            .collect();
        eprintln!("orx up: agents: {}", line.join(" · "));
        // The provisional pass can't vouch for readiness — this detached task
        // waits out the catalog fill before deciding there's really nothing
        // usable, so the warning reflects the settled answer.
        let mut settled = payload;
        for _ in 0..45 {
            if !payload_is_provisional(&settled) {
                break;
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
            settled = harnesses_payload(&state, &HarnessQuery::default()).await;
        }
        let any_ready = settled["harnesses"]
            .as_array()
            .is_some_and(|all| all.iter().any(|h| h["agentReady"].as_bool() == Some(true)));
        // Still provisional after 45s means the fill never converged — stay
        // silent rather than guess "nothing ready" from clamped entries.
        if !payload_is_provisional(&settled) && !any_ready {
            eprintln!(
                "orx up: warning: no coding agent ready — install Claude Code, Codex, OpenCode, Cursor or Antigravity, then connect a local model or sign in."
            );
        }
    });
}

/// A signed-out harness is the only state that needs polling. Normal turns and
/// healthy idle sessions do no auth work; this loop merely notices a login the
/// user completed separately and wakes the UI immediately. The cache is left
/// alone: served payloads get the live auth snapshot overlaid on the way out,
/// the ready-claude gate re-detects a promoted login, and a wholesale clear
/// here used to discard in-flight catalog fills on every flap.
fn spawn_claude_auth_monitor(
    chat: Arc<ChatHost>,
    claude: Arc<local::claude::ClaudeHost>,
    fill_in_flight: Arc<std::sync::atomic::AtomicBool>,
) {
    tokio::spawn(async move {
        let mut delay = Duration::from_secs(5);
        let mut observed_generation = claude.auth_snapshot().generation;
        loop {
            tokio::time::sleep(delay).await;
            let before = claude.auth_snapshot();
            if before.generation != observed_generation {
                observed_generation = before.generation;
                if claude.claim_auth_announcement(before.generation) {
                    chat.emit_event(
                        "harness.auth",
                        json!({ "harness": "claude-code", "authState": before.state }),
                    );
                }
            }
            if fill_in_flight.load(std::sync::atomic::Ordering::Acquire)
                || before.runtime_rejected
                || matches!(
                    before.state,
                    local::harness::HarnessAuthState::Ready
                        | local::harness::HarnessAuthState::Unsupported
                ) && !before.auth_check_failed
            {
                delay = Duration::from_secs(5);
                continue;
            }
            let probe = local::harness::claude::current_auth_state().await;
            let changed = claude.observe_auth_probe(&probe);
            let after = claude.auth_snapshot();
            if after.generation != observed_generation {
                observed_generation = after.generation;
                if claude.claim_auth_announcement(after.generation) {
                    chat.emit_event(
                        "harness.auth",
                        json!({ "harness": "claude-code", "authState": after.state }),
                    );
                }
            } else if changed {
                chat.emit_event("harness.catalog", json!({}));
            }
            delay = if after.auth_check_failed {
                (delay * 2).min(Duration::from_secs(60))
            } else {
                Duration::from_secs(5)
            };
        }
    });
}

/// Refuse an operation that would write the store while a data-dir move is in
/// progress — the move relies on nothing new touching the old dir mid-flight.
fn reject_if_moving(state: &AppState) -> std::result::Result<(), ApiError> {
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

fn reject_if_stopping(state: &AppState) -> std::result::Result<(), ApiError> {
    if state.stopping.load(Ordering::SeqCst) {
        return Err(ApiError(
            StatusCode::SERVICE_UNAVAILABLE,
            "The persistent OpenResearch host is stopping.".into(),
        ));
    }
    Ok(())
}

// --- agent ----------------------------------------------------------------

async fn agent_status(State(state): State<AppState>) -> Json<Value> {
    let agents = state.agent.status().await;
    Json(json!({ "running": !agents.is_empty(), "agents": agents }))
}

// --- /api/events SSE ------------------------------------------------------

// --- embedded SPA ----------------------------------------------------------

/// ui/dist, embedded at release build time (debug builds read from disk).
#[derive(rust_embed::RustEmbed)]
#[folder = "ui/dist"]
struct UiDist;

const NOT_BUILT_PAGE: &str = "<!doctype html><html><head><title>orx up</title></head>\
<body style=\"font-family:system-ui;background:#111;color:#ddd;display:grid;place-items:center;height:100vh;margin:0\">\
<div><h1>UI not built</h1><p>Run <code>pnpm build</code> in <code>ui/</code>, then rebuild orx.</p>\
<p>The API is live at <code>/api/health</code>.</p></div></body></html>";

fn mime_for(path: &str) -> &'static str {
    match path.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript",
        Some("css") => "text/css",
        Some("svg") => "image/svg+xml",
        Some("json") | Some("map") => "application/json",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn asset_response(path: &str, file: rust_embed::EmbeddedFile) -> Response {
    // index.html must revalidate every load or browsers heuristically cache it
    // and keep loading a stale (hashed) bundle; the hashed assets themselves
    // are immutable by name. favicon.svg is likewise served under a fixed name.
    let cache = if path == "index.html" || path == "favicon.svg" {
        "no-cache"
    } else {
        "public, max-age=31536000, immutable"
    };
    (
        [
            (header::CONTENT_TYPE, mime_for(path)),
            (header::CACHE_CONTROL, cache),
        ],
        file.data.into_owned(),
    )
        .into_response()
}

/// Every non-/api path: exact asset if it exists, index.html
/// otherwise (SPA client routing), friendly page when the UI isn't built.
pub(crate) async fn spa(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    if path.starts_with("api/") || path == "api" {
        return not_found("route").into_response();
    }
    let candidate = if path.is_empty() { "index.html" } else { path };
    if let Some(file) = UiDist::get(candidate) {
        return asset_response(candidate, file);
    }
    match UiDist::get("index.html") {
        Some(file) => asset_response("index.html", file),
        None => Html(NOT_BUILT_PAGE).into_response(),
    }
}

#[cfg(test)]
mod tests;
