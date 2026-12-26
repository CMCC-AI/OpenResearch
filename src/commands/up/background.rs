use super::*;

/// Keep update checks, telemetry delivery, and local node heartbeat running for long-lived dashboards.
pub(super) fn spawn_background_tasks(check_updates: bool) {
    if check_updates {
        tokio::spawn(async {
            // Delay startup check so local dashboard boot never contends with network I/O.
            tokio::time::sleep(Duration::from_secs(30)).await;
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
    if !hosted_mode_enabled() {
        tokio::spawn(async {
            loop {
                if let Ok(payload) = tokio::task::spawn_blocking(|| {
                    let store = Store::open()?;
                    local::discovery::build_sanitized_heartbeat_payload(&store)
                })
                .await
                .unwrap_or_else(|e| Err(anyhow!("{e}")))
                {
                    let _ = local::platform_gateway::send_node_heartbeat(payload).await;
                }
                tokio::time::sleep(Duration::from_secs(60)).await;
            }
        });
    }
}

/// Requests and terminals in flight, which an automatic restart would cut off.
pub(super) static ACTIVE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
/// An automatic restart is checking for idleness; new requests wait it out.
pub(super) static DRAINING: AtomicBool = AtomicBool::new(false);

pub(super) struct Active;

impl Active {
    pub(super) fn new() -> Self {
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
pub(super) async fn adopt_orphaned_runs(
    moving: Arc<AtomicBool>,
    gate: Arc<tokio::sync::Mutex<()>>,
) {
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
pub(super) fn spawn_restart_when_idle(state: AppState) {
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
pub(super) async fn begin_restart(state: &AppState, own_requests: usize) -> bool {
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
pub(super) fn spawn_agent_preflight(state: AppState) {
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
pub(super) fn spawn_claude_auth_monitor(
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

// --- agent ----------------------------------------------------------------

pub(super) async fn agent_status(State(state): State<AppState>) -> Json<Value> {
    let agents = state.agent.status().await;
    Json(json!({ "running": !agents.is_empty(), "agents": agents }))
}
