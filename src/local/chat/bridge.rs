use super::*;

/// How long a bridge approval card may sit unanswered before it's denied and
/// the turn continues. Kept under the `MCP_TOOL_TIMEOUT` the claude child runs
/// with (60 min — see `harness::claude`), so orx answers before the CLI gives
/// up on the tool call.
pub(super) const BRIDGE_ANSWER_TIMEOUT: Duration = Duration::from_secs(55 * 60);

// --- permission bridge ---------------------------------------------------------

/// The decision returned to the `orx mcp-gate` permission bridge for one
/// blocked tool call. Serialized verbatim into Claude Code's
/// permission-prompt-tool contract (the bridge stringifies it into the MCP
/// tool result), so the wire shape is exactly
/// `{"behavior":"allow","updatedInput":{…}}` / `{"behavior":"deny","message":"…"}`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "behavior", rename_all = "lowercase")]
pub enum PermissionDecision {
    Allow {
        /// The (possibly rewritten) tool input. The contract requires it on an
        /// allow; we echo the original input.
        #[serde(rename = "updatedInput", skip_serializing_if = "Option::is_none")]
        updated_input: Option<Value>,
    },
    Deny {
        message: String,
    },
}

impl PermissionDecision {
    pub(super) fn deny(message: impl Into<String>) -> Self {
        Self::Deny {
            message: message.into(),
        }
    }
}

/// One outstanding bridge request: the oneshot unblocks the long-poll handler
/// in `request_permission` (and thereby the `orx mcp-gate` HTTP call and the
/// claude turn behind it).
pub(super) struct PendingPermission {
    pub(super) session_id: String,
    pub(super) tx: tokio::sync::oneshot::Sender<PermissionDecision>,
}

/// The card-less tier of plan-mode permission policy: `Some(decision)` where
/// the answer is unambiguous, `None` where the user must decide (a card).
///
/// Read-only Bash allows — the PreToolUse hook normally short-circuits these
/// before the permission tool ever fires; this keeps behavior right if the
/// hook wasn't wired. WebFetch/WebSearch are read-only research that plan mode
/// denies natively (verified on claude 2.1.197) — exactly what planning needs,
/// so allow. File edits DENY: with a permission tool configured the CLI
/// *delegates* plan mode's edit block to it (verified: an allow here creates
/// files mid-plan), so this branch IS the plan-mode safety, not dead defense.
pub(super) fn plan_auto_policy(tool_name: &str, tool_input: &Value) -> Option<PermissionDecision> {
    if tool_name == "Bash" {
        let readonly = tool_input
            .get("command")
            .and_then(Value::as_str)
            .is_some_and(crate::local::harness::command_is_readonly);
        if readonly {
            return Some(PermissionDecision::Allow {
                updated_input: Some(tool_input.clone()),
            });
        }
        // A non-read-only Bash command is the user's call — card.
        return None;
    }
    match tool_name {
        "WebFetch" | "WebSearch" => Some(PermissionDecision::Allow {
            updated_input: Some(tool_input.clone()),
        }),
        "Write" | "Edit" | "MultiEdit" | "NotebookEdit" => Some(PermissionDecision::deny(
            "File edits are blocked in plan mode. Present your plan with the \
             ExitPlanMode tool so the user can approve it before implementation.",
        )),
        _ => None,
    }
}

/// Cleanup for one bridge request, running on *every* exit from
/// `request_permission` — answered, timed out, or the handler future dropped
/// mid-await (the HTTP connection died with the claude child). Removes the
/// pending entry and resolves the card so it can't be answered into the void.
/// Re-resolving an already-answered card is a no-op (`mark_prompt_resolved`
/// skips it) so this late pass can't shadow an echo-stamped broadcast.
pub(super) struct PendingGuard {
    pub(super) host: Arc<ChatHost>,
    pub(super) session_id: String,
    pub(super) prompt_id: String,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        self.host
            .pending_permissions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.prompt_id);
        if let Ok(Some(msg)) = mark_prompt_resolved(
            &self.host.msg_write,
            &self.session_id,
            &self.prompt_id,
            None,
        ) {
            self.host
                .emit("chat.message", message_json(&msg, &self.session_id));
        }
    }
}

impl ChatHost {
    /// Mint the bridge token and capture that child's immutable Plan policy.
    /// One token per *child* now, minted at spawn (not per turn): the resident
    /// claude child — and its bridge — live across turns, so a live plan child
    /// keeps its token until a config-change/interrupt/crash respawn mints a new
    /// one. Overwriting on each mint is still correct (a respawn's old child is
    /// killed first), but the mint site moved to `claude::spawn_client`;
    /// re-minting while a plan child is live would strand its held bridge
    /// requests, since `request_permission` equality-checks the token with no
    /// expiry.
    pub fn mint_gate_token(&self, session_id: &str, plan_mode: bool, bypass: bool) -> String {
        let token = uuid::Uuid::new_v4().to_string();
        self.gate_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                session_id.to_string(),
                GateToken {
                    value: token.clone(),
                    plan_mode,
                    bypass,
                },
            );
        token
    }

    /// Whether this session's running turn surfaced a bridge card — and clear
    /// the flag. Consulted by the synthesized-plan-card fallback at turn end.
    pub fn take_bridge_prompted(&self, session_id: &str) -> bool {
        self.bridge_prompted
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id)
    }

    /// Bridge entry point (`POST /api/internal/permissions`): decide one
    /// blocked tool call from a bridged Claude turn. Plan auto-decides where
    /// the answer is unambiguous; otherwise this surfaces a card and **blocks until
    /// the user answers** (or the timeout denies) — the held HTTP response is
    /// what pauses the claude turn mid-flight.
    pub async fn request_permission(
        self: &Arc<Self>,
        session_id: &str,
        token: &str,
        tool_name: &str,
        tool_input: Value,
    ) -> Result<PermissionDecision> {
        // The endpoint grants tool permissions, so unlike the rest of the
        // localhost API it authenticates: the bridge must echo the token its
        // child was spawned with.
        let (plan_mode, bypass) = match self
            .gate_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(session_id)
        {
            Some(gate) if gate.value == token => (gate.plan_mode, gate.bypass),
            _ => return Err(anyhow!("unknown or stale gate token")),
        };
        // A bridge child that outlived its turn has nothing left to approve.
        if !self.is_busy(session_id).await {
            return Ok(PermissionDecision::deny(
                "the turn this approval belonged to has already ended",
            ));
        }

        let is_bypass = self
            .permission_changes
            .session(session_id)
            .lock_owned()
            .await
            .get(session_id)
            .map(|(_, mode)| mode == "bypass")
            .unwrap_or(bypass);

        if is_bypass
            && !plan_mode
            && tool_name != "ExitPlanMode"
            && crate::local::harness::question_prompt(tool_name, Some(&tool_input)).is_none()
        {
            return Ok(PermissionDecision::Allow {
                updated_input: Some(tool_input),
            });
        }

        // Tier 1 — Plan has a small automatic read/deny policy. Manual and
        // Accept edits surface whatever Claude delegated to the bridge.
        if plan_mode {
            if let Some(decision) = plan_auto_policy(tool_name, &tool_input) {
                return Ok(decision);
            }
        }

        let review_lock = self
            .permission_review_locks
            .lock()
            .await
            .entry(session_id.to_string())
            .or_default()
            .clone();
        let _review = review_lock.lock().await;

        // This request may have waited behind another review. Revalidate the
        // child and turn before exposing it: an interrupt or respawn while it
        // was queued makes the old request stale.
        let gate_is_current = self
            .gate_tokens
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(session_id)
            .is_some_and(|gate| gate.value == token);
        if !gate_is_current || !self.is_busy(session_id).await {
            return Ok(PermissionDecision::deny(
                "the turn this approval belonged to has already ended",
            ));
        }

        // Tier 2 — the user decides. ExitPlanMode becomes the plan card (the
        // hook routes it here with an "ask" so headless can't self-approve);
        // AskUserQuestion becomes the QUESTION card itself, held mid-turn —
        // gating it behind a permission card would be a pointless double
        // interaction, and *allowing* it is worse: headless the tool returns
        // no answer, so the model guesses and keeps going instead of blocking.
        // Holding the call is the only shape that actually blocks the turn on
        // the user's answer. Everything else — gray-area Bash, MCP tools, … —
        // a permission card.
        let prompt_id = format!("perm_{}", uuid::Uuid::new_v4());
        let prompt = if tool_name == "ExitPlanMode" {
            WirePrompt {
                kind: "plan".into(),
                plan: Some(
                    tool_input
                        .get("plan")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                ),
                native_id: Some(prompt_id.clone()),
                ..Default::default()
            }
        } else if let Some(question) =
            crate::local::harness::question_prompt(tool_name, Some(&tool_input))
                .filter(|q| !q.options.is_empty())
        {
            // Malformed question input — unparseable, or no options at all —
            // falls through to a permission card instead: options are the
            // question card's primary interface, and allow/deny on the raw
            // tool call is a saner fallback than an options-less card.
            WirePrompt {
                native_id: Some(prompt_id.clone()),
                ..question
            }
        } else {
            WirePrompt {
                kind: "permission".into(),
                tool: Some(tool_name.to_string()),
                tool_input: Some(tool_input),
                native_id: Some(prompt_id.clone()),
                ..Default::default()
            }
        };

        let is_question = prompt.kind == "question";
        // The card rides its own assistant message: the running turn owns its
        // in-flight message's parts (a foreign part appended there would be
        // clobbered by the turn's next flush).
        let mut msg = WireMessage {
            id: format!("msg_{prompt_id}"),
            role: "assistant".into(),
            parts: vec![WirePart::prompt(prompt_id.clone(), prompt)],
            created_at: now_ms(),
            completed_at: None,
            parent_id: None,
        };
        msg.parent_id = Store::open()?.upsert_chat_message_on_branch(&StoredChatMessage {
            id: msg.id.clone(),
            session_id: session_id.to_string(),
            role: "assistant".into(),
            parts_json: serde_json::to_string(&msg.parts)?,
            created_at: msg.created_at,
            completed_at: msg.completed_at,
            parent_id: None,
            base_native_session_id: None,
            result_native_session_id: None,
        })?;
        self.emit("chat.message", message_json(&msg, session_id));
        // A question card answered mid-turn is NOT an exit recourse from plan
        // mode, so it must not count as "saw a prompt" — a turn that asks a
        // question and then ends with its plan as plain text still needs the
        // synthesized plan card. Plan/permission cards keep counting.
        if !is_question {
            self.bridge_prompted
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .insert(session_id.to_string());
        }

        let (tx, rx) = tokio::sync::oneshot::channel();
        self.pending_permissions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                prompt_id.clone(),
                PendingPermission {
                    session_id: session_id.to_string(),
                    tx,
                },
            );
        // Cleanup on every exit path — answered, timed out, or this handler
        // future dropped (HTTP connection died with the claude child): remove
        // the pending entry and resolve the card so it can't be answered into
        // the void.
        let _guard = PendingGuard {
            host: self.clone(),
            session_id: session_id.to_string(),
            prompt_id: prompt_id.clone(),
        };

        let decision = tokio::select! {
            d = rx => d.unwrap_or_else(|_| PermissionDecision::deny("the approval was cancelled")),
            _ = tokio::time::sleep(BRIDGE_ANSWER_TIMEOUT) => PermissionDecision::deny(
                "No one answered this approval within 55 minutes; treat it as denied \
                 and wrap up the turn cleanly.",
            ),
        };
        Ok(decision)
    }

    /// Settle a pending bridge request with the user's decision (the native
    /// resume path). Err if it's no longer pending — a stale card.
    pub fn settle_permission(&self, prompt_id: &str, decision: PermissionDecision) -> Result<()> {
        let pending = self
            .pending_permissions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(prompt_id)
            .ok_or_else(|| anyhow!("this approval is no longer pending"))?;
        // A dropped receiver means the request handler already died; its guard
        // is cleaning the card up, so a lost send is fine.
        let _ = pending.tx.send(decision);
        Ok(())
    }

    /// Whether a bridge approval card of this session is still awaiting the
    /// user. The claude turn watchdog consults this: a child held on the
    /// mcp-gate long-poll is silently blocked *by design* (user think-time is
    /// unbounded), so the no-output timeout must not kill it.
    pub fn has_pending_permission(&self, session_id: &str) -> bool {
        self.pending_permissions
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .values()
            .any(|p| p.session_id == session_id)
    }

    /// Deny-and-unblock every pending bridge request of a session. Called when
    /// its turn ends or is interrupted: the bridge child dies with the turn,
    /// and a card left pending would strand its long-poll forever.
    pub(super) fn cancel_pending_permissions(&self, session_id: &str) {
        let drained: Vec<PendingPermission> = {
            let mut map = self
                .pending_permissions
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            let ids: Vec<String> = map
                .iter()
                .filter(|(_, p)| p.session_id == session_id)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter().filter_map(|id| map.remove(&id)).collect()
        };
        for pending in drained {
            let _ = pending
                .tx
                .send(PermissionDecision::deny("the turn was interrupted"));
        }
    }

    /// The per-session `respond` lock, created on first use. The map only grows
    /// (one small `Arc<Mutex>` per session ever answered) — negligible for a
    /// single `orx up` process's session count.
    pub(super) async fn respond_lock(&self, session_id: &str) -> Arc<Mutex<()>> {
        self.respond_locks
            .lock()
            .await
            .entry(session_id.to_string())
            .or_default()
            .clone()
    }

    /// Answer an interactive prompt (plan / permission / question) and resume.
    ///
    /// `ChatHost` owns the harness-agnostic orchestration — locate the
    /// unresolved card, mark it resolved, broadcast — but the *harness* decides
    /// (and, for inline-approval harnesses, performs) how the answer flows back,
    /// via [`Harness::resume_from_prompt`]. That split is deliberate: Claude ends
    /// its turn on a prompt and resumes with a new user message
    /// ([`ResumeAction::SendMessage`]), while OpenCode is still mid-turn, paused
    /// over its serve session, and the reply is POSTed to that live process
    /// ([`ResumeAction::Handled`]) — so a busy session is *expected* there and
    /// must not be rejected.
    pub async fn respond(self: &Arc<Self>, mut req: PromptAnswer) -> Result<()> {
        // Serialize answers to one session: the load→deliver→resolve sequence
        // below is non-idempotent (an inline reply POSTs to the live harness), so
        // two racing `respond`s (a double-click, two tabs) must not interleave.
        // The loser waits, then finds the card already resolved and no-ops. Held
        // for the whole critical section.
        let gate = self.respond_lock(&req.session_id).await;
        let _gate = gate.lock().await;

        // Load the session and the *unresolved* prompt card (full WirePrompt, so
        // the harness can read its reply target — e.g. opencode's permission id).
        // Nothing is mutated yet, so any error below leaves the card actionable.
        // A card already resolved (the loser of the race above, or a re-submit)
        // is a clean no-op — `unresolved_prompt` returns `None`.
        let session = Store::open()?
            .get_chat_session(&req.session_id)?
            .ok_or_else(|| anyhow!("chat session not found"))?;
        // An already resolved card (double-submit or re-click) is a clean
        // no-op; leave the live turn and its busy state untouched.
        let Some((prompt_message_id, prompt)) = unresolved_prompt(&req.session_id, &req.prompt_id)?
        else {
            return Ok(());
        };
        if session.harness == "opencode"
            && prompt.native_id.is_some()
            && !self
                .owns_active_message(&req.session_id, &prompt_message_id)
                .await
        {
            let host = self.clone();
            let session_id = req.session_id.clone();
            let prompt_id = req.prompt_id.clone();
            crate::local::blocking::run(move || {
                host.resolve_zombie_prompt(&session_id, &prompt_id)
            })
            .await?;
            return Err(anyhow!(
                "this turn is no longer running — its prompt can't be answered"
            ));
        }
        if prompt.kind == "permission"
            && first_unresolved_permission_id(&req.session_id)?.as_deref()
                != Some(req.prompt_id.as_str())
        {
            return Err(anyhow!("another approval must be answered before this one"));
        }
        if let Some(mode) = req.resume_mode.as_deref() {
            if crate::local::harness::permission_mode_for(&session.harness, mode).is_none() {
                return Err(anyhow!("invalid resume mode for selected harness"));
            }
        }
        let harness = crate::local::harness::chat_harness(&session.harness)
            .ok_or_else(|| anyhow!("unknown harness: {}", session.harness))?;

        // Ask the harness how the answer resumes. Inline harnesses deliver the
        // reply to their live process here and return `Handled`; end-turn
        // harnesses return the follow-up message to send. Answer validation
        // (e.g. a question with no selection) surfaces as an `Err` here, before
        // we mark anything resolved — so a failed delivery leaves the card
        // actionable and retryable (nothing has been mutated yet).
        let resume_ctx = ResumeCtx {
            host: self.clone(),
            session_id: session.id.clone(),
            native_session_id: session.native_session_id.clone(),
            prompt_message_id: Some(prompt_message_id.clone()),
        };
        let action = harness
            .resume_from_prompt(&resume_ctx, &prompt, &req)
            .await?;
        ensure_annotation_answer_display(&prompt, &mut req);

        // Each arm delivers the answer FIRST and only then marks the card
        // resolved (`resolve_prompt_card`). The old order (resolve, then
        // deliver) had a stranding failure mode: if `send_message` was
        // rejected — e.g. the session was still busy because a held bridge
        // request kept the turn alive — the card was already read-only but
        // the answer was dropped, leaving no recourse but an interrupt.
        // Resolving after a successful delivery keeps a failed answer
        // retryable: nothing has been mutated, the card is still actionable.
        // (The resolve itself is best-effort — see `resolve_prompt_card`.)
        match action {
            ResumeAction::PendingAnswers => {
                let message = persist_partial_prompt_answer_with_store(
                    self.clone(),
                    prompt_message_id,
                    req,
                    Store::open,
                )
                .await?;
                self.emit("chat.message", message_json(&message, &session.id));
                Ok(())
            }
            ResumeAction::SendMessage {
                text,
                mode,
                plan_mode,
            } => {
                // A native (mid-turn) card may resume while its turn is still
                // running — plan approval under the permission bridge replaces
                // the paused plan turn with the implementation turn, so
                // interrupt first. End-turn cards keep the old contract: the
                // session should be idle, and `send_message`'s guard rejects if
                // a turn is somehow running (answering a stale card must never
                // kill an unrelated live turn).
                if prompt.native_id.is_some() && self.is_busy(&req.session_id).await {
                    self.interrupt(&req.session_id).await?;
                }
                let overrides = TurnOverrides {
                    model: None,
                    clear_model: false,
                    service_tier: None,
                    permission_mode: mode.and_then(|mode| {
                        crate::local::harness::permission_id_for_mode(&session.harness, mode)
                    }),
                    permission_revision: None,
                    plan_mode,
                    plan_revision: None,
                    reasoning_level: None,
                };
                // Plan/permission resumes are scaffolding the user never typed
                // ("Implement the plan.", "The user approved that action…") —
                // the transcript shows only their own note (usually nothing;
                // the resolved card tells the rest). A question resume's text
                // IS the user's answer, so it stays a normal bubble.
                let transcript = match prompt.kind.as_str() {
                    "plan" | "permission" => Some(req.note.clone().unwrap_or_default()),
                    "question" if !req.annotations.is_empty() => {
                        let answer = req.plain_answer_text();
                        Some(if answer.is_empty() {
                            "Asked about selected text".to_string()
                        } else {
                            answer
                        })
                    }
                    _ => None,
                };
                self.send_message_showing(
                    &req.session_id,
                    SendTurnRequest {
                        messages: vec![AnnotatedText {
                            text,
                            annotations: Vec::new(),
                        }],
                        prepared_input: None,
                        replace_settings: false,
                        transcript: TranscriptDisplay {
                            text: transcript,
                            annotations: Some(req.annotations.clone()),
                            record_user_message: true,
                        },
                        overrides,
                        images: TurnAttachments::Uploaded(Vec::new()),
                        admission: TurnAdmission::RejectIfBusy,
                        client_turn_id: None,
                        request_hash: None,
                    },
                )
                .await?;
                let mut prompt_echo = req;
                prompt_echo.annotations.clear();
                self.resolve_prompt_card(&prompt_echo);
                Ok(())
            }
            ResumeAction::Handled { plan_mode } => {
                // The inline reply unblocked the still-running turn; it keeps
                // streaming and will `finish_turn` itself. Leave `busy` alone.
                if let Some(plan_mode) = plan_mode {
                    self.set_plan_mode(&req.session_id, plan_mode).await?;
                }
                self.resolve_prompt_card(&req);
                Ok(())
            }
            ResumeAction::Nothing => {
                // Card closed with no resume (e.g. a denied Claude permission);
                // broadcast idle so `busy` clears in the UI.
                self.resolve_prompt_card(&req);
                if let Ok(Some(session)) = Store::open()?.get_chat_session(&req.session_id) {
                    self.emit(
                        "chat.session",
                        json!({ "session": session_json(&session, false) }),
                    );
                }
                Ok(())
            }
        }
    }

    /// Resolve one card answerless and broadcast — for zombie native cards
    /// whose held turn died without cleanup (process crash/restart, so
    /// [`PendingGuard`] never ran). Collapses the card so it stops rendering
    /// actionable and swallowing every answer. Best-effort by design.
    pub fn resolve_zombie_prompt(&self, session_id: &str, prompt_id: &str) {
        if let Ok(Some(msg)) = mark_prompt_resolved(&self.msg_write, session_id, prompt_id, None) {
            self.emit("chat.message", message_json(&msg, session_id));
        }
    }

    /// Mark an answered card resolved (stamping the answer echo) and broadcast
    /// the updated message so it re-renders collapsed on every client
    /// immediately (send_message only emits the new user message, never the
    /// mutated assistant one). Best-effort: by the time this runs the answer
    /// has already been delivered, so a (store-only) failure is logged rather
    /// than surfaced — an Err from `respond` would make the UI's catch clear
    /// `busy` on a turn that is actually still streaming.
    pub(super) fn resolve_prompt_card(&self, req: &PromptAnswer) {
        let resolved =
            mark_prompt_resolved(&self.msg_write, &req.session_id, &req.prompt_id, Some(req))
                .and_then(|m| m.ok_or_else(|| anyhow!("prompt not found")));
        match resolved {
            Ok(msg) => self.emit("chat.message", message_json(&msg, &req.session_id)),
            Err(e) => eprintln!("orx up: answered prompt not marked resolved: {e}"),
        }
        let _ = self.prompt_answered.send(req.session_id.clone());
    }
}

/// A user's answer to an interactive prompt.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptAnswer {
    pub session_id: String,
    pub prompt_id: String,
    /// Approve vs reject; false skips a native question where supported.
    #[serde(default = "default_true")]
    pub approve: bool,
    /// For plan/permission approval: a provider-owned permission id to resume
    /// under. It is validated against the session harness. None keeps the
    /// session's mode. Only meaningful for end-turn resume (Claude); inline
    /// harnesses reply over their live protocol and ignore it.
    #[serde(default)]
    pub resume_mode: Option<String>,
    /// For questions: the chosen option labels.
    #[serde(default)]
    pub answers: Vec<String>,
    /// Optional freeform note the user added (plan refinement / extra context).
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub annotations: Vec<TextAnnotation>,
}

impl PromptAnswer {
    pub(crate) fn plain_answer_text(&self) -> String {
        let note = self.note.as_deref().filter(|note| !note.trim().is_empty());
        let mut text = if self.answers.is_empty() {
            note.unwrap_or_default().to_string()
        } else {
            self.answers.join(", ")
        };
        if !self.answers.is_empty() {
            if let Some(note) = note {
                text.push_str(&format!("\n\n{note}"));
            }
        }
        text
    }

    pub(crate) fn contextualized_answer(&self, text: String) -> String {
        with_selected_chat_context(text, &self.annotations)
    }
}

pub(super) fn ensure_annotation_answer_display(prompt: &WirePrompt, answer: &mut PromptAnswer) {
    if prompt.kind == "question"
        && !answer.annotations.is_empty()
        && answer.plain_answer_text().is_empty()
    {
        answer.note = Some("Asked about selected text".into());
    }
}

pub(super) fn default_true() -> bool {
    true
}

/// What a harness needs to resume an answered prompt over its own machinery —
/// handed to [`Harness::resume_from_prompt`]. End-turn harnesses ignore it (they
/// just build a `SendMessage`); inline harnesses reach through `host` to talk to
/// their live process. Kept harness-neutral: it carries the shared `host`, the
/// orx session id, and the native session id, and each harness pulls what it
/// needs (an opencode reply reaches `host.opencode` / `host.http`, exactly as
/// `interrupt` does).
pub struct ResumeCtx {
    pub host: Arc<ChatHost>,
    /// The orx session id (for the `is_busy` liveness check).
    pub session_id: String,
    /// The harness's own session id, if one has been minted (opencode needs it
    /// to address the reply endpoint).
    pub native_session_id: Option<String>,
    /// Message owning this card; batch replies read this row rather than history.
    pub prompt_message_id: Option<String>,
}

impl ResumeCtx {
    pub(crate) async fn prompt_parts(&self) -> Result<Vec<WirePart>> {
        let message_id = self
            .prompt_message_id
            .clone()
            .ok_or_else(|| anyhow!("prompt has no owning message"))?;
        let session_id = self.session_id.clone();
        crate::local::blocking::run(move || {
            let message = Store::open()?
                .get_chat_message(&message_id)?
                .filter(|message| message.session_id == session_id && message.role == "assistant")
                .ok_or_else(|| anyhow!("prompt message is gone"))?;
            Ok(serde_json::from_str(&message.parts_json)?)
        })
        .await?
    }

    /// Shared HTTP client (mirrors `TurnCtx::http`).
    pub fn http(&self) -> &reqwest::Client {
        &self.host.http
    }

    /// Whether the session still has a turn in flight. An inline harness whose
    /// turn has already ended (errored / been interrupted) has no paused process
    /// left to receive a reply, so it uses this to reject a stale answer instead
    /// of firing a reply into the void.
    pub async fn is_busy(&self) -> bool {
        self.host.is_busy(&self.session_id).await
    }
}

/// The still-*unresolved* prompt card with `prompt_id`, if present — read before
/// any mutation so the harness can inspect it (kind, reply target) and validate
/// the answer first. Returns `None` if there's no such card *or* it's already
/// resolved, so a double-answer is a no-op rather than a second resume.
pub(super) fn unresolved_prompt(
    session_id: &str,
    prompt_id: &str,
) -> Result<Option<(String, WirePrompt)>> {
    let store = Store::open()?;
    for msg in store.list_chat_messages(session_id)?.iter().rev() {
        if msg.role != "assistant" {
            continue;
        }
        let parts: Vec<WirePart> = serde_json::from_str(&msg.parts_json).unwrap_or_default();
        if let Some(prompt) = parts
            .iter()
            .find(|p| p.id == prompt_id)
            .and_then(|p| p.prompt.as_ref())
        {
            return Ok((!prompt.resolved).then(|| (msg.id.clone(), prompt.clone())));
        }
    }
    Ok(None)
}

pub(super) fn first_unresolved_permission_in_parts(parts: &[WirePart]) -> Option<String> {
    for part in parts {
        if part
            .prompt
            .as_ref()
            .is_some_and(|prompt| prompt.kind == "permission" && !prompt.resolved)
        {
            return Some(part.id.clone());
        }
        if let Some(id) = first_unresolved_permission_in_parts(&part.children) {
            return Some(id);
        }
    }
    None
}

pub(super) fn first_unresolved_permission_id(session_id: &str) -> Result<Option<String>> {
    let store = Store::open()?;
    for msg in store.list_chat_messages(session_id)? {
        if msg.role != "assistant" {
            continue;
        }
        let parts: Vec<WirePart> = serde_json::from_str(&msg.parts_json).unwrap_or_default();
        if let Some(id) = first_unresolved_permission_in_parts(&parts) {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

/// Flip a prompt to resolved and stamp the answer echo (see
/// [`WirePrompt::answers`]) so the collapsed card can show the outcome.
/// `None` (stale-card cleanup, cancelled bridge requests) leaves any earlier
/// echo intact — a re-resolve must not erase it.
pub(super) fn stamp_resolved(prompt: &mut WirePrompt, answer: Option<&PromptAnswer>) {
    prompt.resolved = true;
    if let Some(answer) = answer {
        prompt.answers = answer.answers.clone();
        prompt.approved = Some(answer.approve);
        prompt.note = answer.note.clone().filter(|n| !n.trim().is_empty());
        prompt.annotations = answer.annotations.clone();
    }
}

/// Resolve the prompt part with `prompt_id` in the session's last assistant
/// message that carries it ([`stamp_resolved`] with `answer`), persist it, and
/// return the mutated message (so the caller can broadcast a `chat.message`
/// and the card re-renders collapsed). `None` if no such prompt part exists,
/// or if it was already resolved and there's no answer to stamp — an
/// answerless re-resolve (stale-card cleanup) has nothing to change, and
/// skipping the write keeps its late broadcast from shadowing an echo-stamped
/// one a client already received.
///
/// The read→modify→write runs under `msg_write` so it's atomic against a
/// still-running turn's `flush` reconcile-and-persist of the same message (see
/// `TurnCtx::flush`) — otherwise the flush could clobber this resolve.
pub(super) fn mark_prompt_resolved(
    msg_write: &std::sync::Mutex<()>,
    session_id: &str,
    prompt_id: &str,
    answer: Option<&PromptAnswer>,
) -> Result<Option<WireMessage>> {
    let _guard = msg_write.lock().unwrap_or_else(|e| e.into_inner());
    let store = Store::open()?;
    for msg in store.list_chat_messages(session_id)?.iter().rev() {
        if msg.role != "assistant" {
            continue;
        }
        let mut parts: Vec<WirePart> = serde_json::from_str(&msg.parts_json).unwrap_or_default();
        if let Some(part) = parts
            .iter_mut()
            .find(|p| p.id == prompt_id && p.prompt.is_some())
        {
            if let Some(prompt) = part.prompt.as_mut() {
                if prompt.resolved && answer.is_none() {
                    return Ok(None);
                }
                stamp_resolved(prompt, answer);
            }
            store.upsert_chat_message(&StoredChatMessage {
                parts_json: serde_json::to_string(&parts)?,
                ..msg.clone()
            })?;
            return Ok(Some(WireMessage {
                id: msg.id.clone(),
                role: msg.role.clone(),
                parts,
                created_at: msg.created_at,
                completed_at: msg.completed_at,
                parent_id: msg.parent_id.clone(),
            }));
        }
    }
    Ok(None)
}

/// Resolve still-unresolved prompt cards of a session, store-side.
///
/// For inline-approval harnesses whose prompts die with their turn (Codex and
/// OpenCode), a leftover unresolved card is a zombie — unanswerable, and worse,
/// its reply id can collide with a fresh request, so a click on the dead card
/// could be delivered to a *different, live* request.
///
/// End-turn harnesses (Claude) sweep with `native_only: true`: their
/// UN-held cards deliberately outlive turns and resume via a new message, but
/// a *held* (`native_id`) card can never outlive its process — one left
/// unresolved is a crash/restart artifact that would otherwise capture the
/// composer once the fresh turn makes the session busy again.
///
/// Same `msg_write` contract as `mark_prompt_resolved`. Returns the updated
/// messages so the caller can broadcast them.
pub(super) fn resolve_stale_prompts(
    msg_write: &std::sync::Mutex<()>,
    session_id: &str,
    native_only: bool,
) -> Result<Vec<WireMessage>> {
    let _guard = msg_write.lock().unwrap_or_else(|e| e.into_inner());
    let store = Store::open()?;
    let mut updated = Vec::new();
    for msg in store.list_chat_messages(session_id)? {
        if msg.role != "assistant" {
            continue;
        }
        let mut parts: Vec<WirePart> = serde_json::from_str(&msg.parts_json).unwrap_or_default();
        let changed = resolve_stale_prompts_in_parts(&mut parts, native_only);
        if changed {
            store.upsert_chat_message(&StoredChatMessage {
                parts_json: serde_json::to_string(&parts)?,
                ..msg.clone()
            })?;
            updated.push(WireMessage {
                id: msg.id,
                role: msg.role,
                parts,
                created_at: msg.created_at,
                completed_at: msg.completed_at,
                parent_id: msg.parent_id,
            });
        }
    }
    Ok(updated)
}

pub(super) fn resolve_stale_prompts_in_parts(parts: &mut [WirePart], native_only: bool) -> bool {
    let mut changed = false;
    for part in parts {
        if let Some(prompt) = part.prompt.as_mut() {
            if !prompt.resolved && (!native_only || prompt.native_id.is_some()) {
                stamp_resolved(prompt, None);
                changed = true;
            }
        }
        changed |= resolve_stale_prompts_in_parts(&mut part.children, native_only);
    }
    changed
}

impl ChatHost {
    /// [`resolve_stale_prompts`] + broadcast, for harness turn-entry use.
    pub async fn resolve_stale_prompts(&self, session_id: &str, native_only: bool) -> Result<()> {
        for msg in resolve_stale_prompts(&self.msg_write, session_id, native_only)? {
            self.emit("chat.message", message_json(&msg, session_id));
        }
        Ok(())
    }
}
