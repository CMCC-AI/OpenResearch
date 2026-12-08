//! Unified chat layer for `orx up` — one session/message model over
//! harness adapters (Claude Code, Codex, OpenCode, Cursor, Antigravity), each a local child
//! process using the user's own login. orx's SQLite is the system of record
//! for transcripts; each harness keeps its native session for context/resume.
//!
//! Flow: `POST /api/chat/sessions/{id}/message` → `ChatHost::send_message`
//! persists the user message and spawns one turn task. The adapter streams
//! normalized parts into the per-turn assistant message. Flushes broadcast
//! `chat.message` events; ordinary streaming writes use periodic checkpoints.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc, watch, Mutex};

use crate::error::{anyhow, Result};
use crate::local::autonomy::Autonomy;
use crate::local::harness::ResumeAction;
use crate::local::model::LocalProject;
use crate::local::opencode::AgentHost;
use crate::store::steering::ClientTurnConflict;
#[cfg(test)]
use crate::store::ChatSpawnState;
use crate::store::{
    now_ms, ChatTurnAdmission, Store, StoredChatMessage, StoredChatSession, StoredChatTurn,
    StoredQueuedChatMessage,
};

mod attachments;
mod bridge;
mod dispatch;
mod parts;
mod queue;
mod session_ops;
mod shell;
mod tree;
mod turn_ctx;
mod turn_guard;
mod turn_lifecycle;
mod wire;

pub(crate) use attachments::stored_to_wire;
pub use attachments::{
    attachments_dir, import_native_chat, session_json, ContextUsage, ImageAttachment,
    SavedAttachment, WireMessage,
};
pub use bridge::{PermissionDecision, PromptAnswer, ResumeCtx};
pub use parts::{
    cleanup_session_transcript_artifacts, find_part_mut, record_chat_target,
    upsert_preserving_children,
};
pub use session_ops::cleanup_session_worktree;
pub(crate) use shell::{kill_agent_tree, kill_shell_group};
pub(crate) use tree::list_messages_with_store;
pub use tree::{reconcile_unfinished_turns, ForkKind};
pub(crate) use turn_ctx::record_native_invocations;
pub use turn_guard::SessionDeletionLease;
pub use turn_lifecycle::{RecoveryOverrides, TurnOverrides};
pub use wire::{
    MessagePhase, TextAnnotation, WirePart, WirePrompt, WireQuestionOption, WireToolState,
};

#[allow(unused_imports)]
pub(in crate::local::chat) use attachments::{
    image_ext, imported_rows, is_initial_chat_message, message_json, safe_attachment_name,
    save_images, with_selected_chat_context, with_turn_context, IMPORTED_TOOL,
};
#[allow(unused_imports)]
pub(in crate::local::chat) use bridge::{
    ensure_annotation_answer_display, first_unresolved_permission_id,
    first_unresolved_permission_in_parts, mark_prompt_resolved, plan_auto_policy,
    resolve_stale_prompts, resolve_stale_prompts_in_parts, stamp_resolved, unresolved_prompt,
    PendingGuard, PendingPermission, BRIDGE_ANSWER_TIMEOUT,
};
#[allow(unused_imports)]
pub(in crate::local::chat) use parts::{
    attach_target_event, attach_target_to_ids, bounded_tool_scan_windows, cap_tool_parts,
    cap_tool_text, heuristic_tool_targets, marker_tool_targets, preserve_tool_targets,
    push_tool_target, reconcile_target_file, reconcile_target_message,
    remove_target_pointer_if_matches, remove_target_pointer_if_matches_at, safe_session_name,
    settle_interrupted_tool_parts, shell_hook_dir, strip_tool_target_markers, target_candidates,
    target_command_matches, target_event_path, target_event_pointer, target_event_start,
    tool_command, tool_state_signature, valid_tool_target, CHAT_TARGET_FILE_ENV,
    CHAT_TARGET_POINTER_ENV, CHECKPOINT_INTERVAL, FLUSH_INTERVAL, TOOL_TARGET_CAP,
    TOOL_TARGET_INSPECTION_CAP, TOOL_TARGET_SCAN_BYTES, TOOL_TEXT_CAP, TOOL_TEXT_TRUNCATION_MARKER,
};
#[allow(unused_imports)]
pub(in crate::local::chat) use queue::{
    new_queued_id, persisted_queue_delay, queued_delivery_exhausted, queued_label,
    reset_exhausted_queued_message,
};
#[allow(unused_imports)]
pub(in crate::local::chat) use shell::{
    fail_running_compaction, pending_shell_exchanges, shell_context, shell_exchange,
    stop_process_tree, COMPACTED_TOOL, USER_SHELL_TOOL,
};
#[allow(unused_imports)]
pub(in crate::local::chat) use tree::{
    active_path, branch_tip, effective_bootstrap_context, materialize_unfinished_turns,
    replayed_attachments, rewind_target, side_chat_context, side_chat_session, turn_anchor,
};
#[allow(unused_imports)]
pub(in crate::local::chat) use turn_ctx::{
    adopt_resolved_prompts, rebase_prepared_attachment_paths, turn_ctx_from_stored,
};
#[allow(unused_imports)]
pub(in crate::local::chat) use turn_guard::{IdleSessionGuard, SteerRoute, TurnGuard};
#[allow(unused_imports)]
pub(in crate::local::chat) use turn_lifecycle::{
    finalize_interrupted_usage_with_outcome_and_store, finalize_interrupted_usage_with_store,
    persist_interruption_with_store, persist_partial_prompt_answer_with_store,
    resolve_permission_change, resolve_plan_change, resolve_stopped_native_prompts_with_store,
    settle_turn_with_store, stamp_turn_revisions, turn_request_hash, StopMode, TurnSettlement,
};

// --- host --------------------------------------------------------------------

/// Owns turn tasks and the chat event stream. One per `orx up` process.
pub struct ChatHost {
    /// Lazy opencode serve manager (only the opencode adapter spawns it).
    pub opencode: Arc<AgentHost>,
    /// Lazy codex app-server manager (only the codex adapter spawns it).
    pub codex: Arc<crate::local::codex::CodexHost>,
    /// Persistent Claude Code child manager (one resident child per session;
    /// only the claude adapter spawns it).
    pub claude: Arc<crate::local::claude::ClaudeHost>,
    http: reqwest::Client,
    events: broadcast::Sender<(&'static str, Value)>,
    /// Sessions with a turn reserved, running, or settling after interruption.
    /// A key remains present throughout the lifecycle, so a replacement turn
    /// cannot race native shutdown for the preceding one.
    turns: Arc<Mutex<HashMap<String, TurnState>>>,
    /// Serialize final metadata writes with interruption for one session.
    /// Workers own the guard so cancellation cannot hand off a live write.
    cleanup_locks: std::sync::Mutex<HashMap<String, std::sync::Weak<Mutex<()>>>>,
    submission_locks: std::sync::Mutex<HashMap<String, std::sync::Weak<Mutex<()>>>>,
    /// Cross-process ownership tokens for locally active turn slots.
    durable_turns: std::sync::Mutex<HashMap<String, String>>,
    /// Migration excludes lease workers without serializing them with scans.
    turn_lease_gate: Arc<Mutex<()>>,
    /// Set once `orx up` commits to restarting into an update; no turn starts after.
    restarting: std::sync::atomic::AtomicBool,
    /// Set while startup resumes the turns a quit stopped, whose slots no queue may take first.
    resuming_quit_turns: std::sync::atomic::AtomicBool,
    deleting_sessions: Arc<std::sync::Mutex<HashSet<String>>>,
    /// Per-session serialization for `respond`. Answering a prompt reads the
    /// card, delivers the answer (a non-idempotent POST for inline harnesses),
    /// and marks it resolved — steps that must not interleave for one session,
    /// or a double-submit could fire the reply twice. Held only for the brief
    /// `respond` critical section; keyed per session so different sessions don't
    /// contend. (The busy `turns` slot can't gate this: an inline harness is
    /// *deliberately* busy while paused on the prompt.)
    respond_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Guards the read-modify-write of a chat message's `parts_json` blob so two
    /// writers can't lost-update each other. The dangerous pair: a still-running
    /// opencode turn's `flush` (which carries a concurrently-resolved card's flag
    /// forward via `adopt_resolved_prompts`) vs `respond`'s `mark_prompt_resolved`
    /// — both do read→modify→write on the *same* message, and SQLite's WAL
    /// serializes the writes but not the logical transaction. A single process-
    /// wide sync mutex (writes are brief and already WAL-serialized, so this adds
    /// no real contention) makes each RMW atomic. Sync because `flush` is sync;
    /// never held across an `.await`.
    msg_write: std::sync::Mutex<()>,
    /// The session id of each prompt card answered, for a running turn waiting on a local answer.
    pub(crate) prompt_answered: tokio::sync::broadcast::Sender<String>,
    /// Outstanding permission-bridge requests, keyed by the prompt part id the
    /// card was surfaced under. Sync mutex, never held across an await.
    pending_permissions: std::sync::Mutex<HashMap<String, PendingPermission>>,
    /// Claude can ask to run parallel tools in one model response. Review stays
    /// sequential: each session holds this gate from card creation through the
    /// user's answer, so later bridge requests cannot surface alongside it.
    permission_review_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Serializes terminal recovery per session so double-clicks converge on
    /// the first durable action before either request re-reads the failed turn.
    recovery_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    /// Per-session bridge token and immutable spawn-time Plan policy, minted
    /// once per bridged child spawn (the
    /// resident bridge carries it for the child's whole life — re-minting
    /// mid-child would strand it). The rest of the localhost API is
    /// unauthenticated, but this endpoint *grants tool permissions*, so the
    /// bridge must echo the token its child was spawned with.
    gate_tokens: std::sync::Mutex<HashMap<String, GateToken>>,
    /// Latest explicit Plan transition per session. The monotonic revision
    /// lets a detached queue item defer to a newer Enter/Exit operation.
    plan_changes: SessionRevisions<(u64, bool)>,
    permission_changes: SessionRevisions<(u64, String)>,
    /// Sessions whose running turn surfaced a bridge card — checked (and
    /// cleared) by the synthesized-plan-card fallback so it never double-cards
    /// a turn the bridge already carded.
    bridge_prompted: std::sync::Mutex<HashSet<String>>,
    /// The port `orx up` bound, for the bridge env contract.
    up_port: std::sync::OnceLock<u16>,
    /// Messages the user sent while the session's turn was in flight, oldest
    /// first. `drain_queue` runs the front one when a turn finishes naturally;
    /// a user Stop clears the whole queue. Persisted before acknowledgement; a
    /// queued message only becomes a transcript bubble once it actually runs.
    queued: std::sync::Mutex<HashMap<String, VecDeque<QueuedMessage>>>,
    queue_persistence: std::sync::Mutex<()>,
    /// Browser idempotency claims held while a non-queued request is being
    /// prepared but has not reached atomic durable admission yet.
    pending_client_turns: std::sync::Mutex<HashMap<(String, String), PendingClientTurn>>,
    queue_dispatch_suppressed: std::sync::Mutex<HashSet<String>>,
    queue_dispatch_cancelled: std::sync::Mutex<HashSet<String>>,
    // Overlapping owned Stop tasks each retain cancellation until settled.
    queue_cancellation_held: std::sync::Mutex<HashMap<String, usize>>,
    /// Sink for mid-turn steering text, present only while a capable harness is running.
    steering: std::sync::Mutex<HashMap<String, SteerSink>>,
    opencode_steers: std::sync::Mutex<HashMap<String, Vec<SteerMessage>>>,
    queue_dispatch_in_flight: std::sync::Mutex<HashMap<String, String>>,
}

struct PendingClientTurnGuard {
    host: Arc<ChatHost>,
    key: (String, String),
    outcome: watch::Sender<Option<bool>>,
    finished: bool,
}

#[derive(Clone)]
struct PendingClientTurn {
    request_hash: String,
    turn_id: String,
    outcome: watch::Receiver<Option<bool>>,
}

impl PendingClientTurnGuard {
    fn finish(mut self) {
        self.finished = true;
        let _ = self.outcome.send(Some(true));
        self.host
            .pending_client_turns
            .lock()
            .unwrap()
            .remove(&self.key);
    }
}

impl Drop for PendingClientTurnGuard {
    fn drop(&mut self) {
        if !self.finished {
            let _ = self.outcome.send(Some(false));
        }
        self.host
            .pending_client_turns
            .lock()
            .unwrap()
            .remove(&self.key);
    }
}

type RevisionState<T> = Arc<Mutex<HashMap<String, T>>>;
struct SessionRevisions<T> {
    sessions: std::sync::Mutex<HashMap<String, RevisionState<T>>>,
}
impl<T> Default for SessionRevisions<T> {
    fn default() -> Self {
        Self {
            sessions: std::sync::Mutex::new(HashMap::new()),
        }
    }
}
impl<T> SessionRevisions<T> {
    fn session(&self, id: &str) -> RevisionState<T> {
        self.sessions
            .lock()
            .unwrap()
            .entry(id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(HashMap::new())))
            .clone()
    }
}

struct QueueDispatchGuard {
    host: Arc<ChatHost>,
    session_id: String,
    item_id: String,
    armed: bool,
}

impl QueueDispatchGuard {
    fn begin_locked(host: Arc<ChatHost>, session_id: &str, item_id: &str) -> Self {
        host.queue_dispatch_in_flight
            .lock()
            .unwrap()
            .insert(session_id.to_string(), item_id.to_string());
        Self {
            host,
            session_id: session_id.to_string(),
            item_id: item_id.to_string(),
            armed: true,
        }
    }

    fn finish_locked(&mut self, clear_suppression: bool) {
        let removed = {
            let mut in_flight = self.host.queue_dispatch_in_flight.lock().unwrap();
            if in_flight.get(&self.session_id) == Some(&self.item_id) {
                in_flight.remove(&self.session_id);
                true
            } else {
                false
            }
        };
        if removed {
            if clear_suppression {
                self.host
                    .queue_dispatch_suppressed
                    .lock()
                    .unwrap()
                    .remove(&self.session_id);
            }
            if !self
                .host
                .queue_cancellation_held
                .lock()
                .unwrap()
                .contains_key(&self.session_id)
            {
                self.host
                    .queue_dispatch_cancelled
                    .lock()
                    .unwrap()
                    .remove(&self.session_id);
            }
        }
        self.armed = false;
    }
}

impl Drop for QueueDispatchGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let host = self.host.clone();
        if let Ok(_mutation) = host.queue_persistence.try_lock() {
            self.finish_locked(true);
            return;
        }
        self.armed = false;
        let session_id = self.session_id.clone();
        let item_id = self.item_id.clone();
        let work = move || {
            let _mutation = host.queue_persistence.lock().unwrap();
            // Only construct the cleanup value once work actually executes;
            // dropping an unpolled task must not recursively schedule Drop.
            let mut cleanup = Self {
                host: host.clone(),
                session_id,
                item_id,
                armed: false,
            };
            cleanup.finish_locked(true);
        };
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move {
                let _ = crate::local::blocking::run(work).await;
            });
        } else {
            // Synchronous owners have no scheduler to block.
            work();
        }
    }
}

struct ActiveTurn {
    handle: tokio::task::JoinHandle<()>,
    message_id: String,
    turn_id: String,
    native: NativeInterruptTarget,
}

#[derive(Clone, Default)]
struct NativeInterruptTarget {
    harness: String,
    session: Arc<std::sync::Mutex<Option<String>>>,
}

impl NativeInterruptTarget {
    fn new(harness: &str, session: Option<String>) -> Self {
        Self {
            harness: harness.into(),
            session: Arc::new(std::sync::Mutex::new(session)),
        }
    }
}

struct GateToken {
    value: String,
    plan_mode: bool,
    bypass: bool,
}

enum TurnState {
    /// Worktree maintenance owns the slot; Stop must not release it.
    Migrating {
        reservation_id: String,
    },
    Reserved {
        turn_id: Option<String>,
        reservation_id: String,
    },
    Draining,
    Releasing {
        release_id: String,
    },
    Active(ActiveTurn),
    Cancelling,
}

/// A user message parked while the session was busy, replayed verbatim through
/// the normal send path once the running turn ends.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueuedMessage {
    id: String,
    client_turn_id: String,
    request_hash: String,
    text: String,
    transcript_text: Option<String>,
    overrides: TurnOverrides,
    images: Vec<ImageAttachment>,
    annotations: Vec<TextAnnotation>,
    #[serde(default)]
    dispatch_attempts: u32,
    #[serde(default)]
    dispatch_error: Option<String>,
    #[serde(default)]
    next_retry_at: Option<i64>,
}

pub(crate) fn legacy_opening_message(
    session_id: &str,
    text: String,
    created_at: i64,
    brief_recorded: bool,
) -> Result<crate::store::StoredQueuedChatMessage> {
    let id = format!("legacy_spawn_{session_id}");
    let transcript_text = brief_recorded.then(String::new);
    let overrides = TurnOverrides::default();
    let messages = vec![AnnotatedText {
        text: text.clone(),
        annotations: Vec::new(),
    }];
    let request_hash = turn_request_hash(
        &messages,
        &TranscriptDisplay {
            text: transcript_text.clone(),
            annotations: None,
            record_user_message: !brief_recorded,
        },
        &overrides,
        &TurnAttachments::Uploaded(Vec::new()),
    )?;
    let payload = QueuedMessage {
        id: id.clone(),
        client_turn_id: id.clone(),
        request_hash: request_hash.clone(),
        text,
        transcript_text,
        overrides,
        images: Vec::new(),
        annotations: Vec::new(),
        dispatch_attempts: 0,
        dispatch_error: None,
        next_retry_at: None,
    };
    Ok(crate::store::StoredQueuedChatMessage {
        id: id.clone(),
        session_id: session_id.to_string(),
        client_turn_id: id,
        request_hash,
        payload_json: serde_json::to_string(&payload)?,
        created_at,
    })
}

fn persist_busy_queue_with_revisions(
    store: &Store,
    session_id: &str,
    mut message: QueuedMessage,
    plans: &mut HashMap<String, (u64, bool)>,
    permissions: &mut HashMap<String, (u64, String)>,
) -> Result<QueuedMessage> {
    let old_plan = plans.get(session_id).cloned();
    let old_permission = permissions.get(session_id).cloned();
    stamp_turn_revisions(&mut message.overrides, session_id, plans, permissions);
    match persist_busy_queued_message(store, session_id, message) {
        Ok(message) => Ok(message),
        Err(error) => {
            match old_plan {
                Some(value) => {
                    plans.insert(session_id.to_string(), value);
                }
                None => {
                    plans.remove(session_id);
                }
            }
            match old_permission {
                Some(value) => {
                    permissions.insert(session_id.to_string(), value);
                }
                None => {
                    permissions.remove(session_id);
                }
            }
            Err(error)
        }
    }
}

/// Persist busy-send settings and its queued payload as one atomic write.
/// The caller publishes to the in-memory queue only after this commits.
fn persist_busy_queued_message(
    store: &Store,
    session_id: &str,
    mut message: QueuedMessage,
) -> Result<QueuedMessage> {
    let tx = store.begin_immediate()?;
    if let Some(plan_mode) = message.overrides.plan_mode {
        let current = store
            .get_chat_session(session_id)?
            .ok_or_else(|| anyhow!("chat session not found"))?;
        let reset_pending = !plan_mode
            && current.harness == "codex"
            && (current.plan_mode || current.plan_reset_pending);
        // Every busy send carries the composer's plan state, so
        // only write when it actually moves.
        if current.plan_mode != plan_mode || current.plan_reset_pending != reset_pending {
            store.set_chat_session_plan_state(session_id, plan_mode, reset_pending)?;
        }
        message.overrides.plan_mode = None;
        message.overrides.plan_revision = None;
    }
    if let Some(permission_mode) = message.overrides.permission_mode.take() {
        store.set_chat_session_permission_mode(session_id, &permission_mode)?;
        message.overrides.permission_revision = None;
    }
    store.insert_queued_chat_message(&StoredQueuedChatMessage {
        id: message.id.clone(),
        session_id: session_id.to_string(),
        client_turn_id: message.client_turn_id.clone(),
        request_hash: message.request_hash.clone(),
        payload_json: serde_json::to_string(&message)?,
        created_at: now_ms(),
    })?;
    tx.commit()?;
    Ok(message)
}

/// The running turn's end of the steering channel.
pub type SteerReceiver = mpsc::UnboundedReceiver<SteerMessage>;

/// A running turn's steering sink, paired with the settings that turn is
/// actually running under. The session row is the wrong thing to compare a
/// send against: the composer persists a permission change *before* the
/// message that carries it, so the row already agrees while the live child
/// still holds the old policy.
struct SteerSink {
    tx: mpsc::UnboundedSender<SteerMessage>,
    settings: TurnSettings,
}

/// The composer selections a turn started with, in the wire vocabulary a send
/// carries.
#[derive(Default)]
struct TurnSettings {
    model: Option<String>,
    service_tier: Option<String>,
    permission_mode: Option<String>,
    plan_mode: bool,
    reasoning_level: Option<String>,
}

impl TurnSettings {
    fn of(ctx: &TurnCtx) -> Self {
        Self {
            model: ctx.model.clone(),
            service_tier: ctx.service_tier.clone(),
            permission_mode: ctx
                .permission_mode
                .and_then(|mode| crate::local::harness::permission_id_for_mode(&ctx.harness, mode)),
            plan_mode: ctx.plan_mode,
            reasoning_level: ctx.reasoning_level.clone(),
        }
    }

    /// Whether a send's settings are the ones this turn is already running
    /// under. A real change only takes effect at a turn boundary, so it routes
    /// the message to the queue instead of the live turn.
    fn accept(&self, overrides: &TurnOverrides) -> bool {
        let matches = |sent: Option<&str>, running: Option<&str>| {
            sent.filter(|value| !value.is_empty())
                .is_none_or(|value| running == Some(value))
        };
        (!overrides.clear_model || self.model.is_none())
            && matches(overrides.model.as_deref(), self.model.as_deref())
            && matches(
                overrides.service_tier.as_deref(),
                self.service_tier.as_deref(),
            )
            && matches(
                overrides.permission_mode.as_deref(),
                self.permission_mode.as_deref(),
            )
            && matches(
                overrides.reasoning_level.as_deref(),
                Some(
                    self.reasoning_level
                        .as_deref()
                        .unwrap_or(crate::local::harness::REASONING_DEFAULT_ID),
                ),
            )
            && overrides
                .plan_mode
                .is_none_or(|mode| mode == self.plan_mode)
    }
}

/// A message handed to a turn already in flight: what the transcript shows,
/// and the expanded text the harness receives.
#[derive(Debug, Clone)]
pub struct SteerMessage {
    pub display: String,
    pub text: String,
    // Original queue-compatible payload and identity, retained through fallback.
    submission: Option<Box<QueuedMessage>>,
}

impl SteerMessage {
    pub(crate) fn id(&self) -> String {
        self.submission
            .as_ref()
            .map(|queued| queued.id.clone())
            .unwrap_or_else(|| format!("steer:{}", self.display))
    }

    pub(crate) fn client_turn_id(&self) -> Option<&str> {
        self.submission
            .as_ref()
            .map(|queued| queued.client_turn_id.as_str())
    }

    #[cfg(test)]
    pub(crate) fn test_with_id(id: &str, text: &str) -> Self {
        Self {
            display: text.to_string(),
            text: text.to_string(),
            submission: Some(Box::new(QueuedMessage {
                id: id.to_string(),
                client_turn_id: format!("ct_{id}"),
                request_hash: format!("hash_{id}"),
                text: text.to_string(),
                transcript_text: None,
                overrides: TurnOverrides::default(),
                images: Vec::new(),
                annotations: Vec::new(),
                dispatch_attempts: 0,
                dispatch_error: None,
                next_retry_at: None,
            })),
        }
    }

    #[cfg(test)]
    pub(crate) fn to_stored_queued(&self, session_id: &str) -> StoredQueuedChatMessage {
        let queued = self
            .submission
            .as_ref()
            .expect("test steer must carry submission");
        StoredQueuedChatMessage {
            id: queued.id.clone(),
            session_id: session_id.to_string(),
            client_turn_id: queued.client_turn_id.clone(),
            request_hash: queued.request_hash.clone(),
            payload_json: serde_json::to_string(queued).unwrap(),
            created_at: 1,
        }
    }
}

#[derive(Clone)]
struct AnnotatedText {
    text: String,
    annotations: Vec<TextAnnotation>,
}

struct TranscriptDisplay {
    text: Option<String>,
    annotations: Option<Vec<TextAnnotation>>,
    /// A re-sampled turn re-sends the anchor's attachments and annotations, which
    /// would otherwise build a stray duplicate bubble even with the text blanked.
    record_user_message: bool,
}

struct SendTurnRequest {
    messages: Vec<AnnotatedText>,
    prepared_input: Option<String>,
    replace_settings: bool,
    transcript: TranscriptDisplay,
    overrides: TurnOverrides,
    images: TurnAttachments,
    admission: TurnAdmission,
    client_turn_id: Option<String>,
    request_hash: Option<String>,
}

enum TurnAdmission {
    QueueIfBusy,
    RejectIfBusy,
    Preclaimed(TurnGuard),
}

struct TurnSubmissionSetup {
    store: Store,
    session: StoredChatSession,
    existing: Option<StoredChatTurn>,
    receipt: Option<crate::store::steering::ChatSubmission>,
    admission: TurnAdmission,
}

async fn load_turn_submission_with_store(
    session_id: String,
    client_turn_id: String,
    admission: TurnAdmission,
    open: impl FnOnce() -> Result<Store> + Send + 'static,
) -> Result<TurnSubmissionSetup> {
    crate::local::blocking::run(move || {
        // A preclaimed retry owns its reservation until the actual worker
        // finishes, even if the request waiting on this read is cancelled.
        let mut admission = admission;
        let reusable = match &mut admission {
            TurnAdmission::Preclaimed(guard)
                if guard.admitted_turn.is_none() && guard.unstarted_usage.is_none() =>
            {
                guard.store.take()
            }
            _ => None,
        };
        let store = match reusable {
            Some(store) => *store,
            None => open()?,
        };
        let session = store
            .get_chat_session(&session_id)?
            .ok_or_else(|| anyhow!("chat session not found"))?;
        let existing = store.get_chat_turn_by_client_id(&session_id, &client_turn_id)?;
        let receipt = if matches!(&admission, TurnAdmission::Preclaimed(_)) {
            None // Promotion is rechecked atomically in admit_chat_turn.
        } else {
            store.chat_submission(&session_id, &client_turn_id)?
        };
        Ok(TurnSubmissionSetup {
            store,
            session,
            existing,
            receipt,
            admission,
        })
    })
    .await?
}

/// Replayed files are already on disk, so a fork never re-decodes or duplicates
/// them.
enum TurnAttachments {
    Uploaded(Vec<ImageAttachment>),
    Replayed(Vec<SavedAttachment>),
}

impl TurnAttachments {
    fn hash_value(&self) -> Value {
        match self {
            Self::Uploaded(images) => json!(images),
            Self::Replayed(saved) => json!(saved
                .iter()
                .map(|attachment| json!({
                    "fileName": attachment.file_name,
                    "displayName": attachment.display_name,
                }))
                .collect::<Vec<_>>()),
        }
    }

    fn save(self, project: &str) -> Result<Vec<SavedAttachment>> {
        match self {
            Self::Uploaded(images) => save_images(&images, project),
            Self::Replayed(saved) => Ok(saved),
        }
    }

    fn has_image_inputs(&self, project: &str) -> bool {
        let package_has_images = |id: &str| -> bool {
            crate::local::materials::get(id, project)
                .map(|pkg| {
                    pkg.files
                        .iter()
                        .any(|f| f.format == "image" || f.status == "needs-vision")
                })
                .unwrap_or(false)
        };
        match self {
            Self::Uploaded(images) => images.iter().any(|img| {
                img.media_type.starts_with("image/")
                    || img.material_id.as_deref().is_some_and(package_has_images)
            }),
            Self::Replayed(saved) => saved.iter().any(|att| {
                (!att.is_pdf && att.material_id.is_none())
                    || att.material_id.as_deref().is_some_and(package_has_images)
            }),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum TurnSubmission {
    Started(String),
    Queued(String),
    QueuedExisting(String),
    Steered(String),
    Existing(String),
    NotStarted,
}

fn client_turn_conflict() -> crate::error::Error {
    crate::error::Error::new(ClientTurnConflict)
}

pub fn is_client_turn_conflict(error: &crate::error::Error) -> bool {
    error.downcast_ref::<ClientTurnConflict>().is_some()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageResult {
    /// A queued submission has no durable turn yet, so this is its client turn id.
    pub turn_id: String,
    pub queued: bool,
    pub existing: bool,
    /// A native registration replay uses a receipt ID rather than a turn ID.
    pub steered: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryState {
    NotSent,
    Rejected,
    Accepted,
    Unknown,
}

impl DeliveryState {
    fn as_str(self) -> &'static str {
        match self {
            Self::NotSent => "not_sent",
            Self::Rejected => "rejected",
            Self::Accepted => "accepted",
            Self::Unknown => "unknown",
        }
    }

    fn recovery_action(self) -> &'static str {
        match self {
            Self::NotSent | Self::Rejected => "retry",
            Self::Accepted | Self::Unknown => "continue",
        }
    }
}

fn contextualize_messages(
    messages: Vec<AnnotatedText>,
    mut expand: impl FnMut(&str) -> String,
) -> String {
    messages
        .into_iter()
        .map(|message| {
            let text = expand(&message.text);
            with_selected_chat_context(text, &message.annotations)
        })
        .filter(|text| !text.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn transcript_parts(
    display_text: &str,
    saved_images: &[SavedAttachment],
    annotations: &[TextAnnotation],
) -> Vec<WirePart> {
    let mut parts = Vec::new();
    if !display_text.is_empty() {
        parts.push(WirePart::text("p0", display_text.to_string()));
    }
    for (i, attachment) in saved_images.iter().enumerate() {
        let mut part = WirePart::image(format!("img{i}"), attachment.file_name.clone());
        if attachment.material_id.is_some() {
            part.kind = "material".into();
        }
        parts.push(part);
    }
    for (i, annotation) in annotations.iter().enumerate() {
        parts.push(WirePart::annotation(
            format!("annotation{i}"),
            annotation.text.trim(),
        ));
    }
    parts
}

enum SelectedSlashSkill {
    Builtin {
        name: &'static str,
        instructions: String,
    },
    User {
        instructions: String,
    },
}

fn slash_skill_name(token: &str) -> Option<String> {
    let name = token.strip_prefix('/')?;
    if name.is_empty() || name.contains('/') {
        return None;
    }
    Some(name.to_ascii_lowercase())
}

async fn prepare_project_slash_worktree(
    project: &LocalProject,
    text: &str,
    session_id: &str,
    worktree: &std::path::Path,
) {
    let has_project_skill = text
        .split_whitespace()
        .filter_map(slash_skill_name)
        .any(|name| {
            matches!(
                crate::local::user_skills::parse_selection(&name),
                Some((_, crate::local::user_skills::SkillSelection::Project))
            )
        });
    if !has_project_skill || worktree.exists() {
        return;
    }
    let (project, session_id) = (project.clone(), session_id.to_string());
    let _ = crate::local::blocking::run(move || {
        let store = Store::open()?;
        crate::local::git::ensure_session_worktree(&store, &project, &session_id)
    })
    .await;
}

fn prepare_project_slash_worktree_sync(
    store: &Store,
    project: &LocalProject,
    text: &str,
    session_id: &str,
) {
    let has_project_skill = text
        .split_whitespace()
        .filter_map(slash_skill_name)
        .any(|name| {
            matches!(
                crate::local::user_skills::parse_selection(&name),
                Some((_, crate::local::user_skills::SkillSelection::Project))
            )
        });
    if !has_project_skill
        || crate::local::git::existing_session_worktree_path(store, project, session_id)
            .is_ok_and(|path| path.exists())
    {
        return;
    }
    let _ = crate::local::git::ensure_session_worktree(store, project, session_id);
}

fn selected_slash_skills(
    project: &LocalProject,
    text: &str,
    harness: Option<&str>,
    worktree: Option<&std::path::Path>,
) -> (Vec<SelectedSlashSkill>, bool) {
    let has_request = text
        .split_whitespace()
        .filter(|token| slash_skill_name(token).is_none())
        .any(|token| token.chars().any(char::is_alphanumeric));
    let mut seen = HashSet::new();
    let mut selected = Vec::new();
    for token in text.split_whitespace() {
        let Some(name) = slash_skill_name(token) else {
            continue;
        };
        if seen.contains(&name) {
            continue;
        }
        if let Some(skill) = crate::local::skills::CATALOG
            .iter()
            .find(|skill| skill.name.eq_ignore_ascii_case(&name))
        {
            if let Some(instructions) = crate::local::skills::instructions(
                skill.name,
                has_request,
                project.github_enabled(),
            ) {
                seen.insert(name);
                selected.push(SelectedSlashSkill::Builtin {
                    name: skill.name,
                    instructions,
                });
            }
        } else if let Some(instructions) = crate::local::user_skills::instructions(
            &name,
            harness,
            worktree,
            Some(std::path::Path::new(&project.repo_path)),
        ) {
            seen.insert(name);
            selected.push(SelectedSlashSkill::User { instructions });
        }
    }
    (selected, has_request)
}

/// Bundled catalog only: user skill names are free text and stay local.
pub(crate) fn builtin_slash_skill_names(project: &LocalProject, text: &str) -> Vec<&'static str> {
    selected_slash_skills(project, text, None, None)
        .0
        .into_iter()
        .filter_map(|skill| match skill {
            SelectedSlashSkill::Builtin { name, .. } => Some(name),
            SelectedSlashSkill::User { .. } => None,
        })
        .collect()
}

/// Slash tokens select supplementary instructions. The transcript keeps the
/// exact message, while every recognized selection shares that complete request.
fn expand_slash_skills(
    project: &LocalProject,
    text: &str,
    harness: Option<&str>,
    worktree: Option<&std::path::Path>,
) -> String {
    let (selected, has_request) = selected_slash_skills(project, text, harness, worktree);
    if selected.is_empty() {
        return text.to_string();
    }

    let mut sections = Vec::with_capacity(selected.len());
    for skill in selected {
        sections.push(match skill {
            SelectedSlashSkill::Builtin { instructions, .. }
            | SelectedSlashSkill::User { instructions } => instructions,
        });
    }

    let mut expanded = format!(
        "Follow every selected skill or workflow below. Slash tokens select instructions; all selected instructions share one user request.\n\n{}",
        sections.join("\n\n")
    );
    if has_request {
        expanded.push_str("\n\nUser request:\n\n");
        expanded.push_str(text);
    }
    expanded
}

impl ChatHost {
    pub fn new(
        opencode: Arc<AgentHost>,
        codex: Arc<crate::local::codex::CodexHost>,
        claude: Arc<crate::local::claude::ClaudeHost>,
    ) -> Self {
        let (events, _) = broadcast::channel(256);
        let mut restored_queue: HashMap<String, VecDeque<QueuedMessage>> = HashMap::new();
        if let Ok(rows) = Store::open().and_then(|store| store.list_queued_chat_messages()) {
            for row in rows {
                if let Ok(message) = serde_json::from_str::<QueuedMessage>(&row.payload_json) {
                    restored_queue
                        .entry(row.session_id)
                        .or_default()
                        .push_back(message);
                }
            }
        }
        Self {
            opencode,
            codex,
            claude,
            http: crate::net::loopback_client()
                .build()
                .expect("loopback http client"),
            events,
            turns: Arc::new(Mutex::new(HashMap::new())),
            cleanup_locks: std::sync::Mutex::new(HashMap::new()),
            submission_locks: std::sync::Mutex::new(HashMap::new()),
            durable_turns: std::sync::Mutex::new(HashMap::new()),
            turn_lease_gate: Arc::new(Mutex::new(())),
            restarting: std::sync::atomic::AtomicBool::new(false),
            resuming_quit_turns: std::sync::atomic::AtomicBool::new(false),
            deleting_sessions: Arc::new(std::sync::Mutex::new(HashSet::new())),
            respond_locks: Mutex::new(HashMap::new()),
            msg_write: std::sync::Mutex::new(()),
            prompt_answered: tokio::sync::broadcast::channel(16).0,
            pending_permissions: std::sync::Mutex::new(HashMap::new()),
            permission_review_locks: Mutex::new(HashMap::new()),
            recovery_locks: Mutex::new(HashMap::new()),
            gate_tokens: std::sync::Mutex::new(HashMap::new()),
            plan_changes: SessionRevisions::default(),
            permission_changes: SessionRevisions::default(),
            bridge_prompted: std::sync::Mutex::new(HashSet::new()),
            up_port: std::sync::OnceLock::new(),
            queued: std::sync::Mutex::new(restored_queue),
            queue_persistence: std::sync::Mutex::new(()),
            pending_client_turns: std::sync::Mutex::new(HashMap::new()),
            queue_dispatch_suppressed: std::sync::Mutex::new(HashSet::new()),
            queue_dispatch_cancelled: std::sync::Mutex::new(HashSet::new()),
            queue_cancellation_held: std::sync::Mutex::new(HashMap::new()),
            steering: std::sync::Mutex::new(HashMap::new()),
            opencode_steers: std::sync::Mutex::new(HashMap::new()),
            queue_dispatch_in_flight: std::sync::Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn track_opencode_steer(&self, session_id: &str, steer: SteerMessage) {
        self.opencode_steers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry(session_id.to_string())
            .or_default()
            .push(steer);
    }

    pub(crate) fn take_opencode_steer(
        &self,
        session_id: &str,
        steer_id: &str,
    ) -> Option<SteerMessage> {
        let mut map = self
            .opencode_steers
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let list = map.get_mut(session_id)?;
        let pos = list.iter().position(|steer| steer.id() == steer_id)?;
        let steer = list.remove(pos);
        if list.is_empty() {
            map.remove(session_id);
        }
        Some(steer)
    }

    pub(crate) fn pending_opencode_steer_ids(&self, session_id: &str) -> Vec<String> {
        self.opencode_steers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(session_id)
            .into_iter()
            .flatten()
            .map(SteerMessage::id)
            .collect()
    }

    pub(crate) fn take_opencode_steers_matching(
        &self,
        session_id: &str,
        ids: &[String],
    ) -> Vec<SteerMessage> {
        let mut map = self
            .opencode_steers
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(list) = map.remove(session_id) else {
            return Vec::new();
        };
        list.into_iter()
            .filter(|steer| ids.iter().any(|id| id == &steer.id()))
            .collect()
    }

    pub(crate) fn clear_opencode_steers(&self, session_id: &str) {
        self.opencode_steers
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session_id);
    }

    /// Record the port `orx up` bound (once, at startup) so plan-mode turns can
    /// hand it to the `orx mcp-gate` bridge.
    pub fn set_up_port(&self, port: u16) {
        let _ = self.up_port.set(port);
        self.opencode.set_up_port(port);
        self.codex.set_up_port(port);
    }

    /// The bound `orx up` port, if this host runs under a server (None in
    /// contexts with no HTTP surface — the bridge is skipped there).
    pub fn up_port(&self) -> Option<u16> {
        self.up_port.get().copied()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<(&'static str, Value)> {
        self.events.subscribe()
    }

    fn emit(&self, name: &'static str, data: Value) {
        let _ = self.events.send((name, data));
    }

    /// Publish an arbitrary named event onto the SSE broadcast that `/api/events`
    /// forwards. Used by non-chat features (e.g. the data-dir move) that want to
    /// stream progress to the UI without standing up a second channel.
    pub fn emit_event(&self, name: &'static str, data: Value) {
        self.emit(name, data);
    }

    /// Shut down both harness hosts' long-lived child processes. They respawn
    /// lazily on the next turn — used after a data-dir move so a child that
    /// captured the old path (Codex hard-pins `$ORX_DATA_DIR` at spawn) comes
    /// back resolving the new one.
    pub async fn shutdown_harnesses(&self) {
        self.opencode.shutdown().await;
        self.codex.shutdown().await;
        self.claude.shutdown().await;
    }

    pub async fn busy_sessions(&self) -> Vec<String> {
        self.turns.lock().await.keys().cloned().collect()
    }

    pub fn queued_count(&self) -> usize {
        self.queued
            .lock()
            .unwrap()
            .values()
            .map(VecDeque::len)
            .sum()
    }

    pub fn pending_permission_count(&self) -> usize {
        self.pending_permissions.lock().unwrap().len()
    }

    pub async fn interrupt_all(self: &Arc<Self>) {
        let sessions = self.busy_sessions().await;
        futures::future::join_all(sessions.iter().map(|session_id| self.interrupt(session_id)))
            .await;
    }

    /// Stop every active turn for server shutdown without marking it cancelled,
    /// leaving it for the next start to resume.
    /// Stops run together so shutdown waits on the slowest agent, not the sum.
    pub async fn stop_for_shutdown(self: &Arc<Self>) {
        let sessions = self.busy_sessions().await;
        let stops = sessions
            .iter()
            .map(|session_id| self.interrupt_with_mode(session_id, None, StopMode::Shutdown));
        futures::future::join_all(stops).await;
    }

    /// Resume each turn the last quit stopped, then run the queues waiting behind them.
    pub async fn resume_quit_turns(self: &Arc<Self>) {
        self.resuming_quit_turns
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let turns = match Store::open().and_then(|store| store.chat_turns_to_resume()) {
            Ok(turns) => turns,
            Err(error) => {
                eprintln!("orx up: could not read the turns the last quit stopped: {error:#}");
                Vec::new()
            }
        };
        for turn in turns {
            let Some(action) = turn.recovery_action.as_deref() else {
                continue;
            };
            if let Err(error) = self
                .recover_turn(
                    &turn.session_id,
                    &turn.id,
                    action,
                    RecoveryOverrides::default(),
                )
                .await
            {
                eprintln!(
                    "orx up: could not resume turn {} of chat {}: {error:#}",
                    turn.id, turn.session_id
                );
            }
        }
        self.resuming_quit_turns
            .store(false, std::sync::atomic::Ordering::SeqCst);
        self.resume_persisted_queues();
    }
}

pub struct TurnCtx {
    pub host: Arc<ChatHost>,
    pub turn_id: String,
    durable: bool,
    usage_execution_id: String,
    pub(crate) native_message_models: HashMap<String, crate::store::InvocationIdentity>,
    pub(crate) native_usage_scopes: HashSet<String>,
    delivery_state: DeliveryState,
    attempt_count: i64,
    retry_owner: Option<String>,
    retry_started_emitted: bool,
    retry_exhausted: bool,
    orx_retry_started: Option<Instant>,
    orx_retry_count: u32,
    terminal_error: Option<(String, String)>,
    pub session_id: String,
    /// Set on every turn of a session started by `orx agent spawn`, not just its first.
    pub spawned_helper: bool,
    pub harness: String,
    pub native_session_id: Option<String>,
    native_interrupt: NativeInterruptTarget,
    pub model: Option<String>,
    pub reset_codex_model: bool,
    /// Codex processing tier for this turn (`default` or `priority`).
    pub service_tier: Option<String>,
    /// Effective permission mode for this turn (session value; harness applies
    /// its own default when `None`).
    pub permission_mode: Option<crate::local::harness::PermissionMode>,
    /// Independent Plan state for Codex/OpenCode/Cursor.
    pub plan_mode: bool,
    /// Codex must attach one native `default` collaboration-mode mask after
    /// Plan is left, even if ORX restarted before the next turn.
    pub plan_reset_pending: bool,
    /// Effective reasoning-level wire id for this turn (harness-owned vocabulary;
    /// the harness interprets it, e.g. Claude → `--effort`). Default when `None`.
    pub reasoning_level: Option<String>,
    pub project: LocalProject,
    pub text: String,
    pub assistant: WireMessage,
    /// Latest context-window usage the harness reported this turn. Persisted at
    /// turn end; `report_usage` also streams it live over `chat.usage`.
    pub context_usage: Option<ContextUsage>,
    /// Messages the user sends into this turn while it runs. `None` on
    /// harnesses that can't take mid-turn input — those park sends instead.
    pub steering: Option<SteerReceiver>,
    last_flush: Instant,
    last_persist: Instant,
    last_persisted_snapshot: String,
    last_flushed_tool_states: Vec<(String, String)>,
    last_attempted_tool_states: Vec<(String, String)>,
    target_event_path: Option<PathBuf>,
    target_event_offset: u64,
    pending_target_events: Vec<(String, String, String, String, String)>,
    target_event_bindings: HashMap<String, Vec<String>>,
}

mod session_env;
mod watcher;
use session_env::child_path;
#[cfg(all(test, unix))]
use session_env::{bash_env_hook, zsh_startup_wrapper, zshenv_hook, BIN_DIR_ENV};
pub use session_env::{
    harness_log, in_local_session, launching_chat_harness, launching_chat_session, prepare_env,
    set_chat_session_env, trusted_up_port, CHAT_HARNESS_ENV, CHAT_SESSION_ENV, LOCAL_SESSION_ENV,
    UP_AUTH_TOKEN_ENV, UP_VERSION_ENV,
};
pub(crate) use session_env::{set_up_auth_token, up_auth_token};
pub use watcher::watch_runs;
#[cfg(test)]
use watcher::{
    deliver_notification, first_wakeup_per_session, process_chat_spawns,
    process_run_monitoring_alerts, process_run_wakeups, run_monitoring_text, run_notification_id,
    run_wakeup_text, settle_spawn_start, spawn_notification_id, spawn_outcome, spawn_report_text,
    spawn_store_stage, Notification, SpawnOutcome, SPAWN_BRIEF_LIMIT, SPAWN_REPORT_LIMIT,
};

#[cfg(test)]
mod cap_tests;

#[cfg(test)]
mod bridge_tests;

#[cfg(test)]
mod run_wakeup_tests;

#[cfg(test)]
mod transcript_tree_tests;

#[cfg(test)]
mod steering_tests;

#[cfg(test)]
mod checkpoint_tests;

#[cfg(test)]
mod queue_settlement_tests;

#[cfg(test)]
mod queue_read_lock_tests;

#[cfg(test)]
mod debt_tests;

#[cfg(test)]
mod steering_receipt_tests;

#[cfg(test)]
mod idle_migration_tests;

#[cfg(test)]
mod research_settlement_tests;

#[cfg(test)]
mod helper_tests;
