use super::*;

/// Reserves a session's turn slot for the duration of `send_message`'s setup.
/// `claim` inserts a `None` reservation under the `turns` lock iff the session
/// isn't already busy — closing the check-then-insert race. On drop (early
/// error / panic) it clears the reservation; call `defuse` once the real abort
/// handle has replaced it so the running turn's slot survives.
pub(super) struct TurnGuard {
    pub(super) host: Arc<ChatHost>,
    pub(super) session_id: String,
    pub(super) armed: bool,
    pub(super) reservation_id: String,
    pub(super) store: Option<Box<Store>>,
    pub(super) admitted_turn: Option<String>,
    pub(super) unstarted_usage: Option<String>,
    pub(super) drain_queued_on_release: bool,
}

pub struct SessionDeletionLease {
    pub(super) deleting: Arc<std::sync::Mutex<HashSet<String>>>,
    pub(super) session_id: String,
}

/// Held by the actual maintenance worker, including after its waiter is cancelled.
pub(super) struct IdleSessionGuard {
    pub(super) turns: Arc<Mutex<HashMap<String, TurnState>>>,
    pub(super) events: broadcast::Sender<(&'static str, Value)>,
    pub(super) sessions: Vec<String>,
    pub(super) reservation_id: String,
    pub(super) cleanup: Vec<tokio::sync::OwnedMutexGuard<()>>,
}

impl Drop for IdleSessionGuard {
    fn drop(&mut self) {
        let sessions = std::mem::take(&mut self.sessions);
        let reservation_id = self.reservation_id.clone();
        let cleanup = std::mem::take(&mut self.cleanup);
        let events = self.events.clone();
        let clear = move |turns: &mut HashMap<String, TurnState>| {
            for session in sessions {
                if matches!(turns.get(&session), Some(TurnState::Migrating { reservation_id: current }) if current == &reservation_id)
                {
                    turns.remove(&session);
                    let _ = events.send(("chat.busy", json!({"sessionId":session,"busy":false})));
                }
            }
            drop(cleanup);
        };
        if let Ok(mut turns) = self.turns.try_lock() {
            clear(&mut turns);
        } else {
            let turns = self.turns.clone();
            tokio::spawn(async move { clear(&mut *turns.lock().await) });
        }
    }
}

impl Drop for SessionDeletionLease {
    fn drop(&mut self) {
        self.deleting
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.session_id);
    }
}

impl TurnGuard {
    pub(super) fn reserve(
        host: &Arc<ChatHost>,
        session_id: &str,
        turns: &mut HashMap<String, TurnState>,
    ) -> Self {
        let reservation_id = uuid::Uuid::new_v4().to_string();
        turns.insert(
            session_id.to_string(),
            TurnState::Reserved {
                turn_id: None,
                reservation_id: reservation_id.clone(),
            },
        );
        Self {
            host: host.clone(),
            session_id: session_id.to_string(),
            armed: true,
            reservation_id,
            store: None,
            admitted_turn: None,
            unstarted_usage: None,
            drain_queued_on_release: true,
        }
    }

    /// Publish a reservation before storage starts, then fence its lease with
    /// the session cleanup gate. Other sessions never wait on this SQL claim.
    pub(super) async fn claim_locked_with_store(
        host: &Arc<ChatHost>,
        session_id: &str,
        mut turns: tokio::sync::OwnedMutexGuard<HashMap<String, TurnState>>,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Option<(
        Self,
        tokio::sync::OwnedMutexGuard<HashMap<String, TurnState>>,
    )> {
        if host.queue_cancellation_pending(session_id) {
            return None;
        }
        // Never wait on a session gate while holding the global turn map.
        let cleanup = host.cleanup_lock(session_id).try_lock_owned().ok()?;
        let mut guard = Self::reserve(host, session_id, &mut turns);
        drop(turns);
        let worker_host = host.clone();
        let session_id = session_id.to_string();
        let (guard, cleanup, claimed) = crate::local::blocking::run(move || {
            let store = worker_host.claim_durable_turn_with_store(&session_id, open);
            let claimed = store.is_some();
            guard.store = store.map(Box::new);
            if !claimed {
                let mut turns = worker_host.turns.blocking_lock();
                if matches!(turns.get(&session_id), Some(TurnState::Reserved { reservation_id, .. }) if reservation_id == &guard.reservation_id) {
                    turns.remove(&session_id);
                }
                // No durable lease was obtained and no busy event was emitted.
                guard.armed = false;
            }
            (guard, cleanup, claimed)
        })
        .await
        .ok()?;
        if !claimed {
            return None;
        }
        let turns = host.turns.clone().lock_owned().await;
        drop(cleanup);
        Some((guard, turns))
    }

    /// `Some` if the slot was free and is now reserved; `None` if already busy.
    pub(super) async fn claim(
        host: &Arc<ChatHost>,
        session_id: &str,
        overrides: Option<&mut TurnOverrides>,
    ) -> Option<Self> {
        if host
            .deleting_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(session_id)
        {
            return None;
        }
        let turns = host.turns.clone().lock_owned().await;
        if host
            .deleting_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(session_id)
            || turns.contains_key(session_id)
        {
            return None;
        }
        let (guard, turns) =
            Self::claim_locked_with_store(host, session_id, turns, Store::open).await?;
        drop(turns);
        if let Some(overrides) = overrides {
            let mut plan_changes = host.plan_changes.session(session_id).lock_owned().await;
            let mut permission_changes = host
                .permission_changes
                .session(session_id)
                .lock_owned()
                .await;
            stamp_turn_revisions(
                overrides,
                session_id,
                &mut plan_changes,
                &mut permission_changes,
            );
        }
        Some(guard)
    }

    /// Reserve a wake-up turn only when no turn or queued user message exists.
    pub(super) async fn claim_hidden(host: &Arc<ChatHost>, session_id: &str) -> Option<Self> {
        if host
            .deleting_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(session_id)
        {
            return None;
        }
        let turns = host.turns.clone().lock_owned().await;
        if host
            .deleting_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(session_id)
            || turns.contains_key(session_id)
            || host
                .queued
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(session_id)
                .is_some_and(|messages| !messages.is_empty())
        {
            return None;
        }
        let (guard, _turns) =
            Self::claim_locked_with_store(host, session_id, turns, Store::open).await?;
        Some(guard)
    }

    /// Hand ownership of the slot to the spawned turn — stop clearing it on drop.
    pub(super) fn defuse(mut self) {
        self.armed = false;
    }

    pub(super) async fn release(&mut self) {
        if let Some(task) = self.spawn_release() {
            let _ = task.await;
        }
    }

    pub(super) fn spawn_release(&mut self) -> Option<tokio::task::JoinHandle<()>> {
        if !self.armed {
            return None;
        }
        self.armed = false;
        let host = self.host.clone();
        let session_id = self.session_id.clone();
        let reservation_id = self.reservation_id.clone();
        let admitted = self.admitted_turn.take();
        let unstarted_usage = self.unstarted_usage.take();
        let store = self.store.take();
        let drain_queued_on_release = self.drain_queued_on_release;
        Some(tokio::spawn(async move {
            let drain_queued = {
                let _cleanup = host.cleanup_lock(&session_id).lock_owned().await;
                let owns_slot = matches!(host.turns.lock().await.get(&session_id), Some(TurnState::Reserved { reservation_id: current, .. }) if current == &reservation_id);
                let store = if let Some(store) = store {
                    if unstarted_usage.is_some() || (owns_slot && admitted.is_some()) {
                        crate::local::blocking::run(move || {
                            if let Some(id) = unstarted_usage {
                                let _ = store.cancel_unstarted_usage_execution(&id);
                            }
                            if owns_slot {
                                if let Some(turn_id) = admitted {
                                    let _ = store.interrupt_chat_turn(&turn_id);
                                }
                            }
                            store
                        })
                        .await
                        .ok()
                    } else {
                        Some(store)
                    }
                } else {
                    None
                };
                if !owns_slot {
                    return;
                }
                let mut turns = host.turns.lock().await;
                if !matches!(turns.get(&session_id), Some(TurnState::Reserved { reservation_id: current, .. }) if current == &reservation_id)
                {
                    return;
                }
                let drain_queued = drain_queued_on_release
                    && !host
                        .queue_dispatch_suppressed
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .contains(&session_id)
                    && !host.queue_cancellation_pending(&session_id)
                    && host
                        .queued
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .get(&session_id)
                        .is_some_and(|queue| !queue.is_empty());
                if drain_queued {
                    turns.insert(session_id.clone(), TurnState::Draining);
                    // Publish busy before unlocking so a successor turn cannot overtake it.
                    host.emit(
                        "chat.busy",
                        json!({ "sessionId": &session_id, "busy": true }),
                    );
                } else {
                    let release = host.release_finished_turn_with_store(
                        &mut turns,
                        &session_id,
                        None,
                        move || match store {
                            Some(store) => Ok(*store),
                            None => Store::open(),
                        },
                    );
                    drop(turns);
                    let _ = release.await;
                    return;
                }
                drain_queued
            };
            if drain_queued {
                host.drain_queue(&session_id).await;
            }
        }))
    }
}

impl Drop for TurnGuard {
    fn drop(&mut self) {
        self.spawn_release();
    }
}

/// RAII registration of a turn's steering sink. An aborted turn's guard can
/// drop *after* a successor turn registered its own, so drop only detaches its
/// own channel (the `same_channel` discipline `TurnRoute` uses for events).
pub(super) struct SteerRoute {
    pub(super) host: Arc<ChatHost>,
    pub(super) session_id: String,
    pub(super) tx: mpsc::UnboundedSender<SteerMessage>,
}

impl Drop for SteerRoute {
    fn drop(&mut self) {
        let mut steering = self.host.steering.lock().unwrap_or_else(|e| e.into_inner());
        if steering
            .get(&self.session_id)
            .is_some_and(|sink| sink.tx.same_channel(&self.tx))
        {
            steering.remove(&self.session_id);
        }
    }
}
