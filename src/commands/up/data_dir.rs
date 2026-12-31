use super::*;

// --- data directory ---------------------------------------------------------

/// Current data-dir state for the Storage settings card: where it resolves,
/// whether that's the default, the path we'd fall back to, and *why* it resolves
/// where it does (so the UI can lock the field when `$ORX_DATA_DIR` forces it).
pub(super) fn data_dir_json() -> Value {
    use crate::store::DataDirSource;
    let current = crate::store::data_dir();
    let default = crate::store::default_data_dir();
    let source = crate::store::data_dir_source();
    json!({
        "current": current.to_string_lossy(),
        "defaultPath": default.to_string_lossy(),
        // "On the fallback chain" = no explicit choice (env pin or saved config).
        // Env can happen to equal the default path but is still a forced override.
        "isDefault": matches!(source, DataDirSource::Xdg | DataDirSource::Default),
        // env | config | xdg | default — env means a forced override (read-only).
        "source": source,
    })
}

pub(super) async fn data_dir_settings() -> ApiResult {
    tokio::task::spawn_blocking(|| Ok(Json(data_dir_json())))
        .await
        .map_err(|e| ApiError::from(anyhow!("data-dir task failed: {e}")))?
}

#[derive(Deserialize)]
pub(super) struct DataDirReq {
    path: String,
}

/// Reject a mutation when `$ORX_DATA_DIR` is forcing the path — the config value
/// would be shadowed, so honoring the request would silently do nothing.
pub(super) fn ensure_not_env_forced() -> std::result::Result<(), ApiError> {
    if let Some((_, var)) = crate::store::env_data_dir() {
        return Err(ApiError(
            StatusCode::CONFLICT,
            format!(
                "The data directory is pinned by the {var} environment \
                 variable, which overrides this setting. Unset it to choose a path here."
            ),
        ));
    }
    Ok(())
}

/// Pre-flight a candidate path for a **move** without committing: absolute? empty
/// target? room? Returns `{ ok, error?, treeBytes, freeBytes?, sameFilesystem }`.
pub(super) async fn validate_data_dir(Json(req): Json<DataDirReq>) -> ApiResult {
    use crate::local::datadir::TargetIntent;
    let path = req.path.trim().to_string();
    if path.is_empty() {
        return Err(bad_request("path is required"));
    }
    tokio::task::spawn_blocking(move || {
        match crate::local::datadir::validate_target(
            std::path::Path::new(&path),
            TargetIntent::Move,
        ) {
            Ok(report) => Ok(Json(json!({
                "ok": true,
                "treeBytes": report.tree_bytes,
                "freeBytes": report.free_bytes,
                "sameFilesystem": report.same_filesystem,
            }))),
            Err(e) => Ok(Json(json!({ "ok": false, "error": e.to_string() }))),
        }
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("validate task failed: {e}")))?
}

/// Set the data dir *without moving* — for onboarding on an empty install, or
/// reconnecting to an already-populated location (a second machine, after config
/// loss). The UI routes here only when the current dir has nothing to migrate;
/// otherwise it calls `/move`. Uses `TargetIntent::Set`, which (unlike `Move`)
/// permits a populated existing dir since nothing is copied.
pub(super) async fn set_data_dir(
    State(state): State<AppState>,
    Json(req): Json<DataDirReq>,
) -> ApiResult {
    use crate::local::datadir::TargetIntent;
    reject_if_moving(&state)?;
    ensure_not_env_forced()?;
    let path = req.path.trim().to_string();
    if path.is_empty() {
        return Err(bad_request("path is required"));
    }
    // Validate before persisting so we never store a bad path.
    let validate_path = path.clone();
    tokio::task::spawn_blocking(move || {
        crate::local::datadir::validate_target(
            std::path::Path::new(&validate_path),
            TargetIntent::Set,
        )
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("validate task failed: {e}")))?
    .map_err(bad_request)?;

    let lock_path = std::path::PathBuf::from(&path);
    let persistent_host = state.remote_instance_id.is_some();
    let next_lock = tokio::task::spawn_blocking(move || {
        DashboardLock::acquire(
            &lock_path,
            if persistent_host {
                DashboardLockMode::Exclusive
            } else {
                DashboardLockMode::Shared
            },
        )
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("dashboard lock task failed: {e}")))?
    .map_err(|error| ApiError(StatusCode::CONFLICT, error.to_string()))?;

    state.chat.shutdown_harnesses().await;
    let _pool_drain = state.store.drain_for_move();
    tokio::task::spawn_blocking(move || crate::config::set_settings_data_dir(Some(path)))
        .await
        .map_err(|e| ApiError::from(anyhow!("settings task failed: {e}")))??;
    *state.dashboard_lock.lock().unwrap() = Some(next_lock);
    drop(_pool_drain);
    state.event_hub.reset().await;
    state.chat.shutdown_harnesses().await;
    Ok(Json(data_dir_json()))
}

/// Relocate the data dir to `path`, streaming `datadir.move.*` progress events
/// over `/api/events`. Returns 202 immediately; the UI watches the SSE stream.
///
/// Concurrency safety: sets `data_dir_move_in_progress` *first*, then refuses
/// (409) if a run or chat turn is already active. The substantive store-mutating
/// handlers (`send`/`launch`, project/experiment/chat CRUD, file delete,
/// `set_data_dir`) check the flag on entry and back off, so once the move is
/// underway nothing new writes the store. Even the residual races don't lose
/// data: a request that passed its own flag check in the tiny window before this
/// one set the flag — or an unguarded incidental write (an `open_project`
/// timestamp touch, an `ssh_preflight` test row) — lands in the *old* dir, but
/// the cross-filesystem path never deletes it (it's returned as `oldPathLeft`),
/// so the write is preserved there; only the atomic same-filesystem rename
/// consumes the old dir, and that path has no copy window.
pub(super) async fn move_data_dir(
    State(state): State<AppState>,
    Json(req): Json<DataDirReq>,
) -> Response {
    use crate::local::datadir::TargetIntent;
    use std::sync::atomic::Ordering;

    if let Err(e) = ensure_not_env_forced() {
        return e.into_response();
    }
    let path = req.path.trim().to_string();
    if path.is_empty() {
        return bad_request("path is required").into_response();
    }

    // Claim the move slot first (compare-exchange): only one move at a time, and
    // once claimed, new turns/launches see the flag and back off.
    if state
        .data_dir_move_in_progress
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return ApiError(
            StatusCode::CONFLICT,
            "A data-directory move is already in progress.".into(),
        )
        .into_response();
    }

    // Helper to release the slot on any early return.
    let release = |state: &AppState| {
        state
            .data_dir_move_in_progress
            .store(false, Ordering::SeqCst);
    };

    let data_dir_guard = state.data_dir_gate.clone().lock_owned().await;
    // Lock ordering is scan gate -> heartbeat gate. A move waiting for a scan
    // must not prevent the running chats from renewing their durable leases.
    let turn_lease_guard = Arc::new(state.chat.pause_turn_heartbeats().await);
    let source_data_dir = crate::store::data_dir();
    let move_token = uuid::Uuid::new_v4().to_string();
    let (move_store, move_lock) = match Store::open().and_then(|store| {
        let lock = store.acquire_data_dir_move_lock()?;
        Ok((store, lock))
    }) {
        Ok(claim) => claim,
        Err(_) => {
            release(&state);
            return ApiError(
                StatusCode::CONFLICT,
                "Another dashboard is moving the data directory.".into(),
            )
            .into_response();
        }
    };
    let move_claimed = move_store
        .claim_data_dir_move(&move_token, &state.chat.held_turn_leases())
        .unwrap_or(false);
    drop(move_store);
    if !move_claimed {
        release(&state);
        return ApiError(
            StatusCode::CONFLICT,
            "Can't move while another dashboard has an active chat turn or storage move.".into(),
        )
        .into_response();
    }

    let release_move_claim = |token: &str| {
        if let Ok(store) = Store::open() {
            let _ = store.release_data_dir_move(token);
        }
    };

    // In-flight guard: block if a chat turn or a run is active right now. (The
    // flag we just set prevents *new* ones from starting past this point.)
    let busy = state.chat.busy_sessions().await;
    let active_runs = tokio::task::spawn_blocking(active_run_count)
        .await
        .unwrap_or(0);
    let active_operations = state.project_lifecycle.operation_count();
    let queue_storage_busy = state.chat.queue_storage_busy();
    if !busy.is_empty() || active_runs > 0 || active_operations > 0 || queue_storage_busy {
        release_move_claim(&move_token);
        release(&state);
        return ApiError(
            StatusCode::CONFLICT,
            format!(
                "Can't move while work is in progress ({} active chat turn(s), \
                 {active_runs} active run(s), {active_operations} project operation(s)). \
                 {}Finish or stop them, then retry.",
                busy.len(),
                if queue_storage_busy {
                    "Queued chat messages are still being saved. "
                } else {
                    ""
                }
            ),
        )
        .into_response();
    }

    // Validate before kicking off the background move.
    let vpath = path.clone();
    let validated = tokio::task::spawn_blocking(move || {
        crate::local::datadir::validate_target(std::path::Path::new(&vpath), TargetIntent::Move)
    })
    .await;
    match validated {
        Ok(Ok(_)) => {}
        Ok(Err(e)) => {
            release_move_claim(&move_token);
            release(&state);
            return bad_request(e).into_response();
        }
        Err(e) => {
            release_move_claim(&move_token);
            release(&state);
            return ApiError::from(anyhow!("validate task failed: {e}")).into_response();
        }
    }

    let lock_target = std::path::PathBuf::from(&path);
    let persistent_host = state.remote_instance_id.is_some();
    let next_lock = match tokio::task::spawn_blocking(move || {
        DashboardLock::acquire(
            &lock_target,
            if persistent_host {
                DashboardLockMode::Exclusive
            } else {
                DashboardLockMode::Shared
            },
        )
    })
    .await
    {
        Ok(Ok(lock)) => lock,
        Ok(Err(error)) => {
            release_move_claim(&move_token);
            release(&state);
            return ApiError(StatusCode::CONFLICT, error.to_string()).into_response();
        }
        Err(error) => {
            release_move_claim(&move_token);
            release(&state);
            return ApiError::from(anyhow!("dashboard lock task failed: {error}")).into_response();
        }
    };

    let chat = state.chat.clone();
    // Provider-native SQLite/session stores now live inside this directory.
    // Close every idle harness child before the filesystem begins moving it.
    chat.shutdown_harnesses().await;

    // Spawn the move on a blocking task (it does synchronous FS work); forward
    // throttled progress onto the SSE broadcast, clear the flag when done.
    let flag = state.data_dir_move_in_progress.clone();
    let dashboard_lock = state.dashboard_lock.clone();
    let store_pool = state.store.clone();
    let event_hub = state.event_hub.clone();
    let target = std::path::PathBuf::from(path);
    tokio::spawn(async move {
        let _data_dir_guard = data_dir_guard;
        let _turn_lease_guard = turn_lease_guard;
        let _move_lock = move_lock;
        let _pool_drain = store_pool.drain_for_move();
        use crate::local::datadir::MoveProgress;
        let chat_for_progress = chat.clone();
        // Throttle: forward at most one progress event per ~120ms of copy, but
        // always emit phase edges (copied==0 or ==total) so the first/last tick
        // of every phase gets through.
        let last = std::sync::Mutex::new(0i64);
        let on_progress = move |p: MoveProgress| {
            let now = crate::store::now_ms();
            let mut guard = last.lock().unwrap();
            let is_edge = p.copied_bytes == 0 || p.copied_bytes >= p.total_bytes;
            if is_edge || now - *guard >= 120 {
                *guard = now;
                chat_for_progress.emit_event("datadir.move.progress", json!(p));
            }
        };
        let target_for_move = target.clone();
        let worker_lease_guard = _turn_lease_guard.clone();
        let result = tokio::task::spawn_blocking(move || {
            // A cancelled async move waiter must still exclude lease storage
            // until the actual filesystem worker is done.
            let _lease_guard = worker_lease_guard;
            crate::local::datadir::move_data_dir(target_for_move, on_progress)
        })
        .await;

        match result {
            Ok(Ok(outcome)) => {
                *dashboard_lock.lock().unwrap() = Some(next_lock);
                event_hub.reset().await;
                // Close any child spawned while a cross-filesystem copy ran.
                chat.shutdown_harnesses().await;
                chat.emit_event("datadir.move.done", json!(outcome));
            }
            Ok(Err(e)) => chat.emit_event("datadir.move.error", json!({ "error": e.to_string() })),
            Err(e) => chat.emit_event(
                "datadir.move.error",
                json!({ "error": format!("move task panicked: {e}") }),
            ),
        }
        // A cross-filesystem copy retains the source DB, while a rename removes
        // it. Avoid reopening a removed source path and recreating it.
        if source_data_dir.exists() {
            if let Ok(store) = Store::open_at(source_data_dir) {
                let _ = store.release_data_dir_move(&move_token);
            }
        }
        if let Ok(store) = Store::open() {
            let _ = store.release_data_dir_move(&move_token);
        }
        flag.store(false, Ordering::SeqCst);
    });

    (StatusCode::ACCEPTED, Json(json!({ "started": true }))).into_response()
}

/// Count runs currently in an active state (`starting`/`running`), for the
/// data-dir move's in-flight guard. SQL-side and unbounded (see
/// `Store::count_active_runs`).
pub(super) fn active_run_count() -> usize {
    Store::open()
        .and_then(|s| s.count_active_runs())
        .unwrap_or(0)
}
