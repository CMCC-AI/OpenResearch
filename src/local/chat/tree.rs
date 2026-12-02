use super::*;

// --- transcript tree ------------------------------------------------------------

/// Where to put the harness session id before re-sampling `anchor`'s turn.
/// `None` leaves it alone: turns recorded before this build carry no fork point,
/// and clearing it on their behalf would re-sample with none of the conversation
/// and strand the original thread. Only a turn that began a session may clear it.
pub(super) fn rewind_target(anchor: &StoredChatMessage) -> Option<Option<String>> {
    match &anchor.base_native_session_id {
        Some(base) => Some(Some(base.clone())),
        None if anchor.parent_id.is_none() => Some(None),
        None => None,
    }
}

/// The user message whose turn `message` belongs to — itself for a user message,
/// otherwise the nearest user ancestor on its branch.
pub(super) fn turn_anchor<'a>(
    messages: &'a [StoredChatMessage],
    message: &'a StoredChatMessage,
) -> Option<&'a StoredChatMessage> {
    let mut current = message;
    loop {
        if current.role == "user" {
            return Some(current);
        }
        let parent = current.parent_id.as_deref()?;
        current = messages.iter().find(|m| m.id == parent)?;
    }
}

/// The newest tip below `from`, following the most recent child at each step.
/// Selecting a fork selects the whole branch under it, not just that message.
pub(super) fn branch_tip<'a>(
    messages: &'a [StoredChatMessage],
    from: &'a StoredChatMessage,
) -> &'a StoredChatMessage {
    let mut tip = from;
    // `list_chat_messages` is ordered oldest-first, so the last match is newest.
    while let Some(child) = messages
        .iter()
        .rfind(|m| m.parent_id.as_deref() == Some(tip.id.as_str()))
    {
        tip = child;
    }
    tip
}

/// The branch ending at `leaf`, oldest first. An absent or unknown leaf falls
/// back to the whole list, which is exactly right for a session that has never
/// been forked.
pub(super) fn active_path<'a>(
    messages: &'a [StoredChatMessage],
    leaf: Option<&str>,
) -> Vec<&'a StoredChatMessage> {
    let Some(mut current) = leaf.and_then(|id| messages.iter().find(|m| m.id == id)) else {
        return messages.iter().collect();
    };
    let mut path = vec![current];
    while let Some(parent) = current.parent_id.as_deref() {
        let Some(found) = messages.iter().find(|m| m.id == parent) else {
            break;
        };
        current = found;
        path.push(current);
    }
    path.reverse();
    path
}

pub(super) fn side_chat_context<'a>(
    messages: impl IntoIterator<Item = &'a StoredChatMessage>,
) -> Option<String> {
    let snapshot = crate::local::harness::transcript_snapshot(messages);
    (!snapshot.is_empty()).then(|| format!(
        "<orx-side-chat-context>\nThis is a side chat branched from another chat, which may still be running in this same worktree. Use this snapshot of that chat, taken when the side chat opened, to answer questions about its work. Do not modify files unless the user asks.\n{snapshot}\n</orx-side-chat-context>"
    ))
}

pub(super) fn effective_bootstrap_context(
    store: &Store,
    session: &StoredChatSession,
) -> Result<Option<String>> {
    if let Some(context) = &session.bootstrap_context {
        return Ok(Some(context.clone()));
    }
    let (Some(parent), Some(leaf)) = (
        &session.side_parent_session_id,
        &session.side_parent_leaf_id,
    ) else {
        return Ok(None);
    };
    let messages = store.list_chat_messages(parent)?;
    if !messages.iter().any(|message| &message.id == leaf) {
        return Err(anyhow!("side chat parent context is unavailable"));
    }
    Ok(side_chat_context(active_path(&messages, Some(leaf))))
}

pub(super) fn side_chat_session(
    parent: &StoredChatSession,
    messages: &[StoredChatMessage],
) -> StoredChatSession {
    let leaf = parent
        .active_leaf_id
        .as_ref()
        .filter(|id| messages.iter().any(|m| &m.id == *id));
    // Legacy transcripts without a valid leaf keep their existing snapshot semantics.
    let bootstrap_context = if leaf.is_none() && !messages.is_empty() {
        side_chat_context(messages.iter())
    } else {
        None
    };
    let now = now_ms();
    StoredChatSession {
        id: format!("chat_{}", uuid::Uuid::new_v4()),
        project_id: parent.project_id.clone(),
        harness: parent.harness.clone(),
        native_session_id: None,
        title: None,
        title_source: None,
        model: parent.model.clone(),
        service_tier: parent.service_tier.clone(),
        // Claude keeps Plan in its permission mode; a side chat starts outside Plan.
        permission_mode: parent.permission_mode.clone().filter(|mode| {
            crate::local::harness::permission_mode_for(&parent.harness, mode)
                != Some(crate::local::harness::PermissionMode::Plan)
        }),
        plan_mode: false,
        plan_reset_pending: false,
        reasoning_level: parent.reasoning_level.clone(),
        archived: false,
        context_usage_json: None,
        bootstrap_context,
        goal: None,
        autonomy: parent.autonomy.clone(),
        active_leaf_id: None,
        parent_session_id: None,
        side_parent_session_id: Some(parent.id.clone()),
        side_parent_leaf_id: leaf.cloned(),
        created_at: now,
        updated_at: now,
    }
}

/// Attachments of a turn being re-sampled. The files are already on disk from
/// the original send, so a fork points at them instead of rewriting the bytes.
pub(super) fn replayed_attachments(parts: &[WirePart]) -> Result<Vec<SavedAttachment>> {
    let dir = attachments_dir()?;
    let mut saved = Vec::new();
    for part in parts
        .iter()
        .filter(|part| part.kind == "image" || part.kind == "material")
    {
        let Some(file_name) = part.text.clone() else {
            continue;
        };
        if part.kind == "material" {
            saved.push(SavedAttachment {
                path: crate::local::materials::package_dir(&file_name)?.join("manifest.json"),
                display_name: "研究材料".into(),
                is_pdf: false,
                material_id: Some(file_name.clone()),
                file_name,
            });
            continue;
        }
        // Names are server-minted (`att-<uuid>__<name>`); anything with a path
        // separator did not come from `save_images`.
        if file_name.contains('/') || file_name.contains('\\') || file_name.contains("..") {
            continue;
        }
        let path = dir.join(&file_name);
        if !path.exists() {
            continue;
        }
        let display_name = file_name
            .split_once("__")
            .map(|(_, name)| name.to_string())
            .unwrap_or_else(|| file_name.clone());
        let is_pdf = file_name.ends_with(".pdf");
        saved.push(SavedAttachment {
            file_name,
            path,
            display_name,
            is_pdf,
            material_id: None,
        });
    }
    Ok(saved)
}

/// What a fork of a turn re-samples.
pub enum ForkKind {
    /// Ask the same question again: the user message is reused, so only the
    /// assistant reply is new and the two replies sit side by side under it.
    Retry,
    /// Ask a different question in its place, as a sibling of the original user
    /// message.
    Edit(String),
}

// --- shared adapter helpers ----------------------------------------------------

/// Transcript replay for the UI.
#[allow(dead_code)]
pub fn list_messages(session_id: &str) -> Result<Vec<WireMessage>> {
    let store = Store::open()?;
    list_messages_with_store(&store, session_id)
}

pub(crate) fn list_messages_with_store(
    store: &Store,
    session_id: &str,
) -> Result<Vec<WireMessage>> {
    Ok(store
        .list_chat_messages(session_id)?
        .iter()
        .map(stored_to_wire)
        .collect())
}

/// Materialize restart recovery on the assistant message linked to every turn
/// the store just converted from in-flight to failed. Nothing is replayed.
pub fn reconcile_unfinished_turns(store: &Store) -> Result<()> {
    materialize_unfinished_turns(store, store.reconcile_unfinished_chat_turns()?).map(|_| ())
}

pub(super) fn materialize_unfinished_turns(
    store: &Store,
    turns: Vec<StoredChatTurn>,
) -> Result<Vec<(String, WireMessage)>> {
    let mut messages = Vec::new();
    for turn in turns {
        let action = turn.recovery_action.as_deref().unwrap_or({
            if matches!(turn.delivery_state.as_str(), "not_sent" | "rejected") {
                "retry"
            } else {
                "continue"
            }
        });
        let mut message = store
            .get_chat_message(&turn.assistant_message_id)?
            .as_ref()
            .map(stored_to_wire)
            .unwrap_or(WireMessage {
                id: turn.assistant_message_id.clone(),
                role: "assistant".into(),
                parts: Vec::new(),
                created_at: turn.created_at,
                completed_at: None,
                parent_id: turn.user_message_id.clone(),
            });
        message.parts.retain(|part| part.id != "turn-retry");
        let mut part = WirePart::tool(
            "turn-recovery",
            "error",
            "error",
            turn.error_message.clone(),
        );
        if let Some(state) = part.state.as_mut() {
            state.input = Some(json!({
                "turnId": turn.id,
                "errorKind": turn.error_kind,
                "recoveryAction": action,
            }));
        }
        upsert_preserving_children(&mut message.parts, part);
        let stored = StoredChatMessage {
            id: message.id.clone(),
            session_id: turn.session_id.clone(),
            role: message.role.clone(),
            parts_json: serde_json::to_string(&message.parts)?,
            created_at: message.created_at,
            completed_at: message.completed_at,
            parent_id: message.parent_id.clone(),
            base_native_session_id: None,
            result_native_session_id: None,
        };
        if store.upsert_chat_recovery_message_if_actionable(&turn.id, &stored)? {
            messages.push((turn.session_id, message));
        }
    }
    Ok(messages)
}
