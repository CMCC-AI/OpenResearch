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
        .route("/api/project-path/status", get(project_path_status))
        .route("/api/project-path/pick", post(pick_project_folder))
        .route("/api/git/install", post(install_git))
        .route("/api/projects", get(list_projects).post(create_project))
        .route(
            "/api/projects/starter-prompts/prewarm",
            post(prewarm_starter_prompts),
        )
        .route("/api/projects/activity", get(list_project_activity))
        .route(
            "/api/projects/{id}",
            get(get_project)
                .patch(update_project)
                .delete(delete_project),
        )
        .route("/api/projects/{id}/open", post(open_project))
        .route("/api/projects/{id}/git", get(project_git_status))
        .route(
            "/api/projects/{id}/starter-prompts",
            get(project_starter_prompts),
        )
        .route("/api/projects/{id}/git/init", post(initialize_project_git))
        .route("/api/projects/{id}/github", post(enable_project_github))
        .route(
            "/api/projects/{id}/github/disable",
            post(disable_project_github),
        )
        .route("/api/projects/{id}/github/push", post(push_project_github))
        .route("/api/github/account", get(github_account))
        .route(
            "/api/github/project-repo-preview",
            get(github_project_repo_preview),
        )
        .route("/api/github/repo-access", get(github_repo_access))
        .route("/api/projects/{id}/experiments", get(list_experiments))
        .route("/api/projects/{id}/runs", get(list_project_runs))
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
        .route("/api/compute/backends", get(compute_backends))
        .route("/api/runs", post(create_run))
        .route("/api/runs/{id}", get(get_run))
        .route("/api/instances", get(list_instances))
        .route("/api/runs/{id}/cancel", post(cancel_run))
        .route("/api/runs/{id}/log", get(run_log))
        .route("/api/runs/{id}/logs", get(run_logs))
        .route("/api/runs/{id}/diff", get(run_diff))
        .route("/api/experiments/{id}/diff", get(experiment_diff))
        .route(
            "/api/experiments/{id}/archive",
            axum::routing::patch(set_experiment_archive),
        )
        .route("/api/experiments/{id}/commits", get(experiment_commits))
        .route(
            "/api/experiments/{id}/commits/{sha}/diff",
            get(experiment_commit_diff),
        )
        .route("/api/projects/{id}/working-tree", get(project_working_tree))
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
        .route("/api/settings/env", get(env_settings).post(set_env_var))
        .route(
            "/api/settings/env/{key}",
            axum::routing::delete(delete_env_var),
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
            get(git_settings).post(set_git_settings),
        )
        .route(
            "/api/settings/projects",
            get(project_defaults).post(set_project_defaults),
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
            get(profile_settings).post(set_profile_settings),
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
        .route("/api/settings/ui-state", get(ui_state).post(set_ui_state))
        .route(
            "/api/projects/{id}/ui-state",
            get(project_ui_state).post(set_project_ui_state),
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
        .route("/_orx/runtime", get(local_runtime))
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
            get(lit_sources_settings).post(set_lit_sources_settings),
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
        .route("/api/chat/sessions/{id}/worktree", get(session_worktree))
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

/// Serialize a project for the UI, injecting the absolute artifacts directory
/// so the dashboard can recognize artifact paths in chat links. `filesDir` is
/// retained as a compatibility alias for older clients. Every project the UI
/// receives must go through this — the SSE `project.updated` diff (fired on
/// every visit, since `open_project` bumps `updated_at`) and `create_project`
/// upsert into the same `projects` state as `list_projects`.
fn project_json(p: &local::model::LocalProject) -> Value {
    project_json_with_artifacts_dir(p, local::files::files_dir_display(p))
}

fn project_json_with_artifacts_dir(p: &local::model::LocalProject, artifacts_dir: String) -> Value {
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
    }
    v
}

async fn list_projects() -> ApiResult {
    blocking_api(move || {
        let projects = Store::open()?.list_local_projects()?;
        let projects: Vec<Value> = projects
            .iter()
            .filter(|project| !project.is_quick_chat())
            .map(project_json)
            .collect();
        Ok(Json(json!({ "projects": projects })))
    })
    .await
}

async fn list_project_activity(State(state): State<AppState>) -> ApiResult {
    let busy: HashSet<String> = state.chat.busy_sessions().await.into_iter().collect();
    tokio::task::spawn_blocking(move || -> Result<Json<Value>> {
        let store = Store::open()?;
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
struct ProjectPathStatusQ {
    path: Option<String>,
}

async fn install_git() -> ApiResult {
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

async fn project_path_status(Query(q): Query<ProjectPathStatusQ>) -> ApiResult {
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

async fn pick_project_folder() -> ApiResult {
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
struct CreateProjectReq {
    creation_mode: Option<crate::telemetry::ProjectCreationMode>,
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
    github_sync_enabled: Option<bool>,
    /// UI locale, for the starter prompts warmed up in the background.
    locale: Option<String>,
    starter_agent: Option<local::starter::Agent>,
}

async fn create_project(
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
    crate::telemetry::capture_project_created(true, req.creation_mode);
    Ok(Json(json!({
        "project": project_json(&project),
        "githubPublicationError": github_publication_error,
    })))
}

async fn get_project(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult {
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
        let project = Store::open()?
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

async fn project_git_status(Path(id): Path<String>) -> ApiResult {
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

async fn initialize_project_git(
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
        Ok(store
            .list_chat_sessions_by_project(&inspected.id)?
            .into_iter()
            .map(|session| session.id)
            .filter(|id| {
                local::git::existing_session_worktree_path(&inspected, id)
                    != local::git::session_worktree_path(&inspected.id, id)
            })
            .collect())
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

async fn enable_project_github(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult {
    reject_if_moving(&state)?;
    let _admission = state
        .project_lifecycle
        .admit(&id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    reject_if_moving(&state)?;
    let store = Store::open()?;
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

async fn disable_project_github(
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

async fn push_project_github(State(state): State<AppState>, Path(id): Path<String>) -> ApiResult {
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

async fn github_account() -> ApiResult {
    Ok(Json(
        json!({ "login": local::github::viewer_login().await.ok() }),
    ))
}

#[derive(Deserialize)]
struct ProjectRepoPreviewQuery {
    name: String,
}

async fn github_project_repo_preview(Query(q): Query<ProjectRepoPreviewQuery>) -> ApiResult {
    let candidate = local::projects::project_slug_preview(&Store::open()?, q.name.trim())?;
    let repo = local::github::available_project_repo_name(&candidate)
        .await
        .map_err(bad_request)?;
    Ok(Json(json!({ "repo": repo })))
}

#[derive(Deserialize)]
struct RepoAccessQuery {
    owner: String,
    repo: String,
}

async fn github_repo_access(Query(q): Query<RepoAccessQuery>) -> ApiResult {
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
async fn open_project(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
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
struct UpdateProjectReq {
    name: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    run_command: Option<Option<String>>,
}

async fn update_project(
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
struct DeleteProjectQuery {
    #[serde(default)]
    delete_folder: bool,
}

/// Delete a project and everything hanging off it. Refuses while runs are in
/// flight (deleting their rows would strand the supervisor mid-job) — but
/// requests their cancellation, so a retry shortly after goes through. The
/// registered repository folder is kept unless explicitly moved to recovery.
async fn delete_project(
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
        state.chat.codex.kill_session(&session.id).await;
        state.chat.claude.forget_session(&session.id).await;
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

async fn list_experiments(Path(id): Path<String>) -> ApiResult {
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
struct ArchiveExperimentRequest {
    direction: String,
    archived: bool,
}

async fn set_experiment_archive(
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

async fn list_project_runs(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let runs: Vec<ApiRun> = store
            .list_runs_by_project(&id)?
            .iter()
            .map(ApiRun::from)
            .collect();
        Ok(Json(json!({ "runs": runs })))
    })
    .await
}

async fn compute_backends() -> Json<Value> {
    Json(json!({ "backends": crate::compute::capabilities() }))
}

/// Dashboard requests omit `chat_session_id`; forwarded agent CLI requests use
/// it only for run attribution and wakeups.
#[derive(Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct CreateRunReq {
    invocation_context: Option<String>,
    #[serde(default)]
    telemetry_suppressed: bool,
    experiment_id: String,
    backend: Option<String>,
    cpus: Option<u32>,
    mem: Option<String>,
    flavor: Option<String>,
    host: Option<String>,
    container: Option<String>,
    #[serde(default)]
    no_container: bool,
    manifest: Option<String>,
    image: Option<String>,
    timeout: Option<String>,
    org: Option<String>,
    provider: Option<String>,
    disk: Option<i64>,
    #[serde(default)]
    force: bool,
    chat_session_id: Option<String>,
    agent_origin: Option<String>,
    /// Absent from dashboard callers; checked against orx up's own config dir.
    caller_config_dir: Option<std::path::PathBuf>,
}

impl CreateRunReq {
    fn from_run_args(args: &crate::ExpRunArgs) -> Result<Self> {
        Ok(Self {
            telemetry_suppressed: args.telemetry_suppressed
                || !crate::telemetry::accounting_reports_enabled(),
            invocation_context: args
                .invocation_identity()?
                .map(|identity| serde_json::to_string(&identity))
                .transpose()?,
            experiment_id: args.exp_id.clone(),
            backend: args.backend.clone(),
            cpus: args.cpus,
            mem: args.mem.clone(),
            flavor: args.flavor.clone(),
            host: args.host.clone(),
            container: args.container.clone(),
            no_container: args.no_container,
            manifest: args.manifest.clone(),
            image: args.image.clone(),
            timeout: args.timeout.clone(),
            org: args.org.clone(),
            provider: args.provider.clone(),
            disk: args.disk,
            force: args.force,
            chat_session_id: args.launching_chat_session(),
            agent_origin: args.agent_origin.clone(),
            caller_config_dir: Some(absolute_config_dir()),
        })
    }

    fn into_run_args(self) -> crate::ExpRunArgs {
        let mut backend = self.backend;
        let mut flavor = self.flavor;
        local::apply_compute_default(&mut backend, &mut flavor);
        crate::ExpRunArgs {
            invocation_context: self.invocation_context,
            telemetry_suppressed: self.telemetry_suppressed,
            exp_id: self.experiment_id,
            disk: self.disk,
            provider: self.provider,
            backend: Some(backend.unwrap_or_else(|| "local".to_string())),
            flavor,
            org: self.org,
            host: self.host,
            container: self.container,
            no_container: self.no_container,
            manifest: self.manifest,
            image: self.image,
            timeout: self.timeout,
            cpus: self.cpus,
            mem: self.mem,
            force: self.force,
            chat_session_id: self.chat_session_id,
            agent_origin: self.agent_origin,
            forwarded: true,
        }
    }
}

#[derive(Deserialize)]
struct CreateRunResponse {
    run: ApiRun,
}

pub(crate) struct RunLaunchSummary {
    pub run_id: String,
    pub experiment_id: String,
    pub job_id: Option<String>,
    pub slurm_resources: Option<String>,
}

async fn decode_local_response<T: serde::de::DeserializeOwned>(
    response: reqwest::Response,
    action: &str,
) -> Result<T> {
    let status = response.status();
    let body = response
        .bytes()
        .await
        .map_err(|error| anyhow!("orx up {action} response failed: {error}"))?;
    if !status.is_success() {
        let detail = serde_json::from_slice::<Value>(&body)
            .ok()
            .and_then(|value| {
                value
                    .get("error")
                    .and_then(Value::as_str)
                    .map(|error| error.trim().to_string())
            })
            .unwrap_or_else(|| String::from_utf8_lossy(&body).trim().to_string());
        if detail.is_empty() {
            return Err(anyhow!("orx up could not {action}: HTTP {status}"));
        }
        if status.is_client_error() {
            return Err(anyhow!("{detail}"));
        }
        return Err(anyhow!("orx up could not {action}: {detail}"));
    }
    serde_json::from_slice(&body)
        .map_err(|error| anyhow!("orx up returned an invalid {action} response: {error}"))
}

fn local_client() -> Result<reqwest::Client> {
    crate::net::loopback_client()
        .connect_timeout(Duration::from_secs(3))
        .build()
        .map_err(|error| anyhow!("Could not create the orx up client: {error}"))
}

fn authenticate_up_request(builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    match std::env::var(local::chat::UP_AUTH_TOKEN_ENV)
        .ok()
        .filter(|token| !token.is_empty())
        .or_else(|| local::chat::up_auth_token().map(str::to_string))
    {
        Some(token) => builder.bearer_auth(token),
        None => builder,
    }
}

pub(crate) async fn submit_run_via_up(
    port: u16,
    args: &crate::ExpRunArgs,
) -> Result<RunLaunchSummary> {
    let request = CreateRunReq::from_run_args(args)?;
    let response =
        authenticate_up_request(local_client()?.post(format!("http://127.0.0.1:{port}/api/runs")))
            .json(&request)
            .send()
            .await
            .map_err(|error| anyhow!("Could not reach the trusted orx up process: {error}"))?;
    let response: CreateRunResponse = decode_local_response(response, "start the run").await?;
    let job_id = response
        .run
        .backend
        .as_ref()
        .and_then(|backend| backend.get("jobId"))
        .and_then(Value::as_str)
        .map(str::to_string);
    let slurm_resources = response
        .run
        .backend
        .and_then(|backend| serde_json::from_value(backend).ok())
        .and_then(|backend| local::slurm::requested_resources(&backend));
    Ok(RunLaunchSummary {
        run_id: response.run.id,
        experiment_id: args.exp_id.clone(),
        job_id,
        slurm_resources,
    })
}

pub(crate) async fn chat_request_via_up(
    port: u16,
    method: reqwest::Method,
    path: &str,
    body: &Value,
) -> Result<Value> {
    let response = authenticate_up_request(
        local_client()?.request(method, format!("http://127.0.0.1:{port}{path}")),
    )
    .json(body)
    .send()
    .await
    .map_err(|error| anyhow!("Could not reach the trusted OpenResearch server: {error}"))?;
    decode_local_response(response, "submit the chat request").await
}

#[derive(Debug, Deserialize)]
pub(crate) struct HarnessInstall {
    pub name: String,
    pub installed: bool,
}

/// `orx up`'s install evidence for `harness`, from its own PATH rather than the caller's.
pub(crate) async fn harness_install_via_up(port: u16, harness: &str) -> Result<HarnessInstall> {
    let response = authenticate_up_request(local_client()?.get(format!(
        "http://127.0.0.1:{port}/api/harnesses/{harness}/snapshot"
    )))
    .timeout(Duration::from_secs(10))
    .send()
    .await
    .map_err(|error| anyhow!("Could not reach the trusted orx up process: {error}"))?;
    decode_local_response(response, "check the harness").await
}

pub(crate) async fn cancel_run_via_up(port: u16, run_id: &str) -> Result<()> {
    let response = authenticate_up_request(
        local_client()?
            .post(format!("http://127.0.0.1:{port}/api/runs/{run_id}/cancel"))
            .json(&CancelRunReq {
                chat_session_id: local::chat::launching_chat_session(),
            }),
    )
    .send()
    .await
    .map_err(|error| anyhow!("Could not reach the trusted orx up process: {error}"))?;
    let _: Value = decode_local_response(response, "cancel the run").await?;
    Ok(())
}

/// Launching with orx up's settings after the caller checked its own would
/// submit to a different cluster or namespace than the one the caller tested.
/// A relative `XDG_CONFIG_HOME` names a different dir in each process's working directory.
fn absolute_config_dir() -> std::path::PathBuf {
    let dir = crate::config::config_dir();
    std::path::absolute(&dir).unwrap_or(dir)
}

fn require_caller_config_dir(
    caller: Option<&std::path::Path>,
    own: &std::path::Path,
) -> Result<()> {
    let Some(caller) = caller else {
        return Ok(());
    };
    let same = caller == own
        || crate::paths::canonicalize(caller)
            .ok()
            .zip(crate::paths::canonicalize(own).ok())
            .is_some_and(|(a, b)| a == b);
    if same {
        return Ok(());
    }
    let base = own.parent().unwrap_or(own);
    Err(anyhow!(
        "This command uses the compute settings in {}, but orx up launches runs with \
         the settings in {}. Set XDG_CONFIG_HOME to {} and re-run, or restart orx up \
         from this environment.",
        caller.display(),
        own.display(),
        base.display()
    ))
}

async fn create_run(State(state): State<AppState>, Json(req): Json<CreateRunReq>) -> ApiResult {
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    require_caller_config_dir(req.caller_config_dir.as_deref(), &absolute_config_dir())
        .map_err(bad_request)?;
    let store = Store::open()?;
    let experiment = store
        .get_local_experiment(&req.experiment_id)?
        .ok_or_else(|| not_found("experiment"))?;
    let _admission = state
        .project_lifecycle
        .admit(&experiment.project_id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    // Dashboard callers may omit compute options; forwarded CLI requests arrive resolved.
    let args = req.into_run_args();
    crate::compute::validate_run_args(&args).map_err(bad_request)?;
    let run = crate::compute::submit(&args).await.map_err(bad_request)?;
    Ok(Json(json!({ "run": ApiRun::from(&run) })))
}

fn backend_for_run(
    run: &StoredRun,
) -> std::result::Result<Box<dyn crate::compute::ComputeBackend>, ApiError> {
    let descriptor =
        crate::jobs::BackendDescriptor::parse(&run.backend_json).map_err(bad_request)?;
    let id = descriptor
        .kind
        .strip_suffix("_job")
        .unwrap_or(&descriptor.kind);
    let id = if id == "k8s" { "k8s" } else { id };
    crate::compute::backend(id).map_err(bad_request)
}

async fn get_run(Path(id): Path<String>) -> ApiResult {
    let run = Store::open()?
        .get_run(&id)?
        .ok_or_else(|| not_found("run"))?;
    let backend = backend_for_run(&run)?;
    let run = backend.status(&run).await.map_err(bad_request)?;
    if is_terminal(&run.status) {
        backend.cleanup(&run).await.map_err(bad_request)?;
    }
    Ok(Json(json!({ "run": ApiRun::from(&run) })))
}

/// Newest-first cap for the cross-project instances list. Generous: the store
/// is a local single-user SQLite db, so this only bounds pathological history.
const INSTANCES_LIMIT: usize = 500;

/// Every run across all projects (running first on the client), each tagged
/// with its owning project's name — the "instances" view of compute the agents
/// have spun up (Modal / HF / SSH / K8s), regardless of which project launched
/// it. Includes finished runs as history; the client surfaces live ones first.
async fn list_instances() -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let names: HashMap<String, String> = store
            .list_local_projects()?
            .into_iter()
            .map(|p| (p.id, p.name))
            .collect();
        let mut instances: Vec<Value> = Vec::new();
        for run in store.list_runs(INSTANCES_LIMIT)? {
            // ApiRun is a plain serializable struct, so this can't realistically
            // fail; propagate rather than emit a malformed row if it ever does.
            let mut value = serde_json::to_value(ApiRun::from(&run))
                .map_err(|e| anyhow!("serialize run {}: {e}", run.id))?;
            if let (Some(obj), Some(name)) = (value.as_object_mut(), names.get(&run.project_id)) {
                obj.insert("projectName".into(), json!(name));
            }
            instances.push(value);
        }
        Ok(Json(json!({ "instances": instances })))
    })
    .await
}

/// Sent by `orx exp cancel`; the dashboard and older CLIs post no body.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct CancelRunReq {
    chat_session_id: Option<String>,
}

async fn cancel_run(
    State(state): State<AppState>,
    Path(id): Path<String>,
    req: Option<Json<CancelRunReq>>,
) -> ApiResult {
    reject_if_moving(&state)?;
    let store = Store::open()?;
    let run = local::local_run(&store, &id)?.ok_or_else(|| not_found("run"))?;
    // A terminal run must not gain a stale cancel_requested flag.
    if is_terminal(&run.status) {
        return Ok(Json(json!({ "ok": true, "alreadyTerminal": true })));
    }
    let reason = match req {
        Some(Json(req)) => crate::commands::exp::exp_cancel_reason(req.chat_session_id.as_deref()),
        None => "Cancel requested through orx up (dashboard or an older orx CLI).".into(),
    };
    let backend = backend_for_run(&run)?;
    backend.cancel(&run, &reason).await.map_err(bad_request)?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
struct LogsQuery {
    cursor: Option<u64>,
}

async fn run_logs(Path(id): Path<String>, Query(q): Query<LogsQuery>) -> ApiResult {
    let run = Store::open()?
        .get_run(&id)?
        .ok_or_else(|| not_found("run"))?;
    let batch = backend_for_run(&run)?
        .logs(&run, crate::compute::LogCursor(q.cursor.unwrap_or(0)))
        .await
        .map_err(bad_request)?;
    Ok(Json(json!(batch)))
}

#[derive(Deserialize)]
struct LogQuery {
    offset: Option<u64>,
}

async fn run_log(Path(id): Path<String>, Query(q): Query<LogQuery>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        store.get_run(&id)?.ok_or_else(|| not_found("run"))?;
        let offset = q.offset.unwrap_or(0);
        let chunk = read_log_from(&id, offset, 4_000_000);
        let next_offset = offset + chunk.len() as u64;
        Ok(Json(json!({
            "dataBase64": base64::engine::general_purpose::STANDARD.encode(&chunk),
            "nextOffset": next_offset,
            "eof": next_offset >= log_size(&id),
        })))
    })
    .await
}

// --- diffs ------------------------------------------------------------------
//
// Same payload shape as the OpenResearch api diff endpoints:
// `{diff, truncated, bytesRead, byteLimit}` with the raw unified-diff text.
// All of these shell out to git against the project's local clone, so they
// run on the blocking pool.

fn diff_json(d: local::git::DiffPayload) -> Value {
    json!({
        "diff": d.diff,
        "truncated": d.truncated,
        "bytesRead": d.bytes_read,
        "byteLimit": local::git::MAX_DIFF_BYTES,
    })
}

use crate::local::blocking::run as blocking_task;

/// Off-worker helper for synchronous API handlers.
async fn blocking_api<F>(f: F) -> ApiResult
where
    F: FnOnce() -> std::result::Result<Json<Value>, ApiError> + Send + 'static,
{
    blocking_task(f).await.map_err(ApiError::from)?
}

/// Cumulative diff of a run's commit vs its experiment's parent branch. A root
/// experiment on a distinct branch compares against the project's baseline.
async fn run_diff(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let run = store.get_run(&id)?.ok_or_else(|| not_found("run"))?;
        let sha = run
            .commit_sha
            .clone()
            .ok_or_else(|| bad_request("run has no commit to diff"))?;
        let exp = store
            .get_local_experiment(&run.experiment_id)?
            .ok_or_else(|| not_found("experiment"))?;
        let project = store
            .get_local_project(&exp.project_id)?
            .ok_or_else(|| not_found("project"))?;
        let base = match exp.parent_experiment_id {
            Some(parent_id) => {
                store
                    .get_local_experiment(&parent_id)?
                    .ok_or_else(|| not_found("parent experiment"))?
                    .branch_name
            }
            None => project.baseline_branch.clone(),
        };
        let repo = std::path::Path::new(&project.repo_path);
        let payload = local::git::diff_range(repo, &base, &sha)?;
        Ok(Json(diff_json(payload)))
    })
    .await
}

/// Cumulative committed diff of an experiment branch vs its parent branch.
async fn experiment_diff(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let exp = store
            .get_local_experiment(&id)?
            .ok_or_else(|| not_found("experiment"))?;
        let project = store
            .get_local_project(&exp.project_id)?
            .ok_or_else(|| not_found("project"))?;
        let base = match &exp.parent_experiment_id {
            Some(parent_id) => {
                store
                    .get_local_experiment(parent_id)?
                    .ok_or_else(|| not_found("parent experiment"))?
                    .branch_name
            }
            None => project.baseline_branch.clone(),
        };
        let repo = std::path::Path::new(&project.repo_path);
        Ok(Json(diff_json(local::git::diff_range(
            repo,
            &base,
            &exp.branch_name,
        )?)))
    })
    .await
}

/// Commits on the experiment branch: child experiments list `parent..branch`,
/// the baseline lists the branch's recent history.
async fn experiment_commits(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let exp = store
            .get_local_experiment(&id)?
            .ok_or_else(|| not_found("experiment"))?;
        let project = store
            .get_local_project(&exp.project_id)?
            .ok_or_else(|| not_found("project"))?;
        let repo = std::path::Path::new(&project.repo_path);
        let commits = match &exp.parent_experiment_id {
            Some(pid) => {
                let parent = store
                    .get_local_experiment(pid)?
                    .ok_or_else(|| not_found("parent experiment"))?;
                local::git::list_commits_between(repo, &parent.branch_name, &exp.branch_name, 100)?
            }
            None if exp.branch_name != project.baseline_branch => local::git::list_commits_between(
                repo,
                &project.baseline_branch,
                &exp.branch_name,
                100,
            )?,
            None => local::git::list_commits(repo, &exp.branch_name, 25)?,
        };
        let commits: Vec<Value> = commits
            .iter()
            .map(|c| json!({ "sha": c.sha, "subject": c.subject, "committedAt": c.committed_at }))
            .collect();
        Ok(Json(json!({ "commits": commits })))
    })
    .await
}

async fn experiment_commit_diff(Path((id, sha)): Path<(String, String)>) -> ApiResult {
    if !sha.chars().all(|c| c.is_ascii_hexdigit()) || sha.len() < 7 || sha.len() > 64 {
        return Err(bad_request("invalid commit sha"));
    }
    blocking_api(move || {
        let store = Store::open()?;
        let exp = store
            .get_local_experiment(&id)?
            .ok_or_else(|| not_found("experiment"))?;
        let project = store
            .get_local_project(&exp.project_id)?
            .ok_or_else(|| not_found("project"))?;
        let repo = std::path::Path::new(&project.repo_path);
        let payload = local::git::commit_diff(repo, &sha)?;
        Ok(Json(diff_json(payload)))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrewarmStarterPromptsReq {
    name: String,
    paper_id: Option<String>,
    /// An existing folder the project will be created from.
    path: Option<String>,
    locale: Option<String>,
    starter_agent: Option<local::starter::Agent>,
}

/// Start generating starter prompts for a project the user is still naming in
/// the new-project form, so they are cached before the project exists.
async fn prewarm_starter_prompts(Json(req): Json<PrewarmStarterPromptsReq>) -> ApiResult {
    blocking_api(move || {
        let name = req.name.trim().to_string();
        if name.is_empty() {
            return Err(bad_request("name is required"));
        }
        let paper_id = req
            .paper_id
            .as_deref()
            .map(super::paper::parse_paper_id)
            .filter(|id| !id.is_empty());
        let path = req
            .path
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty());
        local::starter::prewarm(
            name,
            paper_id,
            path,
            req.locale.unwrap_or_else(|| "en".to_string()),
            req.starter_agent,
        );
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

#[derive(Deserialize)]
struct StarterPromptsQuery {
    /// Chat harness whose one-shot child writes the prompts; the composer's
    /// current pick. Unknown or missing = no prompts.
    harness: Option<String>,
    /// The composer's model, so the child runs on what the chat will use.
    model: Option<String>,
    /// UI locale the prompts are written in.
    locale: Option<String>,
}

/// Four starter prompts for the empty chat, written by a model that has read
/// the project (paper, README, code). Slow on a cache miss — one headless
/// model call — so the UI shows a placeholder while it waits. A blank project
/// with no profile to tailor to, or whose tailored prompts fail, is flagged so
/// the UI shows its pre-written prompts.
async fn project_starter_prompts(
    Path(id): Path<String>,
    Query(q): Query<StarterPromptsQuery>,
) -> ApiResult {
    let (project, experiment_count) = tokio::task::spawn_blocking(move || {
        let store = Store::open()?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let experiment_count = store.list_experiments_by_project(&project.id)?.len();
        Ok::<_, ApiError>((project, experiment_count))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("starter task failed: {e}")))??;
    let harness = q
        .harness
        .as_deref()
        .map(str::trim)
        .filter(|h| local::harness::is_chat_harness(h));
    // Past "getting started" or no chat harness named: nothing to offer
    // (empty), as opposed to a harness that could not answer (null).
    let Some(harness) = harness.filter(|_| experiment_count == 0) else {
        return Ok(Json(json!({ "prompts": [], "blank": false })));
    };
    let locale = q.locale.as_deref().unwrap_or("en");
    let agent = local::starter::Agent {
        harness: harness.to_string(),
        model: q
            .model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .map(String::from),
    };
    let (prompts, blank) = match local::starter::prompts(&project, &agent, locale).await {
        local::starter::Starter::Blank => (Some(Vec::new()), true),
        local::starter::Starter::Generated(prompts) => (prompts, false),
    };
    Ok(Json(json!({ "prompts": prompts, "blank": blank })))
}

/// Live uncommitted changes in the project's clone (the agent's working
/// tree), mapped back to the experiment whose branch is checked out.
async fn project_working_tree(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let project = store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        let repo = std::path::Path::new(&project.repo_path);
        let (branch, payload) = local::git::working_tree_diff(repo)?;
        let experiment_id = match &branch {
            Some(b) => store
                .list_experiments_by_project(&project.id)?
                .into_iter()
                .find(|e| &e.branch_name == b)
                .map(|e| e.id),
            None => None,
        };
        Ok(Json(json!({
            "branch": branch,
            "experimentId": experiment_id,
            "diff": payload.diff,
            "truncated": payload.truncated,
        })))
    })
    .await
}

/// Live view of one chat session's private worktree — what the agent has
/// changed, before any run exists. Unlike `project_working_tree` (clone-scoped,
/// diffed against HEAD), the session worktree starts detached on the baseline
/// tip and the agent commits to experiment branches, so "what it changed" is
/// the working tree diffed against the merge-base of the baseline and HEAD; a
/// bare HEAD diff would hide every committed edit. Read-only throughout: no
/// index-touching (`git add -N`) that would mutate the agent's checkout.
///
/// A never-started session (worktree is lazy) or a pruned worktree degrades to
/// `resolve_checkout_root`'s clone fallback; we report `{ exists: false }`
/// rather than pass off the clone's contents as the session's work.
async fn session_worktree(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        let session = store
            .get_chat_session(&id)?
            .ok_or_else(|| not_found("chat session"))?;
        let project = store
            .get_local_project(&session.project_id)?
            .ok_or_else(|| not_found("project"))?;
        let (root, root_kind) = resolve_checkout_root(&store, &project, Some(&id))?;
        if root_kind != "worktree" {
            return Ok(Json(json!({ "exists": false })));
        }
        let branch = local::git::current_branch(&root);
        // Diff against the merge-base of the baseline tip and HEAD — the fork
        // point of the agent's work. Every step that can't resolve (unrelated
        // histories, unborn HEAD) falls back to HEAD, so
        // the diff degrades to "uncommitted only" rather than erroring.
        let baseline = &project.baseline_branch;
        let base =
            local::git::merge_base(&root, baseline, "HEAD")?.unwrap_or_else(|| "HEAD".to_string());
        let files = local::git::changed_files(&root, &base)?;
        let payload = local::git::working_tree_diff_against(&root, Some(&base))?;
        Ok(Json(json!({
            "exists": true,
            "branch": branch,
            "baselineBranch": baseline,
            "baseSha": base,
            "files": files,
            "diff": diff_json(payload),
        })))
    })
    .await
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

// --- env var settings -------------------------------------------------------

/// Everything in `~/.openresearch/env`, values masked. `inProcessEnv` flags
/// keys that are also set in orx up's own environment (which wins at runtime).
fn env_settings_json() -> Value {
    let vars: Vec<Value> = crate::config::list_synced_env()
        .iter()
        .map(|(key, value)| {
            json!({
                "key": key,
                "maskedValue": mask_token(value),
                "inProcessEnv": std::env::var_os(key).is_some(),
            })
        })
        .collect();
    json!({ "vars": vars })
}

async fn env_settings() -> ApiResult {
    tokio::task::spawn_blocking(|| Ok(Json(env_settings_json())))
        .await
        .map_err(|e| ApiError::from(anyhow!("env task failed: {e}")))?
}

#[derive(Deserialize)]
struct SetEnvVarReq {
    key: String,
    value: String,
}

fn valid_env_key(key: &str) -> bool {
    !key.is_empty()
        && !key.starts_with(|c: char| c.is_ascii_digit())
        && key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

async fn set_env_var(Json(req): Json<SetEnvVarReq>) -> ApiResult {
    let key = req.key.trim().to_string();
    let value = req.value.trim().to_string();
    if !valid_env_key(&key) {
        return Err(bad_request(
            "key must be letters, digits or _, not starting with a digit",
        ));
    }
    if crate::local::shell_env::IMPORTED.contains(&key.as_str()) {
        return Err(bad_request(format!(
            "{key} is reserved by OpenResearch. To change it, set {key} in your shell and restart OpenResearch."
        )));
    }
    if value.is_empty() {
        return Err(bad_request("value is required"));
    }
    tokio::task::spawn_blocking(move || {
        crate::config::write_synced_env_var(&key, &value)?;
        Ok(Json(env_settings_json()))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("env task failed: {e}")))?
}

async fn delete_env_var(Path(key): Path<String>) -> ApiResult {
    if !valid_env_key(&key) {
        return Err(bad_request("invalid key"));
    }
    tokio::task::spawn_blocking(move || {
        crate::config::remove_synced_env_var(&key)?;
        Ok(Json(env_settings_json()))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("env task failed: {e}")))?
}

// --- git settings -----------------------------------------------------------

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

fn git_out(args: &[&str]) -> Option<String> {
    let out = local::git::git_command().args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!s.is_empty()).then_some(s)
}

fn git_settings_json(github_status: local::github::Status) -> Value {
    json!({
        "gitVersion": git_out(&["--version"]),
        "userName": git_out(&["config", "--global", "user.name"]),
        "userEmail": git_out(&["config", "--global", "user.email"]),
        "ghInstalled": github_status.installed,
        "githubAuthenticated": github_status.authenticated,
    })
}

fn project_defaults_json(github_status: local::github::Status) -> Value {
    json!({
        "githubForNewProjects": crate::config::github_for_new_projects(),
        "githubDefaultPromptSeen": crate::config::github_default_prompt_seen(),
        "ghInstalled": github_status.installed,
        "githubAuthenticated": github_status.authenticated,
    })
}

async fn project_defaults() -> ApiResult {
    Ok(Json(project_defaults_json(local::github::status().await)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetProjectDefaultsReq {
    github_for_new_projects: bool,
    #[serde(default)]
    github_default_prompt_seen: Option<bool>,
}

async fn set_project_defaults(Json(req): Json<SetProjectDefaultsReq>) -> ApiResult {
    let github_status = local::github::status().await;
    if req.github_for_new_projects && !github_status.authenticated {
        return Err(bad_request(
            "Connect GitHub before enabling it by default for new projects.",
        ));
    }
    crate::config::set_github_for_new_projects(req.github_for_new_projects)?;
    if let Some(seen) = req.github_default_prompt_seen {
        crate::config::set_github_default_prompt_seen(seen)?;
    }
    Ok(Json(project_defaults_json(github_status)))
}

async fn git_settings() -> ApiResult {
    let github_status = local::github::status().await;
    tokio::task::spawn_blocking(move || Ok(Json(git_settings_json(github_status))))
        .await
        .map_err(|e| ApiError::from(anyhow!("git task failed: {e}")))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetGitSettingsReq {
    user_name: Option<String>,
    user_email: Option<String>,
}

async fn set_git_settings(Json(req): Json<SetGitSettingsReq>) -> ApiResult {
    let name = req.user_name.map(|s| s.trim().to_string());
    let email = req.user_email.map(|s| s.trim().to_string());
    if name.as_deref().is_none_or(str::is_empty) && email.as_deref().is_none_or(str::is_empty) {
        return Err(bad_request(
            "nothing to update: pass userName and/or userEmail",
        ));
    }
    let github_status = local::github::status().await;
    tokio::task::spawn_blocking(move || {
        for (key, value) in [("user.name", name), ("user.email", email)] {
            if let Some(v) = value.filter(|v| !v.is_empty()) {
                let ok = local::git::git_command()
                    .args(["config", "--global", key, &v])
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                if !ok {
                    return Err(bad_request(format!("git config --global {key} failed")));
                }
            }
        }
        Ok(Json(git_settings_json(github_status)))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("git task failed: {e}")))?
}

fn profile_settings_json() -> Value {
    json!(crate::telemetry::load_profile())
}

async fn profile_settings() -> ApiResult {
    tokio::task::spawn_blocking(|| Ok(Json(profile_settings_json())))
        .await
        .map_err(|e| ApiError::from(anyhow!("profile task failed: {e}")))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetProfileReq {
    #[serde(default)]
    research_areas: Vec<String>,
    #[serde(default)]
    other_area: Option<String>,
    #[serde(default)]
    background: Option<String>,
    #[serde(default)]
    papers: Vec<crate::telemetry::ProfilePaper>,
}

fn profile_settings_update(
    req: SetProfileReq,
    current: crate::telemetry::ResearchProfile,
) -> std::result::Result<crate::telemetry::ResearchProfile, ApiError> {
    if req.research_areas.is_empty() {
        Ok(crate::telemetry::ResearchProfile {
            research_areas: current.research_areas,
            other_area: current.other_area,
            background: req.background.filter(|value| !value.trim().is_empty()),
            papers: req.papers,
        })
    } else {
        normalize_research_profile(
            req.research_areas,
            req.other_area,
            req.background,
            req.papers,
        )
    }
}

async fn set_profile_settings(Json(req): Json<SetProfileReq>) -> ApiResult {
    let profile = profile_settings_update(req, crate::telemetry::load_profile())?;
    tokio::task::spawn_blocking(move || {
        crate::telemetry::set_profile(profile)
            .map_err(|e| ApiError::from(anyhow!("could not save profile: {e}")))?;
        Ok(Json(profile_settings_json()))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("profile task failed: {e}")))?
}

async fn ui_state() -> ApiResult {
    tokio::task::spawn_blocking(|| -> Result<Json<Value>> {
        Ok(Json(json!(Store::open()?.ui_state()?)))
    })
    .await
    .map_err(|error| ApiError::from(anyhow!("UI state task failed: {error}")))?
    .map_err(ApiError::from)
}

async fn project_ui_state(Path(id): Path<String>) -> ApiResult {
    tokio::task::spawn_blocking(move || -> ApiResult {
        let store = Store::open()?;
        store
            .get_local_project(&id)?
            .ok_or_else(|| not_found("project"))?;
        Ok(Json(json!(store.project_workspace_state(&id)?)))
    })
    .await
    .map_err(|error| ApiError::from(anyhow!("workspace task failed: {error}")))?
}

async fn set_project_ui_state(
    Path(id): Path<String>,
    Json(workspace): Json<WorkspaceState>,
) -> ApiResult {
    workspace.validate().map_err(bad_request)?;
    tokio::task::spawn_blocking(move || -> ApiResult {
        if !Store::open()?.set_project_workspace_state(&id, &workspace)? {
            return Err(not_found("project"));
        }
        Ok(Json(json!(workspace)))
    })
    .await
    .map_err(|error| ApiError::from(anyhow!("workspace task failed: {error}")))?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SetUiStateReq {
    #[serde(default)]
    tour_completed: Option<bool>,
    #[serde(default)]
    preferred_agent: Option<StoredAgentSelectionReq>,
    workspace: Option<GlobalWorkspaceState>,
    preferred_autonomy: Option<Autonomy>,
    /// `provider/model`, or empty for the chat's own.
    opencode_review_model: Option<String>,
    /// `provider/model` for one-sentence drafts, or empty for the chat's own.
    draft_model: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredAgentSelectionReq {
    harness: String,
    model: Option<String>,
    service_tier: Option<String>,
    permission_mode: Option<String>,
    reasoning_level: Option<String>,
}

async fn set_ui_state(Json(mut req): Json<SetUiStateReq>) -> ApiResult {
    if let Some(workspace) = &req.workspace {
        workspace.validate().map_err(bad_request)?;
    }
    let review_model = validated_model_ref(
        req.opencode_review_model.take(),
        "The Auto reviewer must be a model in provider/model form",
    )?;
    let draft_model = validated_model_ref(
        req.draft_model.take(),
        "The draft model must be a model in provider/model form",
    )?;
    tokio::task::spawn_blocking(move || -> Result<Json<Value>> {
        let store = Store::open()?;
        let selection = req
            .preferred_agent
            .map(|selection| {
                if !local::harness::is_chat_harness(&selection.harness) {
                    return Err(anyhow!("unknown harness: {}", selection.harness));
                }
                let nonempty = |value: Option<String>| value.filter(|item| !item.trim().is_empty());
                let permission_mode = nonempty(selection.permission_mode);
                let service_tier = nonempty(selection.service_tier);
                if permission_mode.as_deref().is_some_and(|mode| {
                    local::harness::permission_mode_for(&selection.harness, mode).is_none()
                }) {
                    return Err(anyhow!("invalid permission mode for selected harness"));
                }
                if service_tier.as_deref().is_some_and(|tier| {
                    local::harness::service_tier_for(&selection.harness, tier).is_none()
                }) {
                    return Err(anyhow!("invalid speed for selected harness"));
                }
                Ok(StoredAgentSelection {
                    harness: selection.harness.clone(),
                    model: nonempty(selection.model),
                    service_tier,
                    permission_mode: preferred_permission_mode(&selection.harness, permission_mode),
                    reasoning_level: nonempty(selection.reasoning_level),
                })
            })
            .transpose()?;
        if let Some(completed) = req.tour_completed {
            store.set_tour_completed(completed)?;
        }
        if let Some(selection) = selection {
            store.set_preferred_agent(&selection)?;
        }
        if let Some(autonomy) = req.preferred_autonomy {
            store.set_preferred_autonomy(autonomy)?;
        }
        if let Some(workspace) = req.workspace {
            store.set_global_workspace_state(&workspace)?;
        }
        if let Some(model) = review_model {
            store.set_opencode_review_model((!model.is_empty()).then_some(model.as_str()))?;
        }
        if let Some(model) = draft_model {
            store.set_draft_model((!model.is_empty()).then_some(model.as_str()))?;
        }
        Ok(Json(json!(store.ui_state()?)))
    })
    .await
    .map_err(|error| ApiError::from(anyhow!("UI state task failed: {error}")))?
    .map_err(bad_request)
}

/// A `provider/model` preference, trimmed; empty means "inherit the chat's own".
fn validated_model_ref(
    value: Option<String>,
    message: &str,
) -> std::result::Result<Option<String>, ApiError> {
    let model = value.map(|model| model.trim().to_owned());
    if model.as_deref().is_some_and(|model| {
        !model.is_empty()
            && (model.len() > 200
                || model
                    .split_once('/')
                    .is_none_or(|(provider, id)| provider.is_empty() || id.is_empty()))
    }) {
        return Err(bad_request(message));
    }
    Ok(model)
}

/// The lit-source toggles as booleans (enabled = not in the disabled set).
fn lit_sources_json() -> Value {
    let disabled = crate::config::disabled_lit_sources();
    let enabled = |name: &str| !disabled.iter().any(|d| d == name);
    json!({
        "alphaxiv": enabled(crate::LitSource::Alphaxiv.as_str()),
        "openalex": enabled(crate::LitSource::Openalex.as_str()),
        "biorxiv": enabled(crate::LitSource::Biorxiv.as_str()),
        "pubmed": enabled(crate::LitSource::Pubmed.as_str()),
    })
}

async fn lit_sources_settings() -> ApiResult {
    tokio::task::spawn_blocking(|| Ok(Json(lit_sources_json())))
        .await
        .map_err(|e| ApiError::from(anyhow!("lit-sources task failed: {e}")))?
}

#[derive(Deserialize)]
struct SetLitSourcesReq {
    alphaxiv: bool,
    openalex: bool,
    biorxiv: bool,
    pubmed: bool,
}

async fn set_lit_sources_settings(Json(req): Json<SetLitSourcesReq>) -> ApiResult {
    tokio::task::spawn_blocking(move || {
        let mut disabled = Vec::new();
        for (enabled, source) in [
            (req.alphaxiv, crate::LitSource::Alphaxiv),
            (req.openalex, crate::LitSource::Openalex),
            (req.biorxiv, crate::LitSource::Biorxiv),
            (req.pubmed, crate::LitSource::Pubmed),
        ] {
            if !enabled {
                disabled.push(source.as_str().to_string());
            }
        }
        crate::telemetry::set_disabled_lit_sources(disabled)
            .map_err(|e| ApiError::from(anyhow!("could not save literature sources: {e}")))?;
        Ok(Json(lit_sources_json()))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("lit-sources task failed: {e}")))?
}

async fn local_runtime() -> Json<Value> {
    let account_url =
        std::env::var("ORX_ACCOUNT_URL").unwrap_or_else(|_| "http://localhost:5300".to_string());
    Json(json!({
        "kind": "local",
        "version": env!("CARGO_PKG_VERSION"),
        "accountUrl": account_url,
    }))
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
