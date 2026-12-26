use std::io::{Read, Seek, SeekFrom};

use super::*;

pub(super) fn turn_ctx_from_stored(
    host: Arc<ChatHost>,
    session: &StoredChatSession,
    project: LocalProject,
    turn: &StoredChatTurn,
    assistant: WireMessage,
) -> TurnCtx {
    TurnCtx {
        host,
        turn_id: turn.id.clone(),
        durable: true,
        usage_execution_id: uuid::Uuid::new_v4().to_string(),
        native_message_models: HashMap::new(),
        native_usage_scopes: HashSet::new(),
        delivery_state: DeliveryState::NotSent,
        attempt_count: turn.attempt_count,
        retry_owner: None,
        retry_started_emitted: false,
        retry_exhausted: false,
        orx_retry_started: None,
        orx_retry_count: 0,
        terminal_error: None,
        session_id: session.id.clone(),
        spawned_helper: session.parent_session_id.is_some(),
        harness: session.harness.clone(),
        native_session_id: session.native_session_id.clone(),
        native_interrupt: NativeInterruptTarget::new(
            &session.harness,
            session.native_session_id.clone(),
        ),
        model: session.model.clone(),
        reset_codex_model: serde_json::from_str::<TurnOverrides>(&turn.settings_json)
            .is_ok_and(|settings| settings.clear_model),
        service_tier: session.service_tier.clone(),
        permission_mode: session
            .permission_mode
            .as_deref()
            .and_then(|mode| crate::local::harness::permission_mode_for(&session.harness, mode)),
        plan_mode: session.plan_mode,
        plan_reset_pending: session.plan_reset_pending,
        reasoning_level: session.reasoning_level.clone(),
        project,
        text: rebase_prepared_attachment_paths(&turn.prepared_input),
        assistant,
        context_usage: session
            .context_usage_json
            .as_deref()
            .and_then(|json| serde_json::from_str(json).ok()),
        steering: None,
        last_flush: Instant::now() - FLUSH_INTERVAL,
        last_persist: Instant::now() - CHECKPOINT_INTERVAL,
        last_persisted_snapshot: String::new(),
        last_flushed_tool_states: Vec::new(),
        last_attempted_tool_states: Vec::new(),
        target_event_path: None,
        target_event_offset: 0,
        pending_target_events: Vec::new(),
        target_event_bindings: HashMap::new(),
    }
}

pub(super) fn rebase_prepared_attachment_paths(input: &str) -> String {
    let Ok(current_dir) = attachments_dir() else {
        return input.to_string();
    };
    input
        .lines()
        .map(|line| {
            let Some((label, path)) = line.rsplit_once(" — ") else {
                return line.to_string();
            };
            let normalized = path.replace('\\', "/");
            let Some((_, file_name)) = normalized.rsplit_once("/chat-attachments/") else {
                return line.to_string();
            };
            if file_name.is_empty() || file_name.contains('/') {
                return line.to_string();
            }
            format!("{label} — {}", current_dir.join(file_name).display())
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(crate) fn record_native_invocations(harness: &str, session_id: &str, message: &Value) {
    let Some(model) = message.get("model").and_then(Value::as_str) else {
        return;
    };
    let identity = crate::store::InvocationIdentity {
        harness: harness.to_string(),
        model: model.to_string(),
        provider: message
            .get("provider")
            .and_then(Value::as_str)
            .map(str::to_string),
    };
    if let Some(parts) = message.get("content").and_then(Value::as_array) {
        for part in parts {
            if part.get("type").and_then(Value::as_str) == Some("tool_use") {
                if let Some(call_id) = part.get("id").and_then(Value::as_str) {
                    if let Err(error) = Store::open().and_then(|store| {
                        store.record_native_invocation(call_id, &identity, Some(session_id))
                    }) {
                        eprintln!("orx up: could not capture native tool identity: {error}");
                    }
                }
            }
        }
    }
}

impl TurnCtx {
    pub(crate) fn record_native_invocations(&self, message: &Value) {
        if self.durable {
            record_native_invocations(&self.harness, &self.session_id, message);
        }
    }

    pub(crate) fn record_cumulative_usage(
        &self,
        native_scope: &str,
        native_turn: &str,
        model: Option<&str>,
        total: crate::store::TokenUsage,
        last: crate::store::TokenUsage,
    ) {
        if !self.durable {
            return;
        }
        if let Err(error) = Store::open().and_then(|store| {
            store.record_cumulative_usage(
                &self.usage_execution_id,
                &self.harness,
                native_scope,
                native_turn,
                model,
                &total,
                &last,
            )
        }) {
            eprintln!("orx up: could not persist cumulative usage: {error}");
        }
    }

    pub(crate) fn begin_native_usage_attempt(&self, prefix: &str) -> Result<()> {
        if !self.durable {
            return Ok(());
        }
        Store::open()?.begin_native_usage_attempt(
            &self.usage_execution_id,
            prefix,
            &self.harness,
            self.native_session_id.as_deref(),
        )
    }

    pub(crate) fn record_native_aggregate(
        &self,
        prefix: &str,
        native_scope: &str,
        samples: &[(String, Option<String>, crate::store::TokenUsage)],
    ) {
        if !self.durable {
            return;
        }
        if let Err(error) = Store::open().and_then(|store| {
            store.replace_native_usage_aggregate(
                &self.usage_execution_id,
                prefix,
                &self.harness,
                native_scope,
                samples,
            )
        }) {
            eprintln!("orx up: could not reconcile native token usage: {error}");
        }
    }

    /// The execution native hooks record into; `None` when nothing is recorded.
    pub(crate) fn usage_execution_id(&self) -> Option<&str> {
        self.durable.then_some(self.usage_execution_id.as_str())
    }

    pub(crate) fn attempt_count_for_usage(&self) -> i64 {
        self.attempt_count
    }

    pub(crate) fn record_native_usage(
        &self,
        sample_id: &str,
        model: Option<&str>,
        provider: Option<&str>,
        usage: crate::store::TokenUsage,
    ) {
        if !self.durable {
            return;
        }
        if let Err(error) = Store::open().and_then(|store| {
            store.record_usage_sample(
                &self.usage_execution_id,
                sample_id,
                &self.harness,
                model,
                provider,
                &usage,
            )
        }) {
            eprintln!("orx up: could not persist native token usage: {error}");
        }
    }

    pub fn http(&self) -> &reqwest::Client {
        &self.host.http
    }

    pub fn delivery_state(&self) -> DeliveryState {
        self.delivery_state
    }

    pub fn mark_delivery(&mut self, delivery: DeliveryState) {
        let _ = self.persist_delivery(delivery);
    }

    pub fn persist_delivery(&mut self, delivery: DeliveryState) -> Result<()> {
        if self.delivery_state == delivery {
            return Ok(());
        }
        self.delivery_state = delivery;
        if !self.durable {
            return Ok(());
        }
        Store::open().and_then(|store| {
            store.update_chat_turn_progress(
                &self.turn_id,
                "running",
                delivery.as_str(),
                self.attempt_count.max(1),
                None,
            )
        })
    }

    pub fn mark_terminal_failure(&mut self, kind: impl Into<String>, message: impl Into<String>) {
        self.terminal_error = Some((kind.into(), message.into()));
    }

    pub fn terminal_error_message(&self) -> Option<&str> {
        self.terminal_error.as_ref().map(|(_, msg)| msg.as_str())
    }

    pub fn clear_terminal_failure(&mut self) {
        self.terminal_error = None;
        self.retry_exhausted = false;
        self.retry_owner = None;
        self.clear_retry_status();
    }

    /// Persist a runtime model migration (e.g. when a text-only model rejects
    /// image content in the native session history) and broadcast the updated
    /// session to connected clients.
    pub async fn migrate_session_model(&mut self, new_model: &str) -> Result<()> {
        let new_model = new_model.trim();
        if new_model.is_empty() {
            return Ok(());
        }
        self.model = Some(new_model.to_string());
        let session = {
            let store = Store::open()?;
            let current = store
                .get_chat_session(&self.session_id)?
                .ok_or_else(|| anyhow!("chat session not found"))?;
            let previous_model = current.model.clone();
            if previous_model.as_deref() != Some(new_model) {
                store.set_chat_session_model(&self.session_id, new_model)?;
                if let Some(study) = store.research_for_session(&self.session_id)? {
                    if study.session_id == self.session_id {
                        store.research_inherit_model(
                            &study.id,
                            &self.session_id,
                            &current.harness,
                            previous_model.as_deref(),
                            new_model,
                        )?;
                    }
                }
            }
            store.get_chat_session(&self.session_id)?
        };
        self.host.emit_session(session).await;
        Ok(())
    }

    pub fn schedule_orx_retry(&mut self, explicit: Option<Duration>) -> Option<(u32, Duration)> {
        let started = *self.orx_retry_started.get_or_insert_with(Instant::now);
        let retry_number = self.orx_retry_count + 1;
        let Some(delay) =
            crate::local::harness::orx_retry_delay(&self.turn_id, retry_number, explicit)
        else {
            self.retry_exhausted = self.orx_retry_count > 0;
            return None;
        };
        if started.elapsed() + delay > crate::local::harness::ORX_RETRY_BUDGET {
            self.retry_exhausted = self.orx_retry_count > 0;
            return None;
        }
        self.orx_retry_count = retry_number;
        Some((retry_number, delay))
    }

    pub fn orx_retry_remaining(&self) -> Option<Duration> {
        self.orx_retry_started.map(|started| {
            crate::local::harness::ORX_RETRY_BUDGET.saturating_sub(started.elapsed())
        })
    }

    pub fn show_retry_status(
        &mut self,
        owner: &str,
        reason: &str,
        attempt: i64,
        max_attempts: Option<i64>,
        next_retry_at: Option<i64>,
    ) {
        if self.durable && !self.retry_started_emitted {
            self.retry_started_emitted = true;
            crate::telemetry::capture(
                "chat_retry_started",
                json!({
                    "harness": self.harness,
                    "owner": owner,
                    "reason": if owner == "native" {
                        "provider_transient"
                    } else {
                        "local_control_plane"
                    },
                    "attempt": attempt,
                }),
            );
        }
        self.attempt_count = self.attempt_count.max(attempt);
        self.retry_owner = Some(owner.to_string());
        let mut part = WirePart::tool("turn-retry", "retry", "running", None);
        if let Some(state) = part.state.as_mut() {
            state.title = Some(reason.to_string());
            state.input = Some(json!({
                "retryOwner": owner,
                "attempt": attempt,
                "maximum": max_attempts,
                "nextRetryAt": next_retry_at,
                "turnId": self.turn_id,
            }));
        }
        self.upsert_part_raw(part);
        if !self.durable {
            return;
        }
        let _ = Store::open().and_then(|store| {
            store.update_chat_turn_progress(
                &self.turn_id,
                "retrying",
                self.delivery_state.as_str(),
                self.attempt_count,
                next_retry_at,
            )
        });
        let _ = self.flush();
    }

    pub fn clear_retry_status(&mut self) {
        let before = self.assistant.parts.len();
        self.assistant.parts.retain(|part| part.id != "turn-retry");
        if self.assistant.parts.len() == before {
            return;
        }
        if !self.durable {
            return;
        }
        if let Ok(store) = Store::open() {
            let _ = store.update_chat_turn_progress(
                &self.turn_id,
                "running",
                self.delivery_state.as_str(),
                self.attempt_count.max(1),
                None,
            );
            if self.assistant.parts.is_empty() {
                if let Ok(parts_json) = serde_json::to_string(&self.assistant.parts) {
                    let _ = store.upsert_chat_message(&StoredChatMessage {
                        id: self.assistant.id.clone(),
                        session_id: self.session_id.clone(),
                        role: self.assistant.role.clone(),
                        parts_json,
                        created_at: self.assistant.created_at,
                        completed_at: self.assistant.completed_at,
                        parent_id: self.assistant.parent_id.clone(),
                        base_native_session_id: None,
                        result_native_session_id: None,
                    });
                    self.host.emit(
                        "chat.message",
                        message_json(&self.assistant, &self.session_id),
                    );
                }
            } else {
                let _ = self.flush();
            }
        }
    }

    pub fn mark_native_retry_exhausted(&mut self) {
        if self.retry_owner.as_deref() == Some("native")
            && self
                .assistant
                .parts
                .iter()
                .any(|part| part.id == "turn-retry")
        {
            self.retry_exhausted = true;
        }
    }

    pub(super) fn push_turn_failure(&mut self, kind: &str, message: String, recovery_action: &str) {
        self.clear_retry_status();
        let mut part = WirePart::tool("turn-recovery", "error", "error", Some(message));
        if let Some(state) = part.state.as_mut() {
            state.input = Some(json!({
                "turnId": self.turn_id,
                "errorKind": kind,
                "recoveryAction": recovery_action,
            }));
        }
        self.upsert_part_raw(part);
    }

    pub(super) fn upsert_part_raw(&mut self, part: WirePart) {
        upsert_preserving_children(&mut self.assistant.parts, part);
    }

    /// Bare in-memory ctx for harness unit tests: parts accumulate on
    /// `assistant`, nothing is flushed or persisted (don't call `flush` /
    /// `set_native_session_id` on it — those touch the store).
    #[cfg(test)]
    pub fn test_stub() -> Self {
        Self {
            host: Arc::new(ChatHost::new(
                Arc::new(AgentHost::new(None)),
                Arc::new(crate::local::codex::CodexHost::new()),
                Arc::new(crate::local::claude::ClaudeHost::new()),
            )),
            turn_id: "test-turn".into(),
            durable: false,
            usage_execution_id: "test-execution".into(),
            native_message_models: HashMap::new(),
            native_usage_scopes: HashSet::new(),
            delivery_state: DeliveryState::NotSent,
            attempt_count: 0,
            retry_owner: None,
            retry_started_emitted: false,
            retry_exhausted: false,
            orx_retry_started: None,
            orx_retry_count: 0,
            terminal_error: None,
            session_id: "test-session".into(),
            spawned_helper: false,
            harness: "test".into(),
            native_session_id: None,
            native_interrupt: NativeInterruptTarget::default(),
            model: None,
            reset_codex_model: false,
            service_tier: None,
            permission_mode: None,
            plan_mode: false,
            plan_reset_pending: false,
            reasoning_level: None,
            project: crate::local::model::LocalProject {
                id: "test-project".into(),
                name: "Test".into(),
                slug: "test".into(),
                github_owner: "owner".into(),
                github_repo: "repo".into(),
                github_sync_enabled: true,
                baseline_branch: "main".into(),
                repo_path: "/tmp/test-repo".into(),
                run_command: None,
                paper_id: None,
                created_at: 0,
                updated_at: 0,
            },
            text: String::new(),
            assistant: WireMessage {
                id: "test-msg".into(),
                role: "assistant".into(),
                parts: Vec::new(),
                created_at: 0,
                completed_at: None,
                parent_id: None,
            },
            context_usage: None,
            steering: None,
            last_flush: Instant::now(),
            last_persist: Instant::now() - CHECKPOINT_INTERVAL,
            last_persisted_snapshot: String::new(),
            last_flushed_tool_states: Vec::new(),
            last_attempted_tool_states: Vec::new(),
            target_event_path: None,
            target_event_offset: 0,
            pending_target_events: Vec::new(),
            target_event_bindings: HashMap::new(),
        }
    }

    pub(super) fn apply_target_events(&mut self) {
        if let Some(path) = self.target_event_path.as_ref() {
            if let Ok(mut file) = std::fs::File::open(path) {
                if let Ok(length) = file.metadata().map(|metadata| metadata.len()) {
                    if length < self.target_event_offset {
                        self.target_event_offset = 0;
                    }
                    if file.seek(SeekFrom::Start(self.target_event_offset)).is_ok() {
                        let mut pending = String::new();
                        if file
                            .take(TOOL_TARGET_SCAN_BYTES as u64)
                            .read_to_string(&mut pending)
                            .is_ok()
                        {
                            if let Some(complete_end) = pending.rfind('\n').map(|index| index + 1) {
                                for line in pending[..complete_end].lines() {
                                    let Ok(event) = serde_json::from_str::<Value>(line) else {
                                        continue;
                                    };
                                    let (Some(scope), Some(command), Some(resource), Some(target)) = (
                                        event.get("scope").and_then(Value::as_str),
                                        event.get("command").and_then(Value::as_str),
                                        event.get("resource").and_then(Value::as_str),
                                        event.get("target").and_then(Value::as_str),
                                    ) else {
                                        continue;
                                    };
                                    let cwd = event
                                        .get("cwd")
                                        .and_then(Value::as_str)
                                        .unwrap_or_default();
                                    if self.pending_target_events.len() < TOOL_TARGET_INSPECTION_CAP
                                    {
                                        self.pending_target_events.push((
                                            scope.to_string(),
                                            command.to_string(),
                                            cwd.to_string(),
                                            resource.to_string(),
                                            target.to_string(),
                                        ));
                                    }
                                }
                                self.target_event_offset += complete_end as u64;
                            }
                        }
                    }
                }
            }
        }
        let mut claimed = self
            .target_event_bindings
            .values()
            .flatten()
            .cloned()
            .collect::<HashSet<_>>();
        let mut remaining = Vec::new();
        for (scope, command, cwd, resource, target) in
            std::mem::take(&mut self.pending_target_events)
        {
            let bound = self.target_event_bindings.get(&scope).map(Vec::as_slice);
            let part_ids = attach_target_event(
                &mut self.assistant.parts,
                bound,
                &claimed,
                &command,
                &cwd,
                &resource,
                &target,
            );
            if part_ids.is_empty() {
                remaining.push((scope, command, cwd, resource, target));
                continue;
            }
            self.target_event_bindings
                .entry(scope)
                .or_insert_with(|| part_ids.clone());
            claimed.extend(part_ids);
        }
        self.pending_target_events = remaining;
    }

    /// Record the harness's own session id (CLIs mint/rotate them per turn).
    pub fn persist_native_session_id(&mut self, native_id: &str) -> Result<()> {
        *self.native_interrupt.session.lock().unwrap() = Some(native_id.into());
        Store::open()?.set_chat_session_native_id(&self.session_id, Some(native_id))?;
        self.native_session_id = Some(native_id.to_string());
        Ok(())
    }

    pub fn set_native_session_id(&mut self, native_id: &str) {
        *self.native_interrupt.session.lock().unwrap() = Some(native_id.into());
        if self.native_session_id.as_deref() == Some(native_id) {
            return;
        }
        self.native_session_id = Some(native_id.to_string());
        if let Ok(store) = Store::open() {
            let _ = store.set_chat_session_native_id(&self.session_id, Some(native_id));
        }
    }

    pub fn set_title(&self, title: &str) {
        let title = title.trim();
        if title.is_empty() {
            return;
        }
        if let Ok(store) = Store::open() {
            // A harness-native title replaces the first-line placeholder but
            // never a title the user set via Rename, and never a title already
            // generated (so a later `session.updated` from opencode can't
            // re-title mid-conversation). The check-and-set is a single
            // conditional UPDATE so a concurrent Rename can't slip in between a
            // read and the write.
            match store.set_chat_session_title_if_placeholder(&self.session_id, title) {
                Ok(true) => {}
                _ => return,
            }
            if let Ok(Some(session)) = store.get_chat_session(&self.session_id) {
                self.host.emit(
                    "chat.session",
                    json!({ "session": session_json(&session, true) }),
                );
            }
        }
    }

    /// Record the latest context-window usage a harness reported and stream it
    /// live over `chat.usage`. Merging: a report that omits `context_window`
    /// inherits the previously-known value (an `assistant` event carries the
    /// token count but not the window; the `result` event fills the window).
    pub fn report_usage(&mut self, mut usage: ContextUsage) {
        if let Some(prev) = &self.context_usage {
            if usage.context_window.is_none() {
                usage.context_window = prev.context_window;
            }
        }
        self.context_usage = Some(usage.clone());
        self.host.emit(
            "chat.usage",
            json!({ "sessionId": self.session_id, "usage": usage }),
        );
    }

    /// Insert or replace a part by id, preserving arrival order.
    pub fn upsert_part(&mut self, part: WirePart) {
        self.clear_retry_status();
        self.upsert_part_raw(part);
    }

    /// Record a steer the harness just delivered, inline where the running turn
    /// received it. Flushed straight away: the user is waiting to see that the
    /// message landed, so this can't sit out the flush interval.
    pub async fn record_steer(&mut self, message: &SteerMessage, confirmed: bool) {
        self.record_steer_with_store(message, confirmed, Store::open)
            .await;
    }

    pub(super) async fn record_steer_with_store(
        &mut self,
        message: &SteerMessage,
        confirmed: bool,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) {
        let client_id = message
            .submission
            .as_ref()
            .map(|queued| queued.client_turn_id.clone());
        self.upsert_part(WirePart::steer(
            client_id
                .as_ref()
                .map(|id| format!("steer-{id}"))
                .unwrap_or_else(|| format!("steer-{}", uuid::Uuid::new_v4())),
            &message.display,
        ));
        let session_id = self.session_id.clone();
        // Keep both the receipt write and fenced transcript checkpoint off the
        // harness event loop; a slow SQLite writer must not block Tokio.
        if let Err(error) = self
            .flush_async_with_store(true, move || {
                let store = open()?;
                if let Some(client_id) = client_id {
                    store.mark_chat_steer_handoff(&session_id, &client_id, confirmed)?;
                }
                Ok(store)
            })
            .await
        {
            self.push_error(format!("Could not record steering handoff: {error}"));
        }
    }

    /// Like `upsert_part`, but carries forward an existing part's `children` when
    /// the incoming part has none — so re-upserting a spawn row (e.g. an
    /// authoritative final-message merge) doesn't drop the sub-agent transcript
    /// that streamed into it.
    pub fn upsert_part_preserving_children(&mut self, part: WirePart) {
        self.clear_retry_status();
        self.upsert_part_raw(part);
    }

    pub fn mark_final_text_tail(&mut self) {
        let ids: HashSet<_> = self
            .assistant
            .parts
            .iter()
            .rev()
            .take_while(|part| matches!(part.kind.as_str(), "text" | "reasoning"))
            .map(|part| part.id.clone())
            .collect();
        self.mark_final_text(|part| ids.contains(&part.id));
    }

    pub fn mark_final_text(&mut self, matches: impl Fn(&WirePart) -> bool) {
        for part in &mut self.assistant.parts {
            if part.kind == "text" {
                part.phase = Some(if matches(part) {
                    MessagePhase::FinalAnswer
                } else {
                    MessagePhase::Commentary
                });
            }
        }
    }

    pub fn append_part_text(&mut self, part_id: &str, delta: &str) {
        self.clear_retry_status();
        if let Some(part) = self.assistant.parts.iter_mut().find(|p| p.id == part_id) {
            let text = part.text.get_or_insert_with(String::new);
            text.push_str(delta);
        }
    }

    /// Upsert a part into the `children` of the part with `parent_id` (anywhere
    /// in the tree), carrying forward existing children — for a sub-agent's
    /// transcript hung under its spawn row. No-op if the parent isn't found yet.
    /// Shared by every harness that streams sub-agent activity (Codex threadId,
    /// Claude parent_tool_use_id, OpenCode child sessionID).
    pub fn upsert_child(&mut self, parent_id: &str, part: WirePart) {
        self.clear_retry_status();
        if let Some(parent) = find_part_mut(&mut self.assistant.parts, parent_id) {
            upsert_preserving_children(&mut parent.children, part);
        }
    }

    /// Append streamed text to a child part (creating it via `make` on the first
    /// delta) inside `parent_id`'s children. No-op if the parent isn't found.
    pub fn append_child_text(
        &mut self,
        parent_id: &str,
        child_id: &str,
        delta: &str,
        make: impl FnOnce() -> WirePart,
    ) {
        self.clear_retry_status();
        let Some(parent) = find_part_mut(&mut self.assistant.parts, parent_id) else {
            return;
        };
        if !parent.children.iter().any(|p| p.id == child_id) {
            parent.children.push(make());
        }
        if let Some(child) = parent.children.iter_mut().find(|p| p.id == child_id) {
            child.text.get_or_insert_with(String::new).push_str(delta);
        }
    }

    pub fn push_error(&mut self, message: String) {
        let id = format!("err-{}", self.assistant.parts.len());
        self.assistant
            .parts
            .push(WirePart::tool(id, "error", "error", Some(message)));
    }

    /// Each adapter owns this timer for its active turn. Ticks must not reset
    /// the adapter's watchdog or cancel an in-progress transport read.
    pub(crate) fn checkpoint_timer() -> tokio::time::Interval {
        let mut timer = tokio::time::interval_at(
            tokio::time::Instant::now() + CHECKPOINT_INTERVAL,
            CHECKPOINT_INTERVAL,
        );
        timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        timer
    }

    pub(super) fn checkpoint_snapshot(&self) -> Result<String> {
        Ok(serde_json::to_string(&(
            &self.assistant.parts,
            self.assistant.completed_at,
            &self.native_session_id,
        ))?)
    }

    pub(super) fn checkpoint_with_store(
        &mut self,
        open: impl FnOnce() -> Result<Store>,
    ) -> Result<()> {
        if !self.assistant.parts.is_empty()
            && self.checkpoint_snapshot()? != self.last_persisted_snapshot
        {
            self.flush_with_store(true, open)?;
        }
        Ok(())
    }

    pub(crate) fn checkpoint(&mut self) {
        if let Err(error) = self.checkpoint_with_store(Store::open) {
            // Do not acknowledge a failed write: the next tick retries it.
            eprintln!(
                "orx up: chat checkpoint failed for {}: {error}",
                self.session_id
            );
        }
    }

    /// Await each checkpoint before processing another event. A cancelled
    /// waiter may leave a blocking worker alive; the store fences it against
    /// terminal turns in the same transaction that writes the snapshot.
    pub(crate) async fn checkpoint_async(&mut self) {
        if let Err(error) = self.checkpoint_async_with_store(Store::open).await {
            eprintln!(
                "orx up: chat checkpoint failed for {}: {error}",
                self.session_id
            );
        }
    }

    pub(super) async fn checkpoint_async_with_store(
        &mut self,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<()> {
        if self.assistant.parts.is_empty()
            || self.checkpoint_snapshot()? == self.last_persisted_snapshot
        {
            return Ok(());
        }
        self.flush_async_with_store(true, open).await
    }

    /// Preserve the broadcast/persistence cadence of `maybe_flush`, while
    /// keeping event-driven database work off the async worker as well.
    pub(crate) async fn maybe_flush_async(&mut self) {
        let _ = self.maybe_flush_async_with_store(Store::open).await;
    }

    pub(super) async fn maybe_flush_async_with_store(
        &mut self,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<()> {
        self.maybe_flush_async_at(Instant::now(), open).await
    }

    /// Adaptive flush interval: 75 ms for small replies, scaling linearly to
    /// 500 ms at 512 KiB, and up to 5 s for very large replies so streaming does
    /// not repeatedly re-serialize multi-megabyte messages.
    pub(super) fn flush_interval(&self) -> Duration {
        const SMALL_BYTES: usize = 64 * 1024;
        const LARGE_BYTES: usize = 512 * 1024;
        const EXTRA_MAX_MS: usize = 425;
        const LARGE_BYTES_PER_MS: usize = 2 * 1024;
        const MAX_INTERVAL: Duration = Duration::from_secs(5);
        let bytes = self.last_persisted_snapshot.len();
        if bytes <= SMALL_BYTES {
            return FLUSH_INTERVAL;
        }
        let extra =
            ((bytes - SMALL_BYTES) * EXTRA_MAX_MS / (LARGE_BYTES - SMALL_BYTES)).min(EXTRA_MAX_MS);
        let sized = Duration::from_millis((bytes / LARGE_BYTES_PER_MS) as u64).min(MAX_INTERVAL);
        (FLUSH_INTERVAL + Duration::from_millis(extra as u64)).max(sized)
    }

    // Sample the cadence once, independently of storage and scheduler latency.
    pub(super) async fn maybe_flush_async_at(
        &mut self,
        now: Instant,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<()> {
        const EAGER_FLUSH_BYTES: usize = 512 * 1024;
        let tool_states = tool_state_signature(&self.assistant.parts);
        let unattempted_state = tool_states != self.last_flushed_tool_states
            && tool_states != self.last_attempted_tool_states
            && self.last_persisted_snapshot.len() <= EAGER_FLUSH_BYTES;
        if unattempted_state || now.saturating_duration_since(self.last_flush) >= self.flush_interval()
        {
            self.last_attempted_tool_states = tool_states;
            self.flush_async_kind_at(false, false, now, open).await?;
        }
        Ok(())
    }

    /// Immediate writes during an active turn (setup progress/prompt cards).
    /// The turn epilogue uses the separately fenced final-write path.
    pub(crate) async fn flush_active_async(&mut self) -> Result<()> {
        self.flush_async_with_store(true, Store::open).await
    }

    pub(super) async fn flush_async_with_store(
        &mut self,
        force: bool,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<()> {
        self.flush_async_kind(force, false, open).await
    }

    pub(super) async fn save_context_usage_with_store(
        &mut self,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<bool> {
        let (Some(usage), Some(completed_at)) =
            (self.context_usage.clone(), self.assistant.completed_at)
        else {
            return Ok(false);
        };
        let session_id = self.session_id.clone();
        let turn_id = self.turn_id.clone();
        let message_id = self.assistant.id.clone();
        let created_at = self.assistant.created_at;
        crate::local::blocking::run(move || {
            let json = serde_json::to_string(&usage)?;
            open()?.set_chat_session_context_usage_for_message(
                &session_id,
                &turn_id,
                &message_id,
                created_at,
                completed_at,
                &json,
            )
        })
        .await?
    }

    pub(super) async fn flush_final_async_with_store(
        &mut self,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<()> {
        self.flush_async_kind(true, true, open).await
    }

    pub(super) async fn flush_async_kind(
        &mut self,
        force: bool,
        final_write: bool,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<()> {
        self.flush_async_kind_at(force, final_write, Instant::now(), open)
            .await
    }

    pub(super) async fn flush_async_kind_at(
        &mut self,
        force: bool,
        final_write: bool,
        now: Instant,
        open: impl FnOnce() -> Result<Store> + Send + 'static,
    ) -> Result<()> {
        self.last_flush = now;
        if self.assistant.parts.is_empty() {
            return Ok(());
        }
        self.apply_target_events();
        cap_tool_parts(&mut self.assistant.parts);
        let has_prompt = self
            .assistant
            .parts
            .iter()
            .any(|part| part.prompt.is_some());
        if !force
            && !has_prompt
            && now.saturating_duration_since(self.last_persist) < CHECKPOINT_INTERVAL
        {
            self.host.emit(
                "chat.message",
                message_json(&self.assistant, &self.session_id),
            );
            self.last_flushed_tool_states = tool_state_signature(&self.assistant.parts);
            self.last_attempted_tool_states = self.last_flushed_tool_states.clone();
            return Ok(());
        }
        let mut assistant = self.assistant.clone();
        let host = self.host.clone();
        let session_id = self.session_id.clone();
        let turn_id = self.turn_id.clone();
        let native_session_id = self.native_session_id.clone();
        let saved = crate::local::blocking::run(move || -> Result<Option<WireMessage>> {
            let store = open()?;
            let has_prompt = assistant.parts.iter().any(|part| part.prompt.is_some());
            let _guard = has_prompt.then(|| host.msg_write.lock().unwrap());
            if has_prompt {
                adopt_resolved_prompts(&mut assistant, &store);
            }
            let stored = StoredChatMessage {
                id: assistant.id.clone(),
                session_id: session_id.clone(),
                role: assistant.role.clone(),
                parts_json: serde_json::to_string(&assistant.parts)?,
                created_at: assistant.created_at,
                completed_at: assistant.completed_at,
                parent_id: None,
                base_native_session_id: None,
                result_native_session_id: native_session_id,
            };
            let parent = if final_write {
                store.finish_chat_message(&turn_id, &stored)?
            } else {
                store.checkpoint_chat_message(&turn_id, &stored)?
            };
            let Some(parent) = parent else {
                return Ok(None);
            };
            assistant.parent_id = parent;
            Ok(Some(assistant))
        })
        .await??;
        if let Some(assistant) = saved {
            // No other event can mutate this context while it is borrowed by
            // this await. Failed/skipped writes never acknowledge its snapshot.
            self.assistant = assistant;
            self.last_persist = Instant::now();
            self.last_persisted_snapshot = self.checkpoint_snapshot()?;
            self.host.emit(
                "chat.message",
                message_json(&self.assistant, &self.session_id),
            );
            self.last_flushed_tool_states = tool_state_signature(&self.assistant.parts);
            self.last_attempted_tool_states = self.last_flushed_tool_states.clone();
        }
        Ok(())
    }

    /// Broadcast frequently, with periodic persistence even without new events.
    pub fn maybe_flush(&mut self) {
        const EAGER_FLUSH_BYTES: usize = 512 * 1024;
        let tool_states = tool_state_signature(&self.assistant.parts);
        let unattempted_state = tool_states != self.last_flushed_tool_states
            && tool_states != self.last_attempted_tool_states
            && self.last_persisted_snapshot.len() <= EAGER_FLUSH_BYTES;
        if unattempted_state || self.last_flush.elapsed() >= self.flush_interval() {
            self.last_attempted_tool_states = tool_states;
            let _ = self.flush_with_checkpoint(false);
        }
    }

    pub fn flush(&mut self) -> Result<()> {
        self.flush_with_checkpoint(true)
    }

    pub(super) fn flush_with_checkpoint(&mut self, force: bool) -> Result<()> {
        self.flush_with_store(force, Store::open)
    }

    pub(super) fn flush_with_store(
        &mut self,
        force: bool,
        open: impl FnOnce() -> Result<Store>,
    ) -> Result<()> {
        self.last_flush = Instant::now();
        if self.assistant.parts.is_empty() {
            return Ok(());
        }
        self.apply_target_events();
        cap_tool_parts(&mut self.assistant.parts);
        // A prompt card the harness surfaced mid-turn (opencode's inline
        // permission/question) may be answered *while the turn is still running*
        // — `respond` flips its `resolved` flag on the persisted message from a
        // different task. This in-memory copy still has it `false`, so a naive
        // rewrite would revert the card to actionable. Carry forward any
        // already-resolved flag from the store, then persist — under `msg_write`
        // so the read+write is atomic against a concurrent `mark_prompt_resolved`
        // (else that reconcile-then-clobber is a lost update). Only pay the lock
        // when this message actually carries a prompt part.
        let has_prompt = self.assistant.parts.iter().any(|p| p.prompt.is_some());
        let wire_assistant =
            if force || has_prompt || self.last_persist.elapsed() >= CHECKPOINT_INTERVAL {
                let store = open()?;
                // Clone the host handle so the guard borrows it, not `self` — the
                // reconcile below needs `&mut self`.
                let host = self.host.clone();
                let _guard = has_prompt.then(|| host.msg_write.lock().unwrap());
                if has_prompt {
                    adopt_resolved_prompts(&mut self.assistant, &store);
                }
                let mut wire_assistant = self.assistant.clone();
                cap_tool_parts(&mut wire_assistant.parts);
                // Stamp the branch position onto the SSE copy (see the interrupt
                // marker above for what an unparented broadcast does to a client).
                wire_assistant.parent_id =
                    store.upsert_chat_message_on_branch(&StoredChatMessage {
                        id: wire_assistant.id.clone(),
                        session_id: self.session_id.clone(),
                        role: wire_assistant.role.clone(),
                        parts_json: serde_json::to_string(&wire_assistant.parts)?,
                        created_at: wire_assistant.created_at,
                        completed_at: wire_assistant.completed_at,
                        parent_id: None,
                        base_native_session_id: None,
                        result_native_session_id: self.native_session_id.clone(),
                    })?;
                self.assistant.parent_id = wire_assistant.parent_id.clone();
                self.last_persist = Instant::now();
                self.last_persisted_snapshot = self.checkpoint_snapshot()?;
                wire_assistant
            } else {
                self.assistant.clone()
            };
        self.host.emit(
            "chat.message",
            message_json(&wire_assistant, &self.session_id),
        );
        self.last_flushed_tool_states = tool_state_signature(&self.assistant.parts);
        self.last_attempted_tool_states = self.last_flushed_tool_states.clone();
        Ok(())
    }
}

/// Merge the persisted resolution state of prompt parts into the in-memory
/// assistant message, so a concurrent `respond` that resolved a card isn't
/// clobbered by this turn's next flush. Only ever flips `false`→`true` and
/// fills an empty echo (`answers`/`approved`/`note`/`annotations`) — never the reverse —
/// so it's safe regardless of ordering: the in-memory copy normally never
/// carries an echo of its own, and dropping the stored one here would
/// erase the stamped outcome on the next flush.
pub(super) fn adopt_resolved_prompts(assistant: &mut WireMessage, store: &Store) {
    let Ok(Some(stored)) = store.get_chat_message(&assistant.id) else {
        return;
    };
    let persisted: Vec<WirePart> = serde_json::from_str(&stored.parts_json).unwrap_or_default();
    for part in assistant.parts.iter_mut() {
        let Some(prompt) = part.prompt.as_mut() else {
            continue;
        };
        let stored_prompt = persisted
            .iter()
            .find(|p| p.id == part.id)
            .and_then(|p| p.prompt.as_ref());
        let Some(stored_prompt) = stored_prompt.filter(|p| p.resolved) else {
            continue;
        };
        prompt.resolved = true;
        // Adopt the echo even when this copy is already resolved but
        // echo-less (codex's turn loop resolves its in-memory card
        // without one) — else this flush would persist the bare copy
        // over the stamped outcome.
        if prompt.answers.is_empty()
            && prompt.approved.is_none()
            && prompt.note.is_none()
            && prompt.annotations.is_empty()
        {
            prompt.answers = stored_prompt.answers.clone();
            prompt.approved = stored_prompt.approved;
            prompt.note = stored_prompt.note.clone();
            prompt.annotations = stored_prompt.annotations.clone();
        }
    }
}
