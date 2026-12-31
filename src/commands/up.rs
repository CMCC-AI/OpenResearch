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

mod assets;
mod background;
mod chat;
pub(crate) mod compute_settings;
mod data_dir;
mod event_stream;
mod extractions;
mod files;
mod guards;
mod harness_setup;
mod harnesses;
mod local_service;
mod materials;
mod mcp;
mod message_delta;
mod metabolomics;
mod onboarding;
mod overleaf;
pub(crate) mod paper_intel;
mod paper_library;
mod papers;
mod projects;
mod radar;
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
use harnesses::{
    harnesses_payload, list_harnesses, payload_is_provisional, publish_harness, HarnessQuery,
};
#[cfg(test)]
use papers::{deep_literature_origin, validate_literature_query, DeepLiteraturePage};
mod research;
pub(crate) use assets::spa;
pub(crate) use background::track_active;
#[cfg(test)]
use background::ACTIVE;
use background::{
    adopt_orphaned_runs, agent_status, begin_restart, spawn_agent_preflight,
    spawn_background_tasks, spawn_restart_when_idle, Active, DRAINING,
};
use guards::{
    bad_request, coded_error_response, enforce_hosted_mode, hosted_mode_enabled, not_found,
    reject_if_moving, reject_if_stopping, require_remote_auth, ApiError, ApiResult,
};
#[cfg(test)]
use guards::{is_hosted_mode_blocked_path, is_remote_callback_route, remote_route_forbidden};
use onboarding::{
    complete_onboarding, health, normalize_research_profile, preferred_permission_mode,
};
use projects::project_json;
#[cfg(test)]
use projects::{project_json_with_artifacts_dir, project_path_status, ProjectPathStatusQ};
use runs::ApiRun;
#[cfg(test)]
use runs::{absolute_config_dir, decode_local_response, require_caller_config_dir, CreateRunReq};
pub(crate) use runs::{
    cancel_run_via_up, chat_request_via_up, harness_install_via_up, metabolomics_request_via_up,
    submit_run_via_up, HarnessInstall,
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
    let store_pool = crate::store::StorePool::new();
    let _pool_guard = crate::store::install_process_pool(store_pool.clone());
    // Open early so the schema exists before any request or agent spawn.
    {
        let store = store_pool.open()?;
        local::chat::reconcile_unfinished_turns(&store)?;
        for run in store.list_active_runs()? {
            if store.get_local_experiment(&run.experiment_id)?.is_some() {
                if let Err(err) = crate::commands::exp::spawn_detached_supervise(&run.id) {
                    eprintln!("could not recover supervisor for run {}: {err}", run.id);
                }
            }
        }
    }

    tokio::spawn(async {
        loop {
            let result = tokio::task::spawn_blocking(|| -> crate::error::Result<()> {
                local::paper_cache::maintain()?;
                Store::open()?.expire_paper_links(crate::store::now_ms() - 7 * 86_400_000)
            })
            .await;
            if let Ok(Err(e)) = result {
                eprintln!("[paper-cache] maintenance: {e}");
            }
            tokio::time::sleep(std::time::Duration::from_secs(86_400)).await;
        }
    });

    // Harnesses spawn lazily on the first message to one of their sessions;
    // no eager agent bring-up. (--no-agent is now a no-op kept for compat.)
    let agent = Arc::new(AgentHost::new(args.model.clone()));
    agent.start_reaper();
    let remote_instance_id = persistent_host.then(|| uuid::Uuid::new_v4().to_string());
    let stopping = Arc::new(AtomicBool::new(false));
    let data_dir_move_in_progress = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let data_dir_gate = Arc::new(tokio::sync::Mutex::new(()));
    let radar = Arc::new(radar::RadarManager::new(
        data_dir_move_in_progress.clone(),
        data_dir_gate.clone(),
    ));
    let chat = Arc::new(ChatHost::new(agent.clone()));
    let metabolomics_jobs = local::metabolomics_jobs::MetabolomicsJobManager::new();
    metabolomics_jobs.reconcile_on_startup(chat.clone());
    let event_hub = event_stream::EventHub::new(store_pool.clone());
    event_hub.clone().spawn_poller();
    let state = AppState {
        store: store_pool,
        event_hub,
        agent: agent.clone(),
        chat,
        harnesses: Arc::new(tokio::sync::Mutex::new(None)),
        project_lifecycle: Arc::new(ProjectLifecycle::default()),
        project_creation_lock: Arc::new(tokio::sync::Mutex::new(())),
        publication_locks: Arc::new(tokio::sync::Mutex::new(HashMap::new())),
        harness_fill_in_flight: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        data_dir_move_in_progress,
        data_dir_gate,
        radar,
        metabolomics_jobs,
        remote_sessions: crate::commands::up_remote::RemoteSessionManager::new(),
        remote_instance_id: remote_instance_id.clone(),
        stopping: stopping.clone(),
        dashboard_lock: Arc::new(std::sync::Mutex::new(Some(dashboard_lock))),
        restart: Arc::new(tokio::sync::Notify::new()),
        desktop_app: args.desktop_app,
    };
    // Share the bound port with the OpenCode host.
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
    // First launch of a data dir provisions the metabolism example pack (six
    // agents + skills) so the library page's example workflow resolves out of
    // the box. Runs synchronously before axum::serve and before the browser
    // opens: milliseconds of DB/file work once per data dir, and a failure
    // only logs — the next start retries.
    if let Err(err) = local::example_pack::ensure_example_pack() {
        eprintln!("orx up: could not install the example pack: {err}");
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
    spawn_background_tasks(remote_auth.is_none());
    #[cfg(not(test))]
    radar::spawn_radar_scheduler(state.radar.clone(), stopping.clone());
    if !persistent_host && !args.desktop_app {
        spawn_restart_when_idle(state.clone());
    }
    if args.desktop_app {
        let chat = state.chat.clone();
        let stopping = state.stopping.clone();
        tokio::spawn(async move {
            loop {
                if stopping.load(Ordering::Relaxed) {
                    break;
                }
                let count = chat.busy_sessions().await.len();
                crate::desktop_prefs::set_active_tasks_count(count);
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
        });
    }
    let live_events = state.chat.clone();
    local::overleaf_live::set_event_sink(Box::new(move |name, data| {
        live_events.emit_event(name, data)
    }));

    let app = router(state.clone(), remote_auth.clone());
    if !hosted_mode_enabled() {
        let _ = local::discovery::write_runtime_manifest(actual_port);
    }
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
            let download_url = crate::updates::desktop_app_download_url();
            if !download_url.is_empty() {
                eprintln!(
                    "orx up: the MobileSci desktop app opens these same projects: {download_url}"
                );
            }
        }
        if !args.no_browser {
            browser::open_dashboard(&url);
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
    if let Some(server) = control_server {
        server.shutdown().await;
    }
    if !hosted_mode_enabled() {
        local::discovery::remove_runtime_manifest();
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
    store: Arc<crate::store::StorePool>,
    event_hub: Arc<event_stream::EventHub>,
    agent: Arc<AgentHost>,
    chat: Arc<ChatHost>,
    /// Harness detection cache — detection shells out to CLIs, so it's rate-
    /// limited to once per TTL unless the UI asks for a refresh.
    harnesses: Arc<tokio::sync::Mutex<Option<(std::time::Instant, Value)>>>,
    project_lifecycle: Arc<ProjectLifecycle>,
    project_creation_lock: Arc<tokio::sync::Mutex<()>>,
    publication_locks: Arc<tokio::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>>,
    /// Single-flight guard for the background catalog fill: without it every
    /// expired read would start its own full detection sweep.
    harness_fill_in_flight: Arc<std::sync::atomic::AtomicBool>,
    /// Set while a data-dir move is running. New chat turns and run launches
    /// check it and refuse (409) so nothing starts writing the store mid-move —
    /// closing the window between the move's in-flight check and its completion.
    data_dir_move_in_progress: Arc<std::sync::atomic::AtomicBool>,
    /// Serializes wake-up store writes with a live data-directory move.
    data_dir_gate: Arc<tokio::sync::Mutex<()>>,
    radar: Arc<radar::RadarManager>,
    metabolomics_jobs: local::metabolomics_jobs::MetabolomicsJobManager,
    remote_sessions: crate::commands::up_remote::RemoteSessionManager,
    remote_instance_id: Option<String>,
    stopping: Arc<AtomicBool>,
    dashboard_lock: Arc<std::sync::Mutex<Option<DashboardLock>>>,
    /// Fired by `POST /api/update/restart`; the serve loop relaunches on it.
    restart: Arc<tokio::sync::Notify>,
    /// True when hosted inside the native desktop app window (`orx app` / macOS bundle).
    desktop_app: bool,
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
        .route(
            "/api/papers/discover/stream",
            get(papers::discover_papers_stream_api),
        )
        .route("/api/papers/radar", get(radar::get_radar_feed_api))
        .route(
            "/api/papers/radar/refresh",
            post(radar::refresh_radar_feed_api),
        )
        .route("/api/papers/graph", post(paper_intel::build_graph_api))
        .route(
            "/api/papers/graph/enrich",
            post(paper_intel::enrich_graph_api),
        )
        .route(
            "/api/papers/clusters",
            post(paper_intel::cluster_papers_api),
        )
        .route("/api/papers/snowball", get(paper_intel::snowball_api))
        .route(
            "/api/papers/discover/brief",
            post(paper_intel::discover_brief_stream_api),
        )
        .route(
            "/api/papers/quick-summary",
            post(paper_intel::quick_summary_api),
        )
        .route("/api/papers/batch-tldr", post(paper_intel::batch_tldr_api))
        .route(
            "/api/papers/rewrite-query",
            post(paper_intel::rewrite_query_api),
        )
        .route("/api/papers/compare", post(paper_intel::compare_papers_api))
        .route("/api/papers/resolve", get(papers::resolve_paper_api))
        .route(
            "/api/papers/history",
            get(paper_intel::list_discover_history_api)
                .post(paper_intel::save_discover_history_api)
                .delete(paper_intel::clear_discover_history_api)
                .layer(DefaultBodyLimit::max(4 * 1024 * 1024)),
        )
        .route(
            "/api/papers/history/item",
            get(paper_intel::get_discover_history_item_api)
                .delete(paper_intel::delete_discover_history_item_api),
        )
        .route(
            "/api/extractions",
            post(extractions::create_extraction_api).get(extractions::list_extractions_api),
        )
        .route(
            "/api/extractions/item",
            get(extractions::get_extraction_api).delete(extractions::delete_extraction_api),
        )
        .route(
            "/api/extractions/records",
            get(extractions::list_extraction_records_api),
        )
        .route(
            "/api/extractions/derive",
            post(extractions::derive_columns_api),
        )
        .route(
            "/api/extractions/fulltext-status",
            post(extractions::fulltext_status_api),
        )
        .route(
            "/api/extractions/source",
            get(extractions::record_source_api),
        )
        .route("/api/extractions/export", get(extractions::export_csv_api))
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
            "/api/settings/desktop",
            get(settings::desktop_settings).patch(settings::set_desktop_settings),
        )
        .route(
            "/api/settings/desktop/test-proxy",
            post(settings::test_desktop_proxy),
        )
        .route(
            "/api/settings/desktop/open-dir",
            post(settings::open_desktop_dir),
        )
        .route(
            "/api/settings/profile",
            get(settings::profile_settings).post(settings::set_profile_settings),
        )
        .route("/api/update", get(updates_telemetry::update_status))
        .route("/api/update/check", post(updates_telemetry::check_update))
        .route("/api/update/apply", post(updates_telemetry::apply_update))
        .route(
            "/api/update/open-installer",
            post(updates_telemetry::open_installer),
        )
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
            "/api/settings/locale",
            get(settings::locale_settings).put(settings::set_locale_settings),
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
        .route("/api/settings/local/usage", get(local_machine_usage))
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
        .route(
            "/api/settings/discover-llm",
            get(paper_intel::discover_llm_settings),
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
        .route(
            "/api/platform-gateway",
            get(harnesses::platform_gateway_status).delete(harnesses::disconnect_platform_gateway),
        )
        .route(
            "/api/platform-gateway/connect",
            post(harnesses::connect_platform_gateway),
        )
        .route(
            "/api/platform-gateway/refresh",
            post(harnesses::refresh_platform_gateway),
        )
        .route(
            "/api/platform-gateway/quota",
            get(harnesses::quota_platform_gateway),
        )
        .route(
            "/api/platform-gateway/authorize",
            post(harnesses::authorize_platform_gateway),
        )
        .route(
            "/api/platform-gateway/callback",
            get(harnesses::callback_platform_gateway),
        )
        .route(
            "/api/platform-gateway/account-url",
            axum::routing::put(harnesses::update_platform_account_url),
        )
        .route(
            "/api/platform-gateway/history",
            get(harnesses::platform_gateway_history)
                .post(harnesses::create_platform_gateway_history),
        )
        .route(
            "/api/platform-gateway/history/{id}",
            axum::routing::delete(harnesses::delete_platform_gateway_history),
        )
        .route(
            "/api/platform-gateway/devices",
            get(harnesses::platform_gateway_devices),
        )
        .route(
            "/api/platform-gateway/devices/{id}",
            axum::routing::delete(harnesses::revoke_platform_gateway_device),
        )
        .route(
            "/api/platform-gateway/cases",
            get(harnesses::platform_gateway_cases),
        )
        .route(
            "/api/platform-gateway/cases/{id}",
            get(harnesses::platform_gateway_case_detail),
        )
        .route(
            "/api/platform-gateway/cases/{id}/assets",
            get(harnesses::platform_gateway_case_asset),
        )
        .route(
            "/api/platform-gateway/cases/{id}/files/{file_id}",
            get(harnesses::platform_gateway_case_file),
        )
        .route(
            "/api/platform-gateway/paper-tracking",
            get(harnesses::platform_gateway_paper_tracking_root)
                .post(harnesses::platform_gateway_paper_tracking_root),
        )
        .route(
            "/api/platform-gateway/paper-tracking/{*rest}",
            get(harnesses::platform_gateway_paper_tracking_proxy)
                .post(harnesses::platform_gateway_paper_tracking_proxy)
                .patch(harnesses::platform_gateway_paper_tracking_proxy)
                .delete(harnesses::platform_gateway_paper_tracking_proxy),
        )
        .route(
            "/api/platform-gateway/literature/{*rest}",
            get(harnesses::platform_gateway_literature_proxy)
                .head(harnesses::platform_gateway_literature_proxy)
                .post(harnesses::platform_gateway_literature_proxy)
                .patch(harnesses::platform_gateway_literature_proxy)
                .delete(harnesses::platform_gateway_literature_proxy)
                .layer(axum::extract::DefaultBodyLimit::max(4 * 1024 * 1024)),
        )
        .route(
            "/api/platform-gateway/admin/{*rest}",
            get(harnesses::platform_gateway_admin_proxy)
                .post(harnesses::platform_gateway_admin_proxy)
                .delete(harnesses::platform_gateway_admin_proxy)
                .layer(axum::extract::DefaultBodyLimit::max(64 * 1024 * 1024)),
        )
        .route("/api/local-service/manifest", get(local_service::manifest))
        .route("/api/local-service/scan", post(local_service::rescan))
        .route(
            "/api/local-service/software/{id}",
            axum::routing::put(local_service::set_software),
        )
        .route(
            "/api/local-service/database",
            axum::routing::put(local_service::set_database_dir),
        )
        .route(
            "/api/local-service/roots",
            get(local_service::list_roots).post(local_service::add_root),
        )
        .route(
            "/api/local-service/roots/{id}",
            axum::routing::delete(local_service::remove_root),
        )
        .route(
            "/api/local-service/projects/claim-unowned",
            post(local_service::claim_unowned_projects),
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
            post(chat::send_chat_message).layer(DefaultBodyLimit::max(64 * 1024 * 1024)),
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
            axum::routing::delete(chat::cancel_queued_chat)
                .post(chat::retry_queued_chat)
                .patch(chat::edit_queued_chat),
        )
        .route("/api/chat/sessions/{id}/respond", post(chat::respond_chat))
        .route("/api/projects/{project}/materials", post(materials::create))
        .route(
            "/api/projects/{project}/materials/{id}",
            get(materials::manifest),
        )
        .route(
            "/api/projects/{project}/materials/{id}/uploads",
            post(materials::init_upload),
        )
        .route(
            "/api/projects/{project}/materials/{id}/uploads/{upload_id}",
            axum::routing::delete(materials::abort_upload),
        )
        .route(
            "/api/projects/{project}/materials/{id}/uploads/{upload_id}/chunks/{index}",
            axum::routing::put(materials::upload_chunk)
                .layer(DefaultBodyLimit::max(local::materials::MAX_CHUNK))
                .layer(middleware::from_fn(materials::limit_chunk_upload)),
        )
        .route(
            "/api/projects/{project}/materials/{id}/uploads/{upload_id}/complete",
            post(materials::complete_upload).layer(middleware::from_fn(materials::limit_upload)),
        )
        .route(
            "/api/projects/{project}/materials/{id}/files",
            axum::routing::put(materials::upload)
                .layer(DefaultBodyLimit::max(local::materials::max_file_bytes()))
                .layer(middleware::from_fn(materials::limit_upload)),
        )
        .route(
            "/api/projects/{project}/materials/{id}/finalize",
            post(materials::finalize),
        )
        .route("/api/chat/attachments/{name}", get(chat::chat_attachment))
        .route("/api/materials/limits", get(materials::limits))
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
        .route(
            "/api/paper-library/items",
            get(paper_library::list_items)
                .post(paper_library::collect)
                .delete(paper_library::delete_items),
        )
        .route(
            "/api/paper-library/upload",
            post(paper_library::upload)
                .layer(DefaultBodyLimit::max(local::materials::max_file_bytes()))
                .layer(middleware::from_fn(materials::limit_upload)),
        )
        .route(
            "/api/paper-library/topics",
            get(paper_library::topics).post(paper_library::edit_topic),
        )
        .route("/api/paper-library/search", post(paper_library::search))
        .route("/api/paper-library/ask", post(paper_library::ask))
        .route("/api/paper-library/turns", get(paper_library::list_turns))
        .route(
            "/api/paper-library/turns/{id}",
            get(paper_library::get_turn),
        )
        .route(
            "/api/paper-library/citations/{turn_id}/{number}",
            get(paper_library::citation_preview),
        )
        .route("/api/agent/status", get(agent_status))
        .route(
            "/api/metabolomics/environment",
            get(metabolomics::environment),
        )
        .route("/api/metabolomics/tools", get(metabolomics::tools))
        .route("/api/metabolomics/scan", post(metabolomics::scan))
        .route(
            "/api/metabolomics/projects/{id}/workspace",
            get(metabolomics::workspace),
        )
        .route(
            "/api/metabolomics/projects/{id}/mounts",
            post(metabolomics::add_mount).delete(metabolomics::remove_mount),
        )
        .route(
            "/api/metabolomics/projects/{id}/session",
            post(metabolomics::ensure_or_dispatch_session),
        )
        .route(
            "/api/metabolomics/projects/{id}/run",
            post(metabolomics::run_tool),
        )
        .route(
            "/api/metabolomics/projects/{id}/jobs",
            get(metabolomics::list_jobs).post(metabolomics::enqueue_job),
        )
        .route(
            "/api/metabolomics/projects/{id}/jobs/{job_id}",
            get(metabolomics::get_job),
        )
        .route(
            "/api/metabolomics/projects/{id}/jobs/{job_id}/cancel",
            post(metabolomics::cancel_job),
        )
        .route(
            "/api/metabolomics/projects/{id}/archive-summary",
            post(metabolomics::archive_summary),
        )
        .route(
            "/api/metabolomics/projects/{id}/reviews",
            get(metabolomics::list_reviews),
        )
        .route(
            "/api/metabolomics/projects/{id}/reviews/{file_id}",
            get(metabolomics::get_review),
        )
        .route(
            "/api/metabolomics/projects/{id}/reviews/{file_id}/save",
            post(metabolomics::save_review),
        )
        .route(
            "/api/metabolomics/projects/{id}/reviews/{file_id}/validate",
            post(metabolomics::validate_review),
        )
        .route(
            "/api/metabolomics/projects/{id}/reviews/{file_id}/approve",
            post(metabolomics::approve_review),
        )
        .route(
            "/api/metabolomics/projects/{id}/artifacts/preview",
            get(metabolomics::preview_artifact),
        )
        .route(
            "/api/metabolomics/projects/{id}/artifacts/file",
            get(metabolomics::serve_artifact),
        )
        .fallback(spa)
        // Chat attachments (PDFs, images) carry 64 MiB on send-message; keep the
        // global JSON default bounded to 8 MiB to limit per-request buffering.
        .layer(DefaultBodyLimit::max(8 * 1024 * 1024))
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

use crate::local::blocking::run as blocking_task;

/// Off-worker helper for synchronous API handlers.
async fn blocking_api<F>(f: F) -> ApiResult
where
    F: FnOnce() -> std::result::Result<Json<Value>, ApiError> + Send + 'static,
{
    blocking_task(f).await.map_err(ApiError::from)?
}

#[cfg(test)]
mod tests;
