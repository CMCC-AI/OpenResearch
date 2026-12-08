use sha2::{Digest as _, Sha256};

use super::*;

impl ChatHost {
    pub(super) async fn launch_turn_ctx(
        self: &Arc<Self>,
        ctx: TurnCtx,
        mut guard: TurnGuard,
        title_seed: Option<String>,
    ) -> Result<TurnSubmission> {
        let sid = ctx.session_id.clone();
        let turn_id = ctx.turn_id.clone();
        let Some(prepared) = self
            .prepare_launch_usage(
                guard,
                ctx.usage_execution_id.clone(),
                turn_id.clone(),
                ctx.harness.clone(),
                Store::open,
            )
            .await?
        else {
            return Ok(TurnSubmission::NotStarted);
        };
        guard = prepared;
        let turns = self.turns.lock().await;
        if !matches!(turns.get(&sid), Some(TurnState::Reserved { reservation_id, .. }) if reservation_id == &guard.reservation_id)
        {
            drop(turns);
            guard.release().await;
            return Ok(TurnSubmission::NotStarted);
        }
        if self
            .deleting_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&sid)
        {
            drop(turns);
            guard.release().await;
            return Ok(TurnSubmission::NotStarted);
        }
        self.launch_turn_ctx_locked(ctx, guard, title_seed, turns)
    }

    pub(super) fn launch_turn_ctx_locked(
        self: &Arc<Self>,
        mut ctx: TurnCtx,
        guard: TurnGuard,
        title_seed: Option<String>,
        mut turns: tokio::sync::MutexGuard<'_, HashMap<String, TurnState>>,
    ) -> Result<TurnSubmission> {
        if self.queue_cancellation_pending(&ctx.session_id) {
            drop(turns);
            return Ok(TurnSubmission::NotStarted);
        }
        let sid = ctx.session_id.clone();
        let turn_id = ctx.turn_id.clone();
        let harness = ctx.harness.clone();
        let model = ctx.model.clone();
        let (target_path, target_event_offset) = target_event_start(&sid, &ctx.assistant.id);
        ctx.target_event_path = Some(target_path);
        ctx.target_event_offset = target_event_offset;
        let message_id = ctx.assistant.id.clone();
        let active_turn_id = turn_id.clone();
        let native = ctx.native_interrupt.clone();
        let steer_route = crate::local::harness::supports_steering(&ctx.harness).then(|| {
            let (tx, rx) = mpsc::unbounded_channel();
            ctx.steering = Some(rx);
            self.register_steering(&sid, tx, TurnSettings::of(&ctx))
        });
        let task = tokio::spawn(async move {
            ctx.attempt_count = 1;
            let host = ctx.host.clone();
            let progressed = host
                .start_turn_progress(
                    ctx.session_id.clone(),
                    ctx.assistant.id.clone(),
                    ctx.turn_id.clone(),
                    ctx.delivery_state.as_str().to_string(),
                    Store::open,
                )
                .await;
            if matches!(progressed, Ok(false)) {
                return;
            }
            let result = match crate::local::harness::chat_harness(&ctx.harness) {
                Some(harness) => harness.run_turn(&mut ctx).await,
                None => Err(crate::local::harness::TurnFailure {
                    kind: "unknown_harness",
                    message: format!("unknown harness: {}", ctx.harness),
                    delivery: DeliveryState::Rejected,
                }),
            };
            ctx.host.clear_opencode_steers(&ctx.session_id);
            drop(steer_route);
            if let Some(mut steering) = ctx.steering.take() {
                steering.close();
                while let Some(message) = steering.recv().await {
                    if let Err(error) = ctx.host.park_steer(&ctx.session_id, message) {
                        ctx.push_error(format!("Could not preserve steering message: {error}"));
                    }
                }
            }
            let failure = match result {
                Err(error) => {
                    ctx.delivery_state = error.delivery;
                    Some(
                        ctx.terminal_error
                            .take()
                            .unwrap_or_else(|| (error.kind.to_string(), error.message)),
                    )
                }
                Ok(crate::local::harness::TurnOutcome::Completed) => ctx.terminal_error.take(),
            };
            // The final snapshot carries retry-card removal; do not perform an
            // extra synchronous progress/message write just to clear it here.
            ctx.assistant.parts.retain(|part| part.id != "turn-retry");
            let settlement = match &failure {
                Some((kind, message)) => TurnSettlement::Failed {
                    delivery: ctx.delivery_state,
                    kind: kind.clone(),
                    message: message.clone(),
                    recovery_action: ctx.delivery_state.recovery_action(),
                },
                None => TurnSettlement::Completed,
            };
            let model_limit = failure.as_ref().is_some_and(|(kind, message)| {
                crate::local::harness::is_model_usage_limit(kind, message)
            });
            let terminal_won = settle_turn_with_store(&ctx.turn_id, settlement, Store::open)
                .await
                .unwrap_or(false);
            // A model that ran out of quota will fail every retry the same way.
            // Record it on the study so the watcher can pause dispatch and the
            // lead conversation can offer a model switch. The turn id lets the
            // store skip failures from turns that ran on the pre-switch model.
            if terminal_won && model_limit {
                let session_id = ctx.session_id.clone();
                let turn_id = ctx.turn_id.clone();
                let _ = crate::local::blocking::run(move || {
                    let store = Store::open()?;
                    store
                        .research_block_model_usage(&session_id, &turn_id)
                        .map(|_| ())
                })
                .await;
            }
            if let Some((kind, message)) = failure {
                if terminal_won {
                    ctx.push_turn_failure(&kind, message, ctx.delivery_state.recovery_action());
                }
                if terminal_won && ctx.retry_exhausted {
                    let retry_owner = ctx.retry_owner.as_deref().unwrap_or_else(|| {
                        if kind.ends_with("_terminal") {
                            "native"
                        } else {
                            "orx"
                        }
                    });
                    crate::telemetry::capture(
                        "chat_retry_exhausted",
                        json!({
                            "harness": ctx.harness,
                            "owner": retry_owner,
                            "reason": kind,
                            "attempt": ctx.attempt_count,
                        }),
                    );
                }
            }
            crate::telemetry::retry_outbox_async().await;
            ctx.assistant.completed_at = Some(now_ms());
            let _ = ctx.flush_final_async_with_store(Store::open).await;
            if let Some(path) = ctx.target_event_path.as_ref() {
                let _ = std::fs::remove_file(path);
            }
            remove_target_pointer_if_matches(&ctx.session_id, &ctx.assistant.id);
            let _ = ctx.save_context_usage_with_store(Store::open).await;
            ctx.host
                .finish_turn(&ctx.session_id, Some(&ctx.assistant.id))
                .await;
            ctx.host.drain_queue(&ctx.session_id).await;
        });
        turns.insert(
            sid.clone(),
            TurnState::Active(ActiveTurn {
                native,
                handle: task,
                message_id,
                turn_id: active_turn_id,
            }),
        );
        if let Some(seed) = title_seed {
            self.spawn_title_generation(sid, harness, seed, model);
        }
        guard.defuse();
        Ok(TurnSubmission::Started(turn_id))
    }

    pub(super) async fn persist_busy_submission(
        self: &Arc<Self>,
        session_id: String,
        store: Store,
        message: QueuedMessage,
        turns: tokio::sync::OwnedMutexGuard<HashMap<String, TurnState>>,
        gates: Option<(
            tokio::sync::OwnedMutexGuard<()>,
            Option<tokio::sync::OwnedMutexGuard<()>>,
        )>,
        before_write: impl FnOnce() -> Result<()> + Send + 'static,
    ) -> Result<()> {
        let host = self.clone();
        drop(turns);
        crate::local::blocking::run(move || {
            let should_drain = gates.is_some();
            let gates = gates;
            before_write()?;
            let mutation = host
                .queue_persistence
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if host.queue_cancellation_pending(&session_id) {
                return Err(anyhow!("session is stopping — send again once it is idle"));
            }
            if host
                .deleting_sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(&session_id)
                || store.get_chat_session(&session_id)?.is_none()
            {
                return Err(anyhow!("chat session not found"));
            }
            let mut plans = host.plan_changes.session(&session_id).blocking_lock_owned();
            let mut permissions = host
                .permission_changes
                .session(&session_id)
                .blocking_lock_owned();
            let message = persist_busy_queue_with_revisions(
                &store,
                &session_id,
                message,
                &mut plans,
                &mut permissions,
            )?;
            let mut queued = host.queued.lock().unwrap_or_else(|e| e.into_inner());
            queued
                .entry(session_id.clone())
                .or_default()
                .push_back(message);
            drop(queued);
            drop(permissions);
            drop(plans);
            drop(mutation);
            drop(gates);
            // Publish even if the HTTP waiter disappeared after the write began.
            if should_drain {
                let drain_host = host.clone();
                let drain_session = session_id.clone();
                tokio::spawn(async move {
                    let should_drain = {
                        let turns = drain_host.turns.clone().lock_owned().await;
                        if drain_host
                            .deleting_sessions
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .contains(&drain_session)
                            || turns.contains_key(&drain_session)
                        {
                            false
                        } else if let Some((guard, mut turns)) = TurnGuard::claim_locked_with_store(
                            &drain_host,
                            &drain_session,
                            turns,
                            Store::open,
                        )
                        .await
                        {
                            turns.insert(drain_session.clone(), TurnState::Draining);
                            guard.defuse();
                            true
                        } else {
                            false
                        }
                    };
                    if should_drain {
                        drain_host.drain_queue(&drain_session).await;
                    }
                });
            }
            host.emit_queued(&session_id);
            if let Some(session) = store.get_chat_session(&session_id)? {
                host.emit(
                    "chat.session",
                    json!({ "session": session_json(&session, true) }),
                );
            }
            Ok(())
        })
        .await?
    }

    pub(super) async fn prepare_launch_usage(
        self: &Arc<Self>,
        mut guard: TurnGuard,
        execution_id: String,
        turn_id: String,
        harness: String,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<Option<TurnGuard>> {
        let cleanup = self.cleanup_lock(&guard.session_id).lock_owned().await;
        {
            let mut turns = self.turns.lock().await;
            match turns.get_mut(&guard.session_id) {
                Some(TurnState::Reserved {
                    reservation_id,
                    turn_id: reserved_turn,
                }) if reservation_id == &guard.reservation_id => {
                    *reserved_turn = Some(turn_id.clone());
                }
                _ => return Ok(None),
            }
        }
        guard.admitted_turn = Some(turn_id.clone());
        crate::local::blocking::run(move || {
            let _cleanup = cleanup;
            let store = match guard.store.as_ref() {
                Some(store) => store,
                None => guard.store.insert(Box::new(open()?)),
            };
            store.begin_usage_execution(&execution_id, &turn_id, &harness)?;
            guard.unstarted_usage = Some(execution_id);
            Ok(Some(guard))
        })
        .await?
    }

    pub(super) async fn start_turn_progress(
        self: &Arc<Self>,
        session_id: String,
        message_id: String,
        turn_id: String,
        delivery: String,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<bool> {
        let cleanup = self.cleanup_lock(&session_id).lock_owned().await;
        if !matches!(self.turns.lock().await.get(&session_id),
            Some(TurnState::Active(active)) if active.message_id == message_id && active.turn_id == turn_id)
        {
            return Ok(false);
        }
        crate::local::blocking::run(move || {
            let _cleanup = cleanup;
            open()?.update_chat_turn_progress(&turn_id, "running", &delivery, 1, None)?;
            Ok(true)
        })
        .await?
    }

    pub(super) async fn reserved_store_phase<T: Send + 'static>(
        self: &Arc<Self>,
        mut guard: TurnGuard,
        work: impl FnOnce(&Store) -> Result<T> + Send + 'static,
    ) -> Result<Option<(T, TurnGuard)>> {
        let cleanup = self.cleanup_lock(&guard.session_id).lock_owned().await;
        if !matches!(self.turns.lock().await.get(&guard.session_id),
            Some(TurnState::Reserved { reservation_id, .. }) if reservation_id == &guard.reservation_id)
        {
            return Ok(None);
        }
        crate::local::blocking::run(move || {
            let _cleanup = cleanup;
            if guard.store.is_none() {
                guard.store = Some(Box::new(Store::open()?));
            }
            let value = work(
                guard
                    .store
                    .as_ref()
                    .expect("reserved phase requires a connection"),
            )?;
            Ok(Some((value, guard)))
        })
        .await?
    }

    pub(super) async fn admit_turn_with_store(
        self: &Arc<Self>,
        guard: TurnGuard,
        store: Store,
        user: Option<StoredChatMessage>,
        turn: StoredChatTurn,
        pending: Option<PendingClientTurnGuard>,
    ) -> Result<Option<(ChatTurnAdmission, TurnGuard)>> {
        let cleanup = self.cleanup_lock(&guard.session_id).lock_owned().await;
        {
            let mut turns = self.turns.lock().await;
            let Some(TurnState::Reserved {
                reservation_id,
                turn_id,
            }) = turns.get_mut(&guard.session_id)
            else {
                return Ok(None);
            };
            if reservation_id != &guard.reservation_id {
                return Ok(None);
            }
            *turn_id = Some(turn.id.clone());
        }
        crate::local::blocking::run(move || {
            let _cleanup = cleanup;
            let admission = store.admit_chat_turn(user.as_ref(), &turn)?;
            if !matches!(admission, ChatTurnAdmission::Conflict) {
                if let Some(pending) = pending {
                    pending.finish();
                }
            }
            let mut guard = guard;
            if matches!(admission, ChatTurnAdmission::Inserted) {
                guard.admitted_turn = Some(turn.id);
            }
            guard.store = Some(Box::new(store));
            Ok(Some((admission, guard)))
        })
        .await?
    }

    pub(super) fn submission_lock(&self, session_id: &str) -> Arc<Mutex<()>> {
        let mut locks = self
            .submission_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(session_id).and_then(std::sync::Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(Mutex::new(()));
        locks.insert(session_id.to_string(), Arc::downgrade(&lock));
        lock
    }

    pub(super) fn cleanup_lock(&self, session_id: &str) -> Arc<Mutex<()>> {
        let mut locks = self.cleanup_locks.lock().unwrap_or_else(|e| e.into_inner());
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(session_id).and_then(std::sync::Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(Mutex::new(()));
        locks.insert(session_id.to_string(), Arc::downgrade(&lock));
        lock
    }

    pub(super) async fn finish_session_metadata_with_store(
        self: &Arc<Self>,
        session_id: &str,
        message_id: Option<&str>,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<Option<StoredChatSession>> {
        let guard = self.cleanup_lock(session_id).lock_owned().await;
        let owns_slot = {
            let turns = self.turns.lock().await;
            match (turns.get(session_id), message_id) {
                (Some(TurnState::Active(active)), Some(message_id)) => {
                    active.message_id == message_id
                }
                (Some(TurnState::Cancelling), None) => true,
                _ => false,
            }
        };
        if !owns_slot {
            return Ok(None);
        }
        let session_id = session_id.to_string();
        crate::local::blocking::run(move || {
            let _guard = guard;
            let store = open()?;
            let _ = store.touch_chat_session(&session_id);
            // Preserve the distinction between completion and lease expiry
            // after a process crash, even when there is no chat_turns row.
            let _ = store.mark_chat_spawn_finished(&session_id);
            store.get_chat_session(&session_id)
        })
        .await?
    }

    /// Turn cleanup: drop the handle, bump the session, broadcast idle.
    pub(super) async fn finish_turn(self: &Arc<Self>, session_id: &str, message_id: Option<&str>) {
        let should_finish = {
            let turns = self.turns.lock().await;
            match (turns.get(session_id), message_id) {
                (Some(TurnState::Active(active)), Some(message_id)) => {
                    active.message_id == message_id
                }
                (Some(TurnState::Cancelling), None) => true,
                _ => false,
            }
        };
        if !should_finish {
            return;
        }
        // Any bridge card still pending belongs to the turn that just ended —
        // deny it so the (dying) bridge child's long-poll unblocks.
        self.cancel_pending_permissions(session_id);
        let mut session = self
            .finish_session_metadata_with_store(session_id, message_id, Store::open)
            .await
            .ok()
            .flatten();
        let release = {
            let refreshed = self
                .refresh_persisted_queue_async_with_store(session_id, Store::open)
                .await
                .is_ok();
            let mut turns = self.turns.lock().await;
            let matches = match (turns.get(session_id), message_id) {
                (Some(TurnState::Active(active)), Some(message_id)) => {
                    active.message_id == message_id
                }
                (Some(TurnState::Cancelling), None) => true,
                _ => false,
            };
            if !matches {
                return;
            }
            let reserved_queue = message_id.is_some()
                && refreshed
                && !self.queue_cancellation_pending(session_id)
                && !self
                    .queue_dispatch_suppressed
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains(session_id)
                && self
                    .queued
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(session_id)
                    .is_some_and(|queue| !queue.is_empty());
            if reserved_queue {
                turns.insert(session_id.to_string(), TurnState::Draining);
                if let Some(session) = session {
                    self.emit(
                        "chat.session",
                        json!({ "session": session_json(&session, true) }),
                    );
                }
                self.emit(
                    "chat.busy",
                    json!({ "sessionId": session_id, "busy": true }),
                );
                None
            } else {
                let release = self.release_finished_turn_with_store(
                    &mut turns,
                    session_id,
                    session.take(),
                    Store::open,
                );
                Some(release)
            }
        };
        if let Some(release) = release {
            let _ = release.await;
        }
    }

    pub(super) async fn finish_interruption(self: &Arc<Self>, session_id: &str) {
        self.finish_turn(session_id, None).await;
    }

    /// Abort an in-flight turn. Child processes die via kill_on_drop; the
    /// opencode adapter additionally gets a native abort so the serve process
    /// stops generating. Returns whether a turn (or a reservation) was
    /// actually aborted — `false` means the session was already idle.
    pub async fn interrupt(self: &Arc<Self>, session_id: &str) -> Result<bool> {
        self.interrupt_with_mode(session_id, None, StopMode::Cancel)
            .await
    }

    pub(super) async fn interrupt_with_lease(
        self: &Arc<Self>,
        session_id: &str,
        expected_token: Option<&str>,
    ) -> Result<bool> {
        self.interrupt_with_mode(session_id, expected_token, StopMode::Cancel)
            .await
    }

    pub(super) async fn interrupt_with_mode(
        self: &Arc<Self>,
        session_id: &str,
        expected_token: Option<&str>,
        mode: StopMode,
    ) -> Result<bool> {
        let (active, reserved_turn) = {
            // Fence admission immediately. Existing metadata workers may finish,
            // but the Cancelling slot excludes successors until settlement.
            let mut turns = self.turns.lock().await;
            // Check ownership under the same turn-map lock as cancellation.
            // A delayed heartbeat for an old turn must not stop its successor.
            if let Some(token) = expected_token {
                if self
                    .durable_turns
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get(session_id)
                    .map(String::as_str)
                    != Some(token)
                {
                    return Ok(false);
                }
            }
            let Some(state) = turns.get_mut(session_id) else {
                return Ok(false);
            };
            match std::mem::replace(state, TurnState::Cancelling) {
                TurnState::Migrating { reservation_id } => {
                    *state = TurnState::Migrating { reservation_id };
                    return Ok(false);
                }
                TurnState::Active(active) => (Some(active), None),
                TurnState::Reserved { turn_id, .. } => (None, turn_id),
                TurnState::Draining => (None, None),
                TurnState::Releasing { release_id } => {
                    *state = TurnState::Releasing { release_id };
                    return Ok(false);
                }
                TurnState::Cancelling => return Ok(false),
            }
        };
        let host = self.clone();
        let session_id = session_id.to_string();
        let settlement = tokio::spawn(async move {
            if let Some(active) = active.as_ref() {
                active.handle.abort();
            }
            host.cancel_pending_permissions(&session_id);
            let turn_id = active.as_ref().map(|a| a.turn_id.clone()).or(reserved_turn);
            let cancel_turn_id = (mode == StopMode::Cancel)
                .then(|| turn_id.clone())
                .flatten();
            let message_id = active.as_ref().map(|a| a.message_id.clone());
            let native_shutdown = async {
                if mode == StopMode::Shutdown {
                    host.clear_opencode_steers(&session_id);
                    return (None, Vec::new());
                }
                if let Some(active) = active.as_ref() {
                    let native_id = active
                        .native
                        .session
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .clone();
                    if active.native.harness == "opencode" {
                        let steers = host.pending_opencode_steer_ids(&session_id);
                        let (aborted, read_steers) = if let Some(nid) = native_id {
                            match tokio::time::timeout(
                                Duration::from_secs(5),
                                host.opencode.interrupt(&session_id, &nid, &steers),
                            )
                            .await
                            {
                                Ok(Ok(read)) => {
                                    (true, host.take_opencode_steers_matching(&session_id, &read))
                                }
                                Ok(Err(error)) => {
                                    eprintln!(
                                        "orx up: stopping OpenCode in chat {session_id}: {error:#}"
                                    );
                                    (false, Vec::new())
                                }
                                Err(_) => (false, Vec::new()),
                            }
                        } else {
                            (false, Vec::new())
                        };
                        host.clear_opencode_steers(&session_id);
                        if !aborted {
                            host.opencode.kill_session(&session_id).await;
                        }
                        return (None, read_steers);
                    } else if active.native.harness == "codex" {
                        return (host.codex.interrupt_session(&session_id).await, Vec::new());
                    } else if active.native.harness == "claude-code" {
                        host.claude.kill_session(&session_id).await;
                    }
                }
                (None, Vec::new())
            };
            let persistence = async {
                let _cleanup = host.cleanup_lock(&session_id).lock_owned().await;
                persist_interruption_with_store(
                    host.clone(),
                    &session_id,
                    cancel_turn_id,
                    message_id,
                    Store::open,
                )
                .await
            };
            let (native_result, persisted) = tokio::join!(
                tokio::time::timeout(Duration::from_secs(10), native_shutdown),
                persistence,
            );
            let (interrupted_items, read_steers) = native_result.ok().unwrap_or((None, Vec::new()));
            if let Ok(Some(message)) = persisted {
                host.emit("chat.message", message_json(&message, &session_id));
            }
            if let Some(active) = active {
                let _ = active.handle.await;
                if mode == StopMode::Shutdown {
                    if let Err(error) = Store::open()
                        .and_then(|store| store.fail_chat_turn_for_quit(&active.turn_id))
                    {
                        eprintln!(
                            "orx up: the next start will not resume turn {}: {error:#}",
                            active.turn_id
                        );
                    }
                }
                let usage_outcome = if mode == StopMode::Shutdown {
                    "failed"
                } else {
                    "cancelled"
                };
                let _ = finalize_interrupted_usage_with_outcome_and_store(
                    &active.turn_id,
                    usage_outcome,
                    Store::open,
                )
                .await;
                crate::telemetry::retry_outbox_async().await;
                let mut message = reconcile_target_file(&session_id, &active.message_id);
                if let Some(items) = interrupted_items.as_deref() {
                    message = crate::local::harness::codex::reconcile_interrupted_items(
                        &session_id,
                        &active.message_id,
                        items,
                    )
                    .or(message);
                }
                if let Some(message) = message {
                    host.emit("chat.message", message_json(&message, &session_id));
                }
                if !read_steers.is_empty() {
                    host.record_read_steers(&session_id, &active.message_id, &read_steers);
                }
                match resolve_stopped_native_prompts_with_store(
                    host.clone(),
                    &session_id,
                    &active.message_id,
                    Store::open,
                )
                .await
                {
                    Ok(Some(message)) => {
                        host.emit("chat.message", message_json(&message, &session_id))
                    }
                    Ok(None) => {}
                    Err(error) => eprintln!("orx up: stopped prompt cleanup failed: {error}"),
                }
                let _ = std::fs::remove_file(target_event_path(&session_id, &active.message_id));
                remove_target_pointer_if_matches(&session_id, &active.message_id);
            } else if mode == StopMode::Shutdown {
                if let Some(tid) = turn_id {
                    if let Err(error) =
                        Store::open().and_then(|store| store.fail_chat_turn_for_quit(&tid))
                    {
                        eprintln!("orx up: the next start will not resume turn {tid}: {error:#}");
                    }
                }
            }
            host.finish_interruption(&session_id).await;
        });
        let _ = settlement.await;
        Ok(true)
    }

    /// Adds steers the agent read just before a stop to the stopped turn's reply, where the
    /// turn itself would have shown them.
    pub(super) fn record_read_steers(
        &self,
        session_id: &str,
        message_id: &str,
        steers: &[SteerMessage],
    ) {
        let Ok(store) = Store::open() else {
            return;
        };
        self.record_read_steers_with_store(session_id, message_id, steers, &store);
    }

    pub(super) fn record_read_steers_with_store(
        &self,
        session_id: &str,
        message_id: &str,
        steers: &[SteerMessage],
        store: &Store,
    ) {
        let recorded = (|| -> Result<WireMessage> {
            let _write = self.msg_write.lock().unwrap_or_else(|e| e.into_inner());
            let stored = store
                .get_chat_message(message_id)?
                .ok_or_else(|| anyhow!("the stopped reply {message_id} is gone"))?;
            let mut message = stored_to_wire(&stored);
            message.parts.extend(steers.iter().map(|steer| {
                let part_id = steer
                    .client_turn_id()
                    .map(|id| format!("steer-{id}"))
                    .unwrap_or_else(|| format!("steer-{}", uuid::Uuid::new_v4()));
                WirePart::steer(part_id, &steer.display)
            }));
            store.upsert_chat_message(&StoredChatMessage {
                parts_json: serde_json::to_string(&message.parts)?,
                ..stored
            })?;
            for steer in steers {
                if let Some(client_id) = steer.client_turn_id() {
                    store.mark_chat_steer_handoff(session_id, client_id, true)?;
                }
            }
            Ok(message)
        })();
        match recorded {
            Ok(message) => self.emit("chat.message", message_json(&message, session_id)),
            Err(error) => eprintln!(
                "orx up: could not show the steers read before chat {session_id} stopped: {error:#}"
            ),
        }
    }

    /// User-facing interrupt (the Stop button / Escape): abort like
    /// [`Self::interrupt`], and when a turn was actually in flight persist an
    /// interruption marker. The dashboard hides the standalone row, but history
    /// consumers use it to distinguish a stopped turn from a silent one.
    /// Internal interrupts (plan-approval resume, session/project delete) stay
    /// markerless on purpose.
    pub async fn interrupt_by_user(self: &Arc<Self>, session_id: &str) -> Result<()> {
        self.interrupt_by_user_with_store(session_id, Store::open, Store::open)
            .await
    }

    pub(super) async fn interrupt_by_user_with_store(
        self: &Arc<Self>,
        session_id: &str,
        clear_open: impl FnOnce() -> Result<Store> + Send + 'static,
        marker_open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<()> {
        // Keep the request timestamp, including when the owned settlement task
        // must wait for storage before a fast resend can start.
        let created_at = now_ms();
        let host = self.clone();
        let session_id = session_id.to_string();
        // A disconnected HTTP waiter must not abandon Stop after queue
        // cancellation was held, or skip the native interruption/cleanup.
        tokio::spawn(async move {
            // This in-memory fence needs no queue-persistence/storage lock.
            // It stays held until both cancellation and durable clear settle.
            host.hold_queue_cancellation(&session_id);
            let clear_host = host.clone();
            let clear_session = session_id.clone();
            let (interrupted, durable_clear) = tokio::join!(
                host.interrupt(&session_id),
                crate::local::blocking::run(move || {
                    clear_host.clear_queue_inner_with_store(&clear_session, false, clear_open)
                }),
            );
            let release_host = host.clone();
            let release_session = session_id.clone();
            crate::local::blocking::run(move || {
                release_host.release_queue_cancellation_if_idle(&release_session);
            })
            .await?;
            let durable_clear = durable_clear?;
            if !interrupted? {
                return durable_clear;
            }
            // Marker failure stays best-effort; a failed queue clear must still
            // be reported after interruption has completed.
            let _ = crate::local::blocking::run(move || {
                host.record_user_interruption_with_store(&session_id, created_at, marker_open)
            })
            .await;
            durable_clear
        })
        .await
        .map_err(|error| anyhow!("user interruption task failed: {error}"))?
    }

    pub(super) fn record_user_interruption_with_store(
        &self,
        session_id: &str,
        created_at: i64,
        open: impl FnOnce() -> Result<Store>,
    ) -> Result<()> {
        let mut msg = WireMessage {
            id: format!("msg_{}", uuid::Uuid::new_v4()),
            role: "assistant".into(),
            parts: vec![WirePart::tool(
                "interrupted",
                "interrupted",
                "completed",
                None,
            )],
            created_at,
            completed_at: None,
            parent_id: None,
        };
        // Marker persistence is best-effort: the abort already happened, and an
        // Err here would surface as a failed Stop on a turn that IS stopped.
        // Broadcasting one that did not persist is not harmless though — with no
        // parent a live client reads it as a new branch root and blanks the
        // transcript down to the marker.
        let parts_json = serde_json::to_string(&msg.parts)?;
        msg.parent_id = open()?.upsert_chat_message_on_branch(&StoredChatMessage {
            id: msg.id.clone(),
            session_id: session_id.to_string(),
            role: "assistant".into(),
            parts_json,
            created_at: msg.created_at,
            completed_at: msg.completed_at,
            parent_id: None,
            base_native_session_id: None,
            result_native_session_id: None,
        })?;
        self.emit("chat.message", message_json(&msg, session_id));
        Ok(())
    }
}

// --- per-turn context handed to adapters --------------------------------------

/// Composer selections a single message can override, mirroring the sticky
/// per-session settings. Empty/None fields leave the stored value in place;
/// `clear_model` explicitly selects the CLI default.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnOverrides {
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub clear_model: bool,
    pub service_tier: Option<String>,
    pub permission_mode: Option<String>,
    #[serde(skip)]
    pub(crate) permission_revision: Option<u64>,
    pub plan_mode: Option<bool>,
    #[serde(skip)]
    pub(crate) plan_revision: Option<u64>,
    pub reasoning_level: Option<String>,
}

#[derive(Debug, Default)]
pub struct RecoveryOverrides {
    pub model: Option<Option<String>>,
    pub service_tier: Option<Option<String>>,
    pub permission_mode: Option<Option<String>>,
    pub plan_mode: Option<bool>,
    pub reasoning_level: Option<Option<String>>,
}

impl RecoveryOverrides {
    pub(super) fn apply_to(self, settings: &mut TurnOverrides) {
        if let Some(model) = self.model {
            settings.model = model;
        }
        if let Some(service_tier) = self.service_tier {
            settings.service_tier = service_tier;
        }
        if let Some(permission_mode) = self.permission_mode {
            settings.permission_mode = permission_mode;
        }
        if let Some(plan_mode) = self.plan_mode {
            settings.plan_mode = Some(plan_mode);
        }
        if let Some(reasoning_level) = self.reasoning_level {
            settings.reasoning_level = reasoning_level;
        }
    }
}

pub(super) fn turn_request_hash(
    messages: &[AnnotatedText],
    transcript: &TranscriptDisplay,
    overrides: &TurnOverrides,
    images: &TurnAttachments,
) -> Result<String> {
    let value = json!({
        "messages": messages.iter().map(|message| json!({
            "text": message.text,
            "annotations": message.annotations,
        })).collect::<Vec<_>>(),
        "transcriptText": transcript.text,
        "transcriptAnnotations": transcript.annotations,
        "settings": overrides,
        "images": images.hash_value(),
    });
    let mut digest = Sha256::new();
    digest.update(serde_json::to_vec(&value)?);
    Ok(format!("{:x}", digest.finalize()))
}

impl TurnOverrides {
    pub(super) fn apply_explicit(&mut self, next: &Self) {
        if next.clear_model {
            self.model = None;
            self.clear_model = true;
        } else if next.model.is_some() {
            self.model.clone_from(&next.model);
            self.clear_model = false;
        }
        if next.service_tier.is_some() {
            self.service_tier.clone_from(&next.service_tier);
        }
        if next.permission_mode.is_some() {
            self.permission_mode.clone_from(&next.permission_mode);
            self.permission_revision = next.permission_revision;
        }
        if next.plan_mode.is_some() {
            self.plan_mode = next.plan_mode;
            self.plan_revision = next.plan_revision;
        }
        if next.reasoning_level.is_some() {
            self.reasoning_level.clone_from(&next.reasoning_level);
        }
    }
}

pub(super) fn stamp_turn_revisions(
    overrides: &mut TurnOverrides,
    session_id: &str,
    plan_changes: &mut HashMap<String, (u64, bool)>,
    permission_changes: &mut HashMap<String, (u64, String)>,
) {
    if overrides.plan_revision.is_none() {
        if let Some(plan_mode) = overrides.plan_mode {
            let revision = plan_changes
                .get(session_id)
                .map_or(1, |(revision, _)| revision + 1);
            plan_changes.insert(session_id.to_string(), (revision, plan_mode));
            overrides.plan_revision = Some(revision);
        }
    }
    if overrides.permission_revision.is_none() {
        if let Some(permission_mode) = overrides.permission_mode.as_ref() {
            let revision = permission_changes
                .get(session_id)
                .map_or(1, |(revision, _)| revision + 1);
            permission_changes.insert(session_id.to_string(), (revision, permission_mode.clone()));
            overrides.permission_revision = Some(revision);
        }
    }
}

pub(super) fn resolve_plan_change(
    changes: &HashMap<String, (u64, bool)>,
    session_id: &str,
    requested: bool,
    revision: Option<u64>,
) -> (u64, bool) {
    match (revision, changes.get(session_id).copied()) {
        (Some(revision), Some((latest, mode))) if latest > revision => (latest, mode),
        (Some(revision), _) => (revision, requested),
        (None, latest) => {
            let revision = latest.map_or(1, |(revision, _)| revision + 1);
            (revision, requested)
        }
    }
}

pub(super) fn resolve_permission_change(
    changes: &HashMap<String, (u64, String)>,
    session_id: &str,
    requested: String,
    revision: Option<u64>,
) -> (u64, String) {
    match (revision, changes.get(session_id)) {
        (Some(revision), Some((latest, mode))) if *latest > revision => (*latest, mode.clone()),
        (Some(revision), _) => (revision, requested),
        (None, latest) => {
            let revision = latest.map_or(1, |(revision, _)| revision + 1);
            (revision, requested)
        }
    }
}

pub(super) async fn persist_interruption_with_store(
    host: Arc<ChatHost>,
    session_id: &str,
    turn_id: Option<String>,
    message_id: Option<String>,
    open: impl FnOnce() -> Result<Store> + Send + 'static,
) -> Result<Option<WireMessage>> {
    if turn_id.is_none() && message_id.is_none() {
        return Ok(None);
    }
    let session_id = session_id.to_string();
    crate::local::blocking::run(move || {
        let store = open()?;
        let _message = host.msg_write.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(turn_id) = turn_id {
            let _ = store.interrupt_chat_turn(&turn_id);
        }
        let Some(stored) = message_id
            .as_deref()
            .map(|id| store.get_chat_message(id))
            .transpose()?
            .flatten()
            .filter(|message| message.session_id == session_id)
        else {
            return Ok(None);
        };
        let mut assistant = stored_to_wire(&stored);
        assistant.completed_at = Some(now_ms());
        assistant.parts.retain(|part| part.id != "turn-retry");
        fail_running_compaction(&mut assistant.parts);
        let _ = store.upsert_chat_message(&StoredChatMessage {
            parts_json: serde_json::to_string(&assistant.parts)?,
            completed_at: assistant.completed_at,
            ..stored
        });
        Ok(Some(assistant))
    })
    .await?
}

/// Intermediate batch answers have no native ACK yet: failed writes remain retryable.
pub(super) async fn persist_partial_prompt_answer_with_store(
    host: Arc<ChatHost>,
    message_id: String,
    answer: PromptAnswer,
    open: impl FnOnce() -> Result<Store> + Send + 'static,
) -> Result<WireMessage> {
    crate::local::blocking::run(move || {
        let store = open()?;
        let _guard = host.msg_write.lock().unwrap_or_else(|e| e.into_inner());
        let stored = store
            .get_chat_message(&message_id)?
            .filter(|message| {
                message.session_id == answer.session_id && message.completed_at.is_none()
            })
            .ok_or_else(|| anyhow!("question batch is no longer running"))?;
        let mut message = stored_to_wire(&stored);
        let prompt = message
            .parts
            .iter_mut()
            .find(|part| part.id == answer.prompt_id)
            .and_then(|part| part.prompt.as_mut())
            .filter(|prompt| !prompt.resolved)
            .ok_or_else(|| anyhow!("question is no longer pending"))?;
        stamp_resolved(prompt, Some(&answer));
        store.upsert_chat_message(&StoredChatMessage {
            parts_json: serde_json::to_string(&message.parts)?,
            ..stored
        })?;
        Ok(message)
    })
    .await?
}

/// After the stopped turn's final reconciliation, close its native cards before
/// releasing Cancelling. Target one message, not the whole conversation history.
pub(super) async fn resolve_stopped_native_prompts_with_store(
    host: Arc<ChatHost>,
    session_id: &str,
    message_id: &str,
    open: impl FnOnce() -> Result<Store> + Send + 'static,
) -> Result<Option<WireMessage>> {
    let session_id = session_id.to_string();
    let message_id = message_id.to_string();
    crate::local::blocking::run(move || {
        let store = open()?;
        let _guard = host.msg_write.lock().unwrap_or_else(|e| e.into_inner());
        let Some(stored) = store
            .get_chat_message(&message_id)?
            .filter(|message| message.session_id == session_id && message.role == "assistant")
        else {
            return Ok(None);
        };
        let mut message = stored_to_wire(&stored);
        if !resolve_stale_prompts_in_parts(&mut message.parts, true) {
            return Ok(None);
        }
        store.upsert_chat_message(&StoredChatMessage {
            parts_json: serde_json::to_string(&message.parts)?,
            ..stored
        })?;
        Ok(Some(message))
    })
    .await?
}

/// Called by the owned interruption task after the active handle has stopped,
/// while its Cancelling slot and durable lease still exclude a replacement.
pub(super) async fn finalize_interrupted_usage_with_outcome_and_store(
    turn_id: &str,
    outcome: &'static str,
    open: impl FnOnce() -> Result<Store> + Send + 'static,
) -> Result<()> {
    let turn_id = turn_id.to_string();
    crate::local::blocking::run(move || open()?.finalize_turn_usage(&turn_id, outcome)).await?
}

#[cfg_attr(not(test), allow(dead_code))]
pub(super) async fn finalize_interrupted_usage_with_store(
    turn_id: &str,
    open: impl FnOnce() -> Result<Store> + Send + 'static,
) -> Result<()> {
    finalize_interrupted_usage_with_outcome_and_store(turn_id, "cancelled", open).await
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum StopMode {
    Cancel,
    /// Cut short by a quit, without waiting on the agent: shutdown kills it next and the
    /// next start resumes the turn.
    Shutdown,
}

pub(super) enum TurnSettlement {
    Completed,
    Failed {
        delivery: DeliveryState,
        kind: String,
        message: String,
        recovery_action: &'static str,
    },
}

/// Keep transition + accounting ordered within one bounded worker and reuse
/// its connection. The CAS must win before accounting can be finalized.
pub(super) async fn settle_turn_with_store(
    turn_id: &str,
    settlement: TurnSettlement,
    open: impl FnOnce() -> Result<Store> + Send + 'static,
) -> Result<bool> {
    let turn_id = turn_id.to_owned();
    crate::local::blocking::run(move || {
        let store = open()?;
        let (changed, outcome) = match settlement {
            TurnSettlement::Completed => (store.complete_chat_turn(&turn_id)?, "done"),
            TurnSettlement::Failed {
                delivery,
                kind,
                message,
                recovery_action,
            } => (
                store.fail_chat_turn(
                    &turn_id,
                    delivery.as_str(),
                    &kind,
                    &message,
                    Some(recovery_action),
                )?,
                "failed",
            ),
        };
        if changed {
            // Preserve the existing best-effort accounting contract. A usage
            // error must not make the caller forget its successful transition.
            let _ = store.finalize_turn_usage(&turn_id, outcome);
        }
        Ok(changed)
    })
    .await?
}
