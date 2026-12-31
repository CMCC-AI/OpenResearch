use super::*;

pub(super) fn new_queued_id() -> String {
    format!("q_{}", uuid::Uuid::new_v4())
}

/// Chip label for a parked message: its text, or an attachment count for an
/// image/file-only send (which carries no text to show).
pub(super) fn queued_label(m: &QueuedMessage) -> String {
    let display_text = m.transcript_text.as_deref().unwrap_or(&m.text);
    if !display_text.trim().is_empty() || m.images.is_empty() {
        return display_text.to_string();
    }
    let n = m.images.len();
    format!("{n} attachment{}", if n == 1 { "" } else { "s" })
}

pub(super) fn reset_exhausted_queued_message(message: &QueuedMessage) -> Option<QueuedMessage> {
    if !queued_delivery_exhausted(message) {
        return None;
    }
    let mut reset = message.clone();
    reset.dispatch_attempts = 0;
    reset.dispatch_error = None;
    reset.next_retry_at = None;
    Some(reset)
}

pub(super) fn queued_delivery_exhausted(message: &QueuedMessage) -> bool {
    message.dispatch_error.is_some() && message.next_retry_at.is_none()
}

pub(super) fn persisted_queue_delay(next_retry_at: Option<i64>, now: i64) -> Duration {
    Duration::from_millis(
        next_retry_at
            .map(|next| next.saturating_sub(now))
            .unwrap_or(0)
            .max(0) as u64,
    )
}

impl ChatHost {
    pub async fn is_busy(&self, session_id: &str) -> bool {
        self.turns.lock().await.contains_key(session_id)
    }

    /// Reserve only affected sessions, then run storage and worktree maintenance
    /// off the async scheduler without holding the global turn map.
    pub async fn while_idle<T>(
        &self,
        session_ids: &[String],
        f: impl FnOnce() -> Result<T> + Send + 'static,
    ) -> Result<T>
    where
        T: Send + 'static,
    {
        self.while_idle_with_store(session_ids, Store::open, f)
            .await
    }

    pub(super) async fn while_idle_with_store<T: Send + 'static>(
        &self,
        session_ids: &[String],
        open: impl FnOnce() -> Result<Store> + Send + 'static,
        f: impl FnOnce() -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let mut sessions = session_ids.to_vec();
        sessions.sort();
        sessions.dedup();
        let mut turns = self.turns.lock().await;
        let mut cleanup = Vec::new();
        for session in &sessions {
            if self.restarting.load(std::sync::atomic::Ordering::SeqCst)
                || turns.contains_key(session)
                || self
                    .deleting_sessions
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains(session)
            {
                return Err(anyhow!(
                    "Wait for the running chats to finish, then try again."
                ));
            }
            cleanup.push(
                self.cleanup_lock(session)
                    .try_lock_owned()
                    .map_err(|_| anyhow!("Wait for chat storage to finish, then try again."))?,
            );
        }
        let reservation_id = uuid::Uuid::new_v4().to_string();
        for session in &sessions {
            turns.insert(
                session.clone(),
                TurnState::Migrating {
                    reservation_id: reservation_id.clone(),
                },
            );
            self.emit("chat.busy", json!({"sessionId":session,"busy":true}));
        }
        let guard = IdleSessionGuard {
            turns: self.turns.clone(),
            events: self.events.clone(),
            sessions,
            reservation_id,
            cleanup,
        };
        drop(turns);
        crate::local::blocking::run(move || {
            let _guard = guard;
            if !_guard.sessions.is_empty() {
                let store = open()?;
                for session in &_guard.sessions {
                    if store.chat_turn_leased(session)? {
                        return Err(anyhow!(
                            "Wait for the running chats to finish, then try again."
                        ));
                    }
                }
            }
            f()
        })
        .await?
    }

    /// Background queue settlement may remain after the turn slot is freed.
    /// Migration callers must refuse it without waiting on synchronous SQL.
    pub fn queue_storage_busy(&self) -> bool {
        if !self
            .queue_cancellation_held
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty()
        {
            return true;
        }
        let Ok(_mutation) = self.queue_persistence.try_lock() else {
            return true;
        };
        !self
            .queue_dispatch_in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .is_empty()
    }

    /// Stop admitting new turns once shutdown or restart begins.
    pub fn stop_admitting(&self) {
        self.restarting
            .store(true, std::sync::atomic::Ordering::SeqCst);
    }

    /// Stop admitting turns if none is running, queued, or awaiting an answer. Every
    /// admission claims under the turn map's lock, so none can slip in after this check.
    pub async fn stop_admitting_if_idle(&self) -> bool {
        let turns = self.turns.lock().await;
        // A popped item can outlive its turn while storage settlement runs.
        // Never wait on this synchronous lock from the async restart path.
        let Ok(_queue_mutation) = self.queue_persistence.try_lock() else {
            return false;
        };
        let idle = turns.is_empty()
            && self
                .queue_cancellation_held
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_empty()
            && self.queued_count() == 0
            && self.pending_permission_count() == 0
            && self
                .queue_dispatch_in_flight
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_empty();
        if idle {
            self.restarting
                .store(true, std::sync::atomic::Ordering::SeqCst);
        }
        idle
    }

    // Callers serialize claims and releases under the turn-map lock. Do not
    // retain the synchronous token-map mutex while SQLite waits for storage.
    pub(super) fn claim_durable_turn_with_store(
        &self,
        session_id: &str,
        open: impl FnOnce() -> Result<Store>,
    ) -> Option<Store> {
        let held = {
            if self.restarting.load(std::sync::atomic::Ordering::SeqCst)
                || self.queue_cancellation_pending(session_id)
            {
                return None;
            }
            let durable = self.durable_turns.lock().unwrap_or_else(|e| e.into_inner());
            if durable.contains_key(session_id) {
                return None;
            }
            durable.values().cloned().collect::<Vec<_>>()
        };
        let token = uuid::Uuid::new_v4().to_string();
        let store = open().ok()?;
        if !matches!(store.claim_chat_turn(session_id, &token, &held), Ok(true)) {
            return None;
        }
        self.durable_turns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(session_id.to_string(), token);
        Some(store)
    }

    /// Claim tokens of this process's running turns, whose leases its own expiry must spare.
    pub(crate) fn held_turn_leases(&self) -> Vec<String> {
        self.durable_turns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .cloned()
            .collect()
    }

    /// Keep admission fenced until the captured lease has been released. The
    /// owned task also finishes cleanup if its caller stops awaiting it.
    pub(super) fn release_finished_turn_with_store(
        self: &Arc<Self>,
        turns: &mut HashMap<String, TurnState>,
        session_id: &str,
        session: Option<StoredChatSession>,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> tokio::task::JoinHandle<()> {
        let release_id = uuid::Uuid::new_v4().to_string();
        turns.insert(
            session_id.to_string(),
            TurnState::Releasing {
                release_id: release_id.clone(),
            },
        );
        let token = self
            .durable_turns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
        let host = self.clone();
        let session_id = session_id.to_string();
        tokio::spawn(async move {
            let lease_session = session_id.clone();
            // Preserve best-effort release, including on open failure. Never
            // open the database when this turn did not own a durable lease.
            let _ = crate::local::blocking::run(move || {
                if let Some(token) = token {
                    open()?.release_chat_turn(&lease_session, &token)?;
                }
                Ok::<_, anyhow::Error>(())
            })
            .await;
            let mut turns = host.turns.lock().await;
            if !matches!(turns.get(&session_id),
                Some(TurnState::Releasing { release_id: current }) if current == &release_id)
            {
                return;
            }
            turns.remove(&session_id);
            if let Some(session) = session {
                host.emit(
                    "chat.session",
                    json!({ "session": session_json(&session, false) }),
                );
            }
            host.emit(
                "chat.busy",
                json!({ "sessionId": session_id, "busy": false }),
            );
            drop(turns);
        })
    }

    pub(super) async fn renew_turn_leases_with_store(
        &self,
        data_dir_guard: tokio::sync::OwnedMutexGuard<()>,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<(tokio::sync::OwnedMutexGuard<()>, Vec<(String, String)>)> {
        let claims = self
            .durable_turns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if claims.is_empty() {
            return Ok((data_dir_guard, Vec::new()));
        }
        crate::local::blocking::renew_lease(move || {
            // Keep migration excluded until the actual SQLite worker finishes,
            // including when the watcher waiting for it is cancelled.
            let store = open()?;
            store.set_busy_timeout(Duration::from_secs(1))?;
            // One write-lock acquisition for the whole batch: a busy database
            // must not cost a separate timeout for every live session.
            let transaction = store.begin_immediate()?;
            let lost = claims
                .into_iter()
                .map(|(session_id, token)| {
                    store
                        .renew_chat_turn(&session_id, &token)
                        .map(|owned| (!owned).then_some((session_id, token)))
                })
                .collect::<Result<Vec<_>>>()?
                .into_iter()
                .flatten()
                .collect();
            transaction.commit()?;
            Ok((data_dir_guard, lost))
        })
        .await?
    }

    /// Acquire after the scan gate, before inspecting or moving the store.
    /// Heartbeats continue while a requested migration waits for long scans.
    pub async fn pause_turn_heartbeats(&self) -> tokio::sync::OwnedMutexGuard<()> {
        self.turn_lease_gate.clone().lock_owned().await
    }

    pub async fn watch_turn_leases(self: Arc<Self>) {
        self.watch_turn_leases_with_store(Duration::from_secs(3), || {
            Store::open_with_busy_timeout(Duration::from_secs(1))
        })
        .await;
    }

    pub(super) async fn watch_turn_leases_with_store(
        self: Arc<Self>,
        interval: Duration,
        open: impl Fn() -> Result<Store> + Clone + Send + 'static,
    ) {
        let mut interruptions: HashMap<(String, String), tokio::task::JoinHandle<()>> =
            HashMap::new();
        let mut last_attempt = std::time::Instant::now();
        loop {
            tokio::time::sleep(interval).await;
            interruptions.retain(|_, task| !task.is_finished());
            let guard = self.pause_turn_heartbeats().await;
            let now = std::time::Instant::now();
            let gap = now.duration_since(last_attempt);
            last_attempt = now;
            if gap > Duration::from_secs(10)
                && !self
                    .durable_turns
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .is_empty()
            {
                eprintln!("orx up: lease heartbeat delayed by {} ms", gap.as_millis());
            }
            let renewed = self.renew_turn_leases_with_store(guard, open.clone()).await;
            match renewed {
                Ok((guard, lost)) => {
                    drop(guard);
                    for (session, token) in lost {
                        interruptions
                            .entry((session.clone(), token.clone()))
                            .or_insert_with(|| {
                                let host = self.clone();
                                tokio::spawn(async move {
                                    if let Err(error) =
                                        host.interrupt_with_lease(&session, Some(&token)).await
                                    {
                                        eprintln!("orx up: lost lease interruption: {error}");
                                    }
                                })
                            });
                    }
                }
                Err(error) => eprintln!("orx up: lease heartbeat: {error}"),
            }
        }
    }

    pub fn begin_session_delete(&self, session_id: &str) -> Option<SessionDeletionLease> {
        let mut deleting = self
            .deleting_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if !deleting.insert(session_id.to_string()) {
            return None;
        }
        Some(SessionDeletionLease {
            deleting: self.deleting_sessions.clone(),
            session_id: session_id.to_string(),
        })
    }

    /// The session's parked messages, oldest first — for the reload snapshot.
    pub fn queued_items(&self, session_id: &str) -> Vec<Value> {
        self.queued
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(session_id)
            .map(|q| {
                q.iter()
                    .map(|m| {
                        let error = m.dispatch_error.clone().map(|mut error| {
                            cap_tool_text(&mut error);
                            error
                        });
                        json!({
                            "id": m.id,
                            "text": queued_label(m),
                            "planMode": m.overrides.plan_mode,
                            "dispatchState": if error.is_some() {
                                if m.next_retry_at.is_some() { "retrying" } else { "blocked" }
                            } else { "queued" },
                            "nextRetryAt": m.next_retry_at,
                            "error": error,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    pub(super) fn queued_json(&self, session_id: &str) -> Value {
        json!({ "sessionId": session_id, "items": self.queued_items(session_id) })
    }

    pub(super) fn emit_queued(&self, session_id: &str) {
        self.emit("chat.queued", self.queued_json(session_id));
    }

    pub(super) async fn refresh_queue_for_dispatch(
        self: &Arc<Self>,
        mut guard: TurnGuard,
    ) -> Result<Option<TurnGuard>> {
        let host = self.clone();
        let session_id = guard.session_id.clone();
        // Failed/cancelled refreshes wait for the existing lease reconciliation
        // sweep instead of immediately draining the same cached queue again.
        guard.drain_queued_on_release = false;
        let refreshed = self
            .reserved_store_phase(guard, move |store| {
                let _mutation = host
                    .queue_persistence
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                host.refresh_persisted_queue_rows_locked(&session_id, || {
                    store.list_queued_chat_messages_for_session(&session_id)
                })
            })
            .await?;
        Ok(refreshed.map(|((), mut guard)| {
            guard.drain_queued_on_release = true;
            guard
        }))
    }

    pub(super) async fn refresh_persisted_queue_async_with_store(
        self: &Arc<Self>,
        session_id: &str,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<()> {
        let host = self.clone();
        let session_id = session_id.to_owned();
        crate::local::blocking::run(move || {
            let _mutation = host
                .queue_persistence
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            host.refresh_persisted_queue_with_open_locked(&session_id, open)
        })
        .await?
    }

    pub(super) fn refresh_persisted_queue_with_open_locked(
        &self,
        session_id: &str,
        open: impl FnOnce() -> Result<Store>,
    ) -> Result<()> {
        self.refresh_persisted_queue_rows_locked(session_id, || {
            open()?.list_queued_chat_messages_for_session(session_id)
        })
    }

    pub(super) fn refresh_persisted_queue_rows_locked(
        &self,
        session_id: &str,
        read: impl FnOnce() -> Result<Vec<StoredQueuedChatMessage>>,
    ) -> Result<()> {
        if self.queue_cancellation_pending(session_id) {
            return Err(anyhow!("queued messages are being cancelled"));
        }
        let in_flight = self
            .queue_dispatch_in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(session_id)
            .cloned();
        let restored = read()?
            .into_iter()
            .filter_map(|row| serde_json::from_str::<QueuedMessage>(&row.payload_json).ok())
            .filter(|message| in_flight.as_deref() != Some(message.id.as_str()))
            .collect::<VecDeque<_>>();
        let exhausted = restored.front().is_some_and(queued_delivery_exhausted);
        let mut queued = self.queued.lock().unwrap_or_else(|e| e.into_inner());
        if restored.is_empty() {
            queued.remove(session_id);
        } else {
            queued.insert(session_id.to_string(), restored);
        }
        drop(queued);
        if in_flight.is_none() {
            let mut suppressed = self
                .queue_dispatch_suppressed
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if exhausted {
                suppressed.insert(session_id.to_string());
            } else {
                suppressed.remove(session_id);
            }
        }
        self.emit_queued(session_id);
        Ok(())
    }

    pub fn resume_persisted_queues(self: &Arc<Self>) {
        if self
            .resuming_quit_turns
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return;
        }
        let candidates = {
            let queued = self.queued.lock().unwrap_or_else(|e| e.into_inner());
            queued
                .iter()
                .filter_map(|(session_id, queue)| {
                    let item = queue.front()?;
                    Some((
                        session_id.clone(),
                        item.next_retry_at,
                        queued_delivery_exhausted(item),
                    ))
                })
                .collect::<Vec<_>>()
        };
        let pending = candidates
            .into_iter()
            .filter_map(|(session_id, next_retry_at, exhausted)| {
                if exhausted
                    || self.queue_cancellation_pending(&session_id)
                    || self
                        .queue_dispatch_suppressed
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .contains(&session_id)
                {
                    None
                } else {
                    Some((session_id, persisted_queue_delay(next_retry_at, now_ms())))
                }
            })
            .collect::<Vec<_>>();
        for (session_id, delay) in pending {
            let host = self.clone();
            tokio::spawn(async move {
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
                let should_drain = {
                    let turns = host.turns.clone().lock_owned().await;
                    if host
                        .deleting_sessions
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .contains(&session_id)
                        || turns.contains_key(&session_id)
                    {
                        false
                    } else if let Some((guard, mut turns)) =
                        TurnGuard::claim_locked_with_store(&host, &session_id, turns, Store::open)
                            .await
                    {
                        turns.insert(session_id.clone(), TurnState::Draining);
                        guard.defuse();
                        true
                    } else {
                        false
                    }
                };
                if should_drain {
                    host.drain_queue(&session_id).await;
                }
            });
        }
    }

    pub async fn reconcile_expired_turn_leases(
        self: &Arc<Self>,
        data_dir_guard: tokio::sync::OwnedMutexGuard<()>,
    ) -> Result<()> {
        self.reconcile_expired_turn_leases_with_store(data_dir_guard, Store::open)
            .await
    }

    pub(super) async fn reconcile_expired_turn_leases_with_store(
        self: &Arc<Self>,
        data_dir_guard: tokio::sync::OwnedMutexGuard<()>,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<()> {
        let host = self.clone();
        crate::local::blocking::run(move || {
            // Directory migration must wait for the actual worker, even when
            // its async waiter is cancelled during SQLite recovery.
            let _data_dir_guard = data_dir_guard;
            let store = open()?;
            let turns = store.reconcile_expired_unfinished_chat_turns(&host.held_turn_leases())?;
            for (session_id, message) in materialize_unfinished_turns(&store, turns)? {
                host.emit("chat.message", message_json(&message, &session_id));
            }
            host.resume_persisted_queues();
            Ok(())
        })
        .await?
    }

    /// Register the running turn's steering sink. The returned guard
    /// deregisters on drop (including task abort mid-turn), so a send between
    /// turns can never be handed to a dead turn.
    pub(super) fn register_steering(
        self: &Arc<Self>,
        session_id: &str,
        tx: mpsc::UnboundedSender<SteerMessage>,
        settings: TurnSettings,
    ) -> SteerRoute {
        self.steering
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                session_id.to_string(),
                SteerSink {
                    tx: tx.clone(),
                    settings,
                },
            );
        SteerRoute {
            host: self.clone(),
            session_id: session_id.to_string(),
            tx,
        }
    }

    /// Park a steer the running turn could not take — an app-server that
    /// rejects `turn/steer`, a dead child, a turn that ended underneath the
    /// send. It becomes an ordinary queued message (chip and all) so the text
    /// still runs when the turn ends instead of vanishing.
    pub fn park_steer(&self, session_id: &str, message: SteerMessage) -> Result<()> {
        let store = Store::open()?;
        self.park_steer_with_store(session_id, message, &store)
    }

    pub(super) fn park_steer_with_store(
        &self,
        session_id: &str,
        message: SteerMessage,
        store: &Store,
    ) -> Result<()> {
        let _mutation = self
            .queue_persistence
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if self.queue_cancellation_pending(session_id)
            || self
                .deleting_sessions
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(session_id)
        {
            return Ok(());
        }
        let registered = message.submission.is_some();
        let queued = if let Some(queued) = message.submission {
            *queued
        } else {
            let overrides = TurnOverrides::default();
            let request_hash = turn_request_hash(
                &[AnnotatedText {
                    text: message.display.clone(),
                    annotations: Vec::new(),
                }],
                &TranscriptDisplay {
                    text: None,
                    annotations: None,
                    record_user_message: true,
                },
                &overrides,
                &TurnAttachments::Uploaded(Vec::new()),
            )?;
            QueuedMessage {
                id: new_queued_id(),
                client_turn_id: format!("ct_{}", uuid::Uuid::new_v4()),
                request_hash,
                text: message.display,
                transcript_text: None,
                overrides,
                images: Vec::new(),
                annotations: Vec::new(),
                dispatch_attempts: 0,
                dispatch_error: None,
                next_retry_at: None,
            }
        };
        let payload_json = serde_json::to_string(&queued)?;
        let stored = StoredQueuedChatMessage {
            id: queued.id.clone(),
            session_id: session_id.to_string(),
            client_turn_id: queued.client_turn_id.clone(),
            request_hash: queued.request_hash.clone(),
            payload_json,
            created_at: now_ms(),
        };
        if registered {
            if !store.park_chat_steer(&stored)? {
                return Ok(());
            }
        } else {
            store.insert_queued_chat_message(&stored)?;
        }
        self.queued
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(session_id.to_string())
            .or_default()
            .push_back(queued);
        self.emit_queued(session_id);
        Ok(())
    }

    /// Drop every parked message for a session (user Stop / delete). Emits an
    /// empty `chat.queued` only if there was something to clear.
    pub fn clear_queue(&self, session_id: &str) -> Result<()> {
        self.clear_queue_inner(session_id, false)
    }

    pub(super) fn clear_queue_inner(
        &self,
        session_id: &str,
        hold_cancellation: bool,
    ) -> Result<()> {
        self.clear_queue_inner_with_store(session_id, hold_cancellation, Store::open)
    }

    pub(super) fn hold_queue_cancellation(&self, session_id: &str) {
        let mut held = self
            .queue_cancellation_held
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *held.entry(session_id.to_string()).or_default() += 1;
        self.queue_dispatch_cancelled
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(session_id.to_string());
    }

    pub(super) fn queue_cancellation_pending(&self, session_id: &str) -> bool {
        self.queue_cancellation_held
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(session_id)
            || self
                .queue_dispatch_cancelled
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(session_id)
    }

    pub(super) fn clear_queue_inner_with_store(
        &self,
        session_id: &str,
        hold_cancellation: bool,
        open: impl FnOnce() -> Result<Store>,
    ) -> Result<()> {
        let _mutation = self
            .queue_persistence
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if hold_cancellation {
            self.hold_queue_cancellation(session_id);
        }
        self.queue_dispatch_cancelled
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(session_id.to_string());
        self.queue_dispatch_suppressed
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
        if let Err(error) =
            open().and_then(|store| store.delete_queued_chat_messages_for_session(session_id))
        {
            if !hold_cancellation
                && !self
                    .queue_cancellation_held
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains_key(session_id)
                && !self
                    .queue_dispatch_in_flight
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains_key(session_id)
            {
                self.queue_dispatch_cancelled
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(session_id);
            }
            return Err(error);
        }
        let had = self
            .queued
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id)
            .is_some_and(|q| !q.is_empty());
        if had {
            self.emit_queued(session_id);
        }
        if !hold_cancellation
            && !self
                .queue_cancellation_held
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains_key(session_id)
            && !self
                .queue_dispatch_in_flight
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains_key(session_id)
        {
            self.queue_dispatch_cancelled
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(session_id);
        }
        Ok(())
    }

    pub(super) fn release_queue_cancellation_if_idle(&self, session_id: &str) {
        let _mutation = self
            .queue_persistence
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let mut held = self
            .queue_cancellation_held
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(count) = held.get_mut(session_id) {
            *count -= 1;
            if *count > 0 {
                return;
            }
            held.remove(session_id);
        }
        drop(held);
        if !self
            .queue_dispatch_in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(session_id)
        {
            self.queue_dispatch_cancelled
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(session_id);
        }
    }

    /// Remove one parked message by id (the ✕ on a queued chip).
    pub fn cancel_queued(self: &Arc<Self>, session_id: &str, item_id: &str) -> Result<bool> {
        self.cancel_queued_with_store(session_id, item_id, Store::open)
    }

    /// Update the text of one parked message before it is dispatched (`#1363`).
    pub fn edit_queued(
        self: &Arc<Self>,
        session_id: &str,
        item_id: &str,
        text: &str,
    ) -> Result<bool> {
        self.edit_queued_with_store(session_id, item_id, text, Store::open)
    }

    pub(super) fn edit_queued_with_store(
        self: &Arc<Self>,
        session_id: &str,
        item_id: &str,
        text: &str,
        open: impl FnOnce() -> Result<Store>,
    ) -> Result<bool> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Ok(false);
        }
        let _mutation = self
            .queue_persistence
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if self.queue_cancellation_pending(session_id)
            || self
                .queue_dispatch_in_flight
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(session_id)
                .is_some_and(|active| active == item_id)
        {
            return Ok(false);
        }
        let updated = {
            let map = self.queued.lock().unwrap_or_else(|e| e.into_inner());
            let Some(mut item) = map
                .get(session_id)
                .and_then(|queue| queue.iter().find(|m| m.id == item_id))
                .cloned()
            else {
                return Ok(false);
            };
            let was_blocked = queued_delivery_exhausted(&item);
            item.text = trimmed.to_string();
            item.transcript_text = None;
            item.request_hash = turn_request_hash(
                &[AnnotatedText {
                    text: item.text.clone(),
                    annotations: item.annotations.clone(),
                }],
                &TranscriptDisplay {
                    text: None,
                    annotations: None,
                    record_user_message: true,
                },
                &item.overrides,
                &TurnAttachments::Uploaded(item.images.clone()),
            )?;
            if was_blocked || item.dispatch_error.is_some() {
                item.dispatch_attempts = 0;
                item.dispatch_error = None;
                item.next_retry_at = None;
            }
            (item, was_blocked)
        };
        let (item, was_blocked) = updated;
        let payload_json = serde_json::to_string(&item)?;
        let store = open()?;
        store.update_queued_chat_message(item_id, &payload_json)?;
        {
            let mut map = self.queued.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(slot) = map
                .get_mut(session_id)
                .and_then(|queue| queue.iter_mut().find(|m| m.id == item_id))
            {
                *slot = item;
            }
        }
        if was_blocked {
            self.queue_dispatch_suppressed
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(session_id);
        }
        drop(_mutation);
        self.emit_queued(session_id);
        if was_blocked {
            self.resume_persisted_queues();
        }
        Ok(true)
    }

    pub(super) fn cancel_queued_with_store(
        self: &Arc<Self>,
        session_id: &str,
        item_id: &str,
        open: impl FnOnce() -> Result<Store>,
    ) -> Result<bool> {
        let _mutation = self
            .queue_persistence
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let store = open()?;
        let exists = self
            .queued
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(session_id)
            .is_some_and(|queue| queue.iter().any(|message| message.id == item_id));
        if !exists {
            return Ok(false);
        }
        // queue_persistence keeps the snapshot stable; readers need not wait
        // for SQLite before seeing the last committed in-memory queue.
        store.delete_queued_chat_message(item_id)?;
        let (removed, exhausted_head) = {
            let mut map = self.queued.lock().unwrap_or_else(|e| e.into_inner());
            let q = map
                .get_mut(session_id)
                .expect("queue mutation is serialized");
            let before = q.len();
            q.retain(|m| m.id != item_id);
            let removed = q.len() != before;
            if q.is_empty() {
                map.remove(session_id);
            }
            let exhausted_head = map
                .get(session_id)
                .and_then(|queue| queue.front())
                .is_some_and(queued_delivery_exhausted);
            (removed, exhausted_head)
        };
        if removed
            && !self
                .queue_dispatch_in_flight
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains_key(session_id)
            && !self.queue_cancellation_pending(session_id)
        {
            let mut suppressed = self
                .queue_dispatch_suppressed
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if exhausted_head {
                suppressed.insert(session_id.to_string());
            } else {
                suppressed.remove(session_id);
            }
        }
        drop(_mutation);
        if removed {
            self.emit_queued(session_id);
            self.resume_persisted_queues();
        }
        Ok(removed)
    }

    /// Reset an exhausted queued delivery and resume the same persisted item.
    pub fn retry_queued(self: &Arc<Self>, session_id: &str, item_id: &str) -> Result<bool> {
        self.retry_queued_with_store(session_id, item_id, Store::open)
    }

    pub(super) fn retry_queued_with_store(
        self: &Arc<Self>,
        session_id: &str,
        item_id: &str,
        open: impl FnOnce() -> Result<Store>,
    ) -> Result<bool> {
        let _mutation = self
            .queue_persistence
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if self
            .queue_dispatch_in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains_key(session_id)
            || self.queue_cancellation_pending(session_id)
        {
            return Ok(false);
        }
        let store = open()?;
        let reset = {
            let map = self.queued.lock().unwrap_or_else(|e| e.into_inner());
            let Some(head) = map.get(session_id).and_then(|queue| queue.front()) else {
                return Ok(false);
            };
            if head.id != item_id {
                return Ok(false);
            }
            let Some(reset) = reset_exhausted_queued_message(head) else {
                return Ok(false);
            };
            reset
        };
        store.update_queued_chat_message(item_id, &serde_json::to_string(&reset)?)?;
        *self
            .queued
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_mut(session_id)
            .and_then(|queue| queue.front_mut())
            .expect("queue mutation is serialized") = reset;
        self.queue_dispatch_suppressed
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
        drop(_mutation);
        self.emit_queued(session_id);
        self.resume_persisted_queues();
        Ok(true)
    }

    /// Dispatch the oldest parked message into a slot its releaser left
    /// `Draining`. An idle slot is left alone: claiming it just to look would
    /// refuse a fork or send that lands in between. Each queued request keeps
    /// its browser idempotency key and becomes one durable turn in original
    /// order. Boxed return: `drain_queue` →
    /// `send_message_showing` → (spawned) `drain_queue` is an async recursion
    /// cycle the auto-`Send` solver can't close on its own, so we assert the
    /// boxed future is `Send` to break it.
    pub(super) fn drain_queue<'a>(
        self: &'a Arc<Self>,
        session_id: &'a str,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            let Some(mut guard) = ({
                let mut turns = self.turns.lock().await;
                matches!(turns.get(session_id), Some(TurnState::Draining))
                    .then(|| TurnGuard::reserve(self, session_id, &mut turns))
            }) else {
                return;
            };
            match self.refresh_queue_for_dispatch(guard).await {
                Ok(Some(refreshed)) => guard = refreshed,
                Ok(None) => return,
                Err(err) => {
                    eprintln!(
                        "orx: could not refresh queued chat messages for {session_id}: {err}"
                    );
                    return;
                }
            }
            let host = self.clone();
            let owned_session = session_id.to_string();
            let popped = crate::local::blocking::run(move || {
                let session_id = owned_session.as_str();
                let _mutation = host
                    .queue_persistence
                    .lock()
                    .unwrap_or_else(|e| e.into_inner());
                let cancelled = host.queue_cancellation_pending(session_id);
                let suppressed = host
                    .queue_dispatch_suppressed
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .contains(session_id);
                if cancelled || suppressed {
                    (None, None)
                } else {
                    let mut map = host.queued.lock().unwrap_or_else(|e| e.into_inner());
                    let item = map.get_mut(session_id).and_then(VecDeque::pop_front);
                    if map.get(session_id).is_some_and(VecDeque::is_empty) {
                        map.remove(session_id);
                    }
                    let cleanup = item.as_ref().map(|item| {
                        QueueDispatchGuard::begin_locked(host.clone(), session_id, &item.id)
                    });
                    if item.is_some() {
                        host.queue_dispatch_suppressed
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .insert(session_id.to_string());
                    }
                    (item, cleanup)
                }
            })
            .await;
            let (item, dispatch_cleanup) = match popped {
                Ok(value) => value,
                Err(error) => {
                    eprintln!("orx: could not pop queued message: {error}");
                    return;
                }
            };
            let Some(item) = item else {
                guard.release().await;
                return;
            };
            let dispatch_cleanup = dispatch_cleanup.expect("popped queue item has cleanup");
            let overrides = item.overrides.clone();
            // Apply Plan once in the normal settings phase, after the client
            // turn idempotency check and with the usual revision resolution.
            self.emit_queued(session_id);
            let messages = vec![AnnotatedText {
                text: item.text.clone(),
                annotations: item.annotations.clone(),
            }];
            let send_result = self
                .send_message_showing(
                    session_id,
                    SendTurnRequest {
                        messages,
                        prepared_input: None,
                        replace_settings: false,
                        transcript: TranscriptDisplay {
                            text: item.transcript_text.clone(),
                            annotations: None,
                            record_user_message: true,
                        },
                        overrides,
                        images: TurnAttachments::Uploaded(item.images.clone()),
                        admission: TurnAdmission::Preclaimed(guard),
                        client_turn_id: Some(item.client_turn_id.clone()),
                        request_hash: Some(item.request_hash.clone()),
                    },
                )
                .await;
            if let Err(error) = self
                .settle_queue_dispatch_with_store(
                    session_id,
                    item,
                    dispatch_cleanup,
                    send_result,
                    Store::open,
                )
                .await
            {
                eprintln!("orx up: queued-message settlement failed: {error}");
            }
        })
    }

    pub(super) async fn settle_queue_dispatch_with_store(
        self: &Arc<Self>,
        session_id: &str,
        item: QueuedMessage,
        mut dispatch_cleanup: QueueDispatchGuard,
        send_result: Result<TurnSubmission>,
        mut open: impl FnMut() -> Result<Store> + Send + 'static,
    ) -> Result<()> {
        let host = self.clone();
        let session = session_id.to_string();
        // Settlement owns the popped item and dispatch guard. Cancelling a
        // drain waiter must not strand cleanup or abandon the retry schedule.
        tokio::spawn(async move {
            crate::local::blocking::run(move || {
                let session_id = session.as_str();
                match send_result {
                    Ok(TurnSubmission::NotStarted) => {
                        let requeued = {
                            let _mutation = host
                                .queue_persistence
                                .lock()
                                .unwrap_or_else(|e| e.into_inner());
                            let cancelled = host.queue_cancellation_pending(session_id);
                            let deleting = host
                                .deleting_sessions
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .contains(session_id);
                            dispatch_cleanup.finish_locked(true);
                            !cancelled
                                && !deleting
                                && host
                                    .refresh_persisted_queue_with_open_locked(session_id, &mut open)
                                    .is_ok()
                        };
                        if requeued {
                            host.resume_persisted_queues();
                        }
                    }
                    Ok(_) => {
                        {
                            let _mutation = host
                                .queue_persistence
                                .lock()
                                .unwrap_or_else(|e| e.into_inner());
                            dispatch_cleanup.finish_locked(true);
                            if let Ok(store) = open() {
                                let _ = store.delete_queued_chat_message(&item.id);
                            }
                        }
                        host.resume_persisted_queues();
                    }
                    Err(err) => {
                        let _mutation = host
                            .queue_persistence
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        let cancelled = host.queue_cancellation_pending(session_id);
                        let deleting = host
                            .deleting_sessions
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .contains(session_id);
                        if cancelled || deleting {
                            dispatch_cleanup.finish_locked(true);
                            return;
                        }
                        // queue_persistence serializes mutations; keep the
                        // suppression value, not its global mutex, across SQL.
                        let mut item = item;
                        item.dispatch_attempts += 1;
                        let mut dispatch_error = err.to_string();
                        cap_tool_text(&mut dispatch_error);
                        item.dispatch_error = Some(dispatch_error);
                        let retry_delay = crate::local::harness::orx_retry_delay(
                            &item.client_turn_id,
                            item.dispatch_attempts,
                            None,
                        );
                        item.next_retry_at =
                            retry_delay.map(|delay| now_ms() + delay.as_millis() as i64);
                        if let Ok(store) = open() {
                            if let Ok(payload) = serde_json::to_string(&item) {
                                let _ = store.update_queued_chat_message(&item.id, &payload);
                            }
                        }
                        let retry_identity = (item.id.clone(), item.next_retry_at);
                        let mut queued = host.queued.lock().unwrap_or_else(|e| e.into_inner());
                        let queue = queued.entry(session_id.to_string()).or_default();
                        queue.push_front(item);
                        drop(queued);
                        dispatch_cleanup.finish_locked(false);
                        host.emit_queued(session_id);
                        eprintln!("orx up: queued-message dispatch blocked: {err}");
                        if let Some(delay) = retry_delay {
                            let host = host.clone();
                            let session_id = session_id.to_string();
                            tokio::spawn(async move {
                                tokio::time::sleep(delay).await;
                                let still_pending = host
                                    .queued
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .get(&session_id)
                                    .and_then(|queue| queue.front())
                                    .is_some_and(|item| {
                                        (item.id.as_str(), item.next_retry_at)
                                            == (retry_identity.0.as_str(), retry_identity.1)
                                    });
                                if !still_pending {
                                    return;
                                }
                                host.queue_dispatch_suppressed
                                    .lock()
                                    .unwrap_or_else(|e| e.into_inner())
                                    .remove(&session_id);
                                let should_drain = {
                                    let turns = host.turns.clone().lock_owned().await;
                                    if host
                                        .deleting_sessions
                                        .lock()
                                        .unwrap_or_else(|e| e.into_inner())
                                        .contains(&session_id)
                                        || turns.contains_key(&session_id)
                                    {
                                        false
                                    } else if let Some((guard, mut turns)) =
                                        TurnGuard::claim_locked_with_store(
                                            &host,
                                            &session_id,
                                            turns,
                                            Store::open,
                                        )
                                        .await
                                    {
                                        turns.insert(session_id.clone(), TurnState::Draining);
                                        guard.defuse();
                                        true
                                    } else {
                                        false
                                    }
                                };
                                if should_drain {
                                    host.drain_queue(&session_id).await;
                                }
                            });
                        }
                    }
                }
            })
            .await
        })
        .await
        .map_err(|error| anyhow!("queue settlement task failed: {error}"))?
    }
}
