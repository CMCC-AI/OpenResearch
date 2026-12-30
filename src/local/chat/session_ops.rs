use super::*;

/// Stable machine-readable marker for active-study delete rejection.
pub(crate) const RESEARCH_ACTIVE_ERR_CODE: &str = "RESEARCH_ACTIVE";

/// Returns true when an error from `delete_session` was caused by an active research study.
pub(crate) fn is_research_active_delete_error(err: &crate::error::Error) -> bool {
    let msg = err.to_string();
    msg.contains("研究还没结束") || msg.to_ascii_lowercase().contains("active research")
}

impl ChatHost {
    /// Broadcast a freshly re-read session row, resolving `busy` live from the
    /// turn map.
    ///
    /// For the mutations that *don't* know `busy` — rename, archive, auto-title
    /// — which is why they have to ask. The turn-transition sites
    /// (`send_message`'s prologue, `finish_turn`, `respond`,
    /// `TurnCtx::set_title`) hard-code the busy value they are establishing and
    /// emit inline instead.
    ///
    /// Callers pass the row they re-read *after* their write: re-reading keeps
    /// the broadcast from clobbering a concurrent title/archive/`updated_at`
    /// change with a stale snapshot. `None` in means the row is genuinely gone
    /// (deleted mid-flight) and nothing is emitted; `None` comes back out, for
    /// the HTTP handlers that answer 404 on it.
    ///
    /// Takes the row rather than a `&Store`: `Store` is `!Sync`, so a `&Store`
    /// held across the await would make the spawned auto-title future
    /// non-`Send`. Callers do the read (propagating store errors).
    pub(crate) async fn emit_session(
        &self,
        session: Option<StoredChatSession>,
    ) -> Option<StoredChatSession> {
        let session = session?;
        let busy = self.is_busy(&session.id).await;
        self.emit(
            "chat.session",
            json!({ "session": session_json(&session, busy) }),
        );
        Some(session)
    }

    /// Archive/unarchive a session and broadcast the updated row so every open
    /// dashboard's Recents list re-filters. Returns None for an unknown id.
    pub async fn set_archived(
        &self,
        session_id: &str,
        archived: bool,
    ) -> Result<Option<StoredChatSession>> {
        let store = Store::open()?;
        store.set_chat_session_archived(session_id, archived)?;
        Ok(self.emit_session(store.get_chat_session(session_id)?).await)
    }

    /// Branch a side chat off `parent`, seeded with a snapshot of the parent's
    /// live branch as it is right now.
    pub async fn open_side_chat(&self, parent: &StoredChatSession) -> Result<StoredChatSession> {
        let store = Store::open()?;
        let transaction = store.begin_immediate()?;
        let parent = store
            .get_chat_session(&parent.id)?
            .ok_or_else(|| anyhow!("chat session is gone"))?;
        let messages = store.list_chat_messages(&parent.id)?;
        let session = side_chat_session(&parent, &messages);
        store.create_chat_session(&session)?;
        transaction.commit()?;
        // Checked after the insert: a parent delete that began earlier has
        // already listed its side chats and would miss this one.
        if self
            .deleting_sessions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(&parent.id)
            || store.get_chat_session(&parent.id)?.is_none()
        {
            store.delete_chat_session(&session.id)?;
            return Err(anyhow!("chat session is gone"));
        }
        self.emit_session(Some(session.clone())).await;
        Ok(session)
    }

    /// Set (or, with `None`, clear) the goal every turn is reminded of.
    pub async fn set_goal(
        &self,
        session_id: &str,
        goal: Option<&str>,
    ) -> Result<Option<StoredChatSession>> {
        let store = Store::open()?;
        store.set_chat_session_goal(session_id, goal)?;
        Ok(self.emit_session(store.get_chat_session(session_id)?).await)
    }

    pub async fn set_autonomy(
        &self,
        session_id: &str,
        autonomy: Autonomy,
    ) -> Result<Option<StoredChatSession>> {
        let store = Store::open()?;
        store.set_chat_session_autonomy(session_id, autonomy)?;
        Ok(self.emit_session(store.get_chat_session(session_id)?).await)
    }

    /// Enter or leave the independent Plan axis used by Codex/OpenCode.
    /// Leaving Codex Plan arms a durable one-turn reset for its sticky native
    /// collaboration mode; entering Plan clears any obsolete reset.
    pub async fn set_plan_mode(
        self: &Arc<Self>,
        session_id: &str,
        plan_mode: bool,
    ) -> Result<Option<StoredChatSession>> {
        let host = self.clone();
        let session_id = session_id.to_string();
        let session = crate::local::blocking::run(move || {
            let session_id = session_id.as_str();
            let store = Store::open()?;
            let Some(session) = store.get_chat_session(session_id)? else {
                return Ok(None);
            };
            if !crate::local::harness::supports_command_plan(&session.harness) {
                return Err(anyhow!("this harness activates Plan through permissions"));
            }
            {
                let mut changes = host.plan_changes.session(session_id).blocking_lock_owned();
                let session = store
                    .get_chat_session(session_id)?
                    .ok_or_else(|| anyhow!("chat session not found"))?;
                let revision = changes
                    .get(session_id)
                    .map_or(1, |(revision, _)| revision + 1);
                let reset_pending = !plan_mode
                    && session.harness == "codex"
                    && (session.plan_mode || session.plan_reset_pending);
                store.set_chat_session_plan_state(session_id, plan_mode, reset_pending)?;
                changes.insert(session_id.to_string(), (revision, plan_mode));
                if let Some(items) = host
                    .queued
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .get_mut(session_id)
                {
                    for item in items {
                        if item
                            .overrides
                            .plan_revision
                            .is_some_and(|queued_revision| queued_revision < revision)
                        {
                            item.overrides.plan_mode = None;
                            item.overrides.plan_revision = None;
                        }
                    }
                }
            }
            host.emit_queued(session_id);
            store.get_chat_session(session_id)
        })
        .await??;
        Ok(self.emit_session(session).await)
    }

    pub async fn set_permission_mode(
        self: &Arc<Self>,
        session_id: &str,
        permission_mode: &str,
    ) -> Result<Option<StoredChatSession>> {
        let host = self.clone();
        let session_id = session_id.to_string();
        let permission_mode = permission_mode.to_string();
        let session = crate::local::blocking::run(move || {
            let session_id = session_id.as_str();
            let permission_mode = permission_mode.as_str();
            let store = Store::open()?;
            let Some(session) = store.get_chat_session(session_id)? else {
                return Ok(None);
            };
            if crate::local::harness::permission_mode_for(&session.harness, permission_mode)
                .is_none()
            {
                return Err(anyhow!("invalid permission mode for selected harness"));
            }
            {
                let mut changes = host
                    .permission_changes
                    .session(session_id)
                    .blocking_lock_owned();
                let revision = changes
                    .get(session_id)
                    .map_or(1, |(revision, _)| revision + 1);
                store.set_chat_session_permission_mode(session_id, permission_mode)?;
                changes.insert(
                    session_id.to_string(),
                    (revision, permission_mode.to_string()),
                );
            }
            store.get_chat_session(session_id)
        })
        .await??;
        Ok(self.emit_session(session).await)
    }

    /// Fire-and-forget auto-title: run the harness's one-shot title child in
    /// parallel with the first turn, then adopt the result only while the title
    /// is still unset or the first-line placeholder (a user Rename always
    /// wins). Failures are silent — the placeholder is a perfectly good title.
    pub(super) fn spawn_title_generation(
        self: &Arc<Self>,
        session_id: String,
        harness_id: String,
        first_message: String,
        model: Option<String>,
    ) {
        let host = self.clone();
        tokio::spawn(async move {
            let Some(harness) = crate::local::harness::chat_harness(&harness_id) else {
                return;
            };
            let Some(title) = harness
                .generate_title(&first_message, model.as_deref())
                .await
            else {
                return;
            };
            let Ok(store) = Store::open() else { return };
            if !matches!(
                store.set_chat_session_title_if_placeholder(&session_id, &title),
                Ok(true)
            ) {
                return;
            }
            // `emit_session` resolves busy live rather than assuming the turn is
            // still running: generation can outlive a fast turn, and a stale
            // `busy: true` would strand the UI.
            let session = store.get_chat_session(&session_id).ok().flatten();
            host.emit_session(session).await;
        });
    }

    /// Rename a session and broadcast the updated row. Returns `None` for an
    /// unknown id (e.g. deleted mid-flight).
    pub async fn set_title(
        &self,
        session_id: &str,
        title: &str,
    ) -> Result<Option<StoredChatSession>> {
        let store = Store::open()?;
        store.set_chat_session_title(session_id, title, "user")?;
        Ok(self.emit_session(store.get_chat_session(session_id)?).await)
    }

    pub async fn delete_session(self: &Arc<Self>, session_id: &str) -> Result<()> {
        let _deleting = self
            .begin_session_delete(session_id)
            .ok_or_else(|| anyhow!("session deletion is already in progress"))?;
        if matches!(
            self.turns.lock().await.get(session_id),
            Some(TurnState::Migrating { .. })
        ) {
            return Err(anyhow!("会话工作区正在迁移，请完成后再删除"));
        }
        let store = Store::open()?;
        // Reject before recursively deleting persistent children or stopping
        // agents. The store rechecks this under its deletion transaction.
        if store
            .research_for_session(session_id)?
            .is_some_and(|study| study.status == "active")
        {
            return Err(anyhow!(
                "这个对话关联的研究还没结束；请先结束本轮研究，再删除对话。"
            ));
        }
        for side_chat in store.side_chats_of(session_id)? {
            Box::pin(self.delete_session(&side_chat)).await?;
        }
        self.clear_queue(session_id)?;
        let _ = self.interrupt(session_id).await;
        // A live opencode serve child would keep running in (and lock) the
        // session's worktree; the resident claude child's cwd is that worktree
        // too, so reap it before `cleanup_session_worktree` below.
        self.opencode.kill_session(session_id).await;
        self.respond_locks.lock().await.remove(session_id);
        self.recovery_locks.lock().await.remove(session_id);
        self.queue_dispatch_cancelled
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
        self.queue_cancellation_held
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
        self.queue_dispatch_suppressed
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
        self.queue_dispatch_in_flight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
        self.pending_client_turns
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .retain(|(queued_session_id, _), _| queued_session_id != session_id);
        let store = Store::open()?;
        let session = store.get_chat_session(session_id)?;
        let worktree_owner = store.chat_worktree_owner(session_id)?;
        store.delete_chat_session(session_id)?;
        self.emit("chat.session.deleted", json!({ "sessionId": session_id }));
        if let Some(session) = session {
            cleanup_session_transcript_artifacts(&session.id);
            // A side chat runs in its parent's worktree, which outlives it.
            if worktree_owner == session_id {
                if let Ok(Some(project)) = store.get_local_project(&session.project_id) {
                    cleanup_session_worktree(&project, session_id);
                }
            }
        }
        Ok(())
    }
}

/// Remove a deleted session's worktree in the background — git + rm are
/// blocking and best-effort, and must never hold up the delete response.
pub fn cleanup_session_worktree(project: &LocalProject, session_id: &str) {
    let project = project.clone();
    let session_id = session_id.to_string();
    tokio::task::spawn_blocking(move || {
        crate::local::git::remove_session_worktree(&project, &session_id);
    });
}
