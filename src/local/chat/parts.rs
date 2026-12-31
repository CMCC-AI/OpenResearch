use std::io::{Read, Write};
use std::path::PathBuf;

use super::*;

/// Min interval between mid-turn persist+broadcast flushes (streaming parts
/// can update many times a second; the final flush is always unconditional).
pub(super) const FLUSH_INTERVAL: Duration = Duration::from_millis(75);
/// Streaming checkpoints bound crash loss; explicit/final flushes remain immediate.
pub(super) const CHECKPOINT_INTERVAL: Duration = Duration::from_secs(1);

/// Max chars of a tool part's `output`/`error` kept on the wire and in the
/// store. The chat host supplies full messages to its subscribers; legacy SSE
/// clients also receive full frames, while opt-in clients use deltas. Cap
/// outputs before both broadcasts and periodic checkpoints. The UI never shows more than 20k chars of a
/// tool output anyway (ToolRow slices); capping below that keeps the
/// truncation marker visible under the UI's own slice.
pub(super) const TOOL_TEXT_CAP: usize = 16_000;
pub(super) const TOOL_TEXT_TRUNCATION_MARKER: &str = "\n… [output truncated]";
pub(super) const TOOL_TARGET_CAP: usize = 256;
pub(super) const TOOL_TARGET_INSPECTION_CAP: usize = 1_024;
pub(super) const TOOL_TARGET_SCAN_BYTES: usize = 256_000;
pub(super) const CHAT_TARGET_FILE_ENV: &str = "ORX_CHAT_TARGET_FILE";
pub(super) const CHAT_TARGET_POINTER_ENV: &str = "ORX_CHAT_TARGET_POINTER";

/// Keep the head and tail of `text` within [`TOOL_TEXT_CAP`] chars, marking
/// the omitted middle. Idempotent — an already-capped string is left alone.
pub(super) fn cap_tool_text(text: &mut String) {
    // Bytes >= chars, so a string within the cap in bytes needs no scan.
    if text.len() <= TOOL_TEXT_CAP {
        return;
    }
    let char_count = text.chars().count();
    if char_count <= TOOL_TEXT_CAP {
        return;
    }
    let retained = TOOL_TEXT_CAP - TOOL_TEXT_TRUNCATION_MARKER.chars().count();
    let head_chars = retained / 2;
    let tail_chars = retained - head_chars;
    let head_end = text
        .char_indices()
        .nth(head_chars)
        .map(|(i, _)| i)
        .unwrap_or(text.len());
    let tail_start = text
        .char_indices()
        .nth(char_count - tail_chars)
        .map(|(i, _)| i)
        .unwrap_or(text.len());
    let mut capped = String::with_capacity(text.len().min(TOOL_TEXT_CAP));
    capped.push_str(&text[..head_end]);
    capped.push_str(TOOL_TEXT_TRUNCATION_MARKER);
    capped.push_str(&text[tail_start..]);
    *text = capped;
}

pub(super) fn bounded_tool_scan_windows(text: &str) -> Vec<&str> {
    if text.len() <= TOOL_TARGET_SCAN_BYTES {
        return vec![text];
    }
    let window_bytes = TOOL_TARGET_SCAN_BYTES / 2;
    let mut end = window_bytes;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let mut start = text.len() - window_bytes;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    vec![&text[..end], &text[start..]]
}

pub(super) fn valid_tool_target(value: &str) -> bool {
    let bytes = value.as_bytes();
    (bytes.len() == 8 && bytes.iter().all(u8::is_ascii_hexdigit))
        || (bytes.len() == 36
            && bytes.iter().enumerate().all(|(index, byte)| {
                if matches!(index, 8 | 13 | 18 | 23) {
                    *byte == b'-'
                } else {
                    byte.is_ascii_hexdigit()
                }
            }))
}

pub(super) fn tool_command(input: &serde_json::Map<String, Value>) -> &str {
    let arguments = input.get("arguments").and_then(Value::as_object);
    [
        input.get("command"),
        input.get("cmd"),
        arguments.and_then(|a| a.get("command")),
        arguments.and_then(|a| a.get("cmd")),
    ]
    .into_iter()
    .flatten()
    .find_map(Value::as_str)
    .unwrap_or("")
}

pub(super) fn push_tool_target(targets: &mut Vec<String>, seen: &mut HashSet<String>, value: &str) {
    if targets.len() >= TOOL_TARGET_CAP {
        return;
    }
    let candidate = value.trim_matches(|char: char| !char.is_ascii_hexdigit() && char != '-');
    if valid_tool_target(candidate) {
        let normalized = candidate.to_ascii_lowercase();
        if seen.insert(normalized.clone()) {
            targets.push(normalized);
        }
    }
}

pub(super) fn marker_tool_targets(
    text: &str,
    resource: &str,
    targets: &mut Vec<String>,
    seen: &mut HashSet<String>,
) {
    let marker = if resource == "runs" {
        "[orx-run:"
    } else {
        "[orx-experiment:"
    };
    for line in text.lines() {
        if targets.len() >= TOOL_TARGET_CAP {
            break;
        }
        let trimmed = line.trim();
        if let Some(start) = trimmed.find(marker) {
            if let Some(value) = trimmed[start + marker.len()..].split(']').next() {
                push_tool_target(targets, seen, value);
            }
        }
    }
}

pub(super) fn heuristic_tool_targets(
    text: &str,
    resource: &str,
    targets: &mut Vec<String>,
    seen: &mut HashSet<String>,
) {
    let endpoint = format!("/{resource}/");
    for line in text.lines() {
        if targets.len() >= TOOL_TARGET_CAP {
            break;
        }
        let trimmed = line.trim();
        if let Some(start) = trimmed.find(&endpoint) {
            if let Some(value) = trimmed[start + endpoint.len()..]
                .split(|char: char| !char.is_ascii_hexdigit() && char != '-')
                .next()
            {
                push_tool_target(targets, seen, value);
            }
        }
        if resource == "runs" {
            let lower = trimmed.to_ascii_lowercase();
            if let Some(value) = lower.strip_prefix("run id:") {
                push_tool_target(targets, seen, value);
            }
        } else if let Some(value) = trimmed.strip_prefix("id:") {
            push_tool_target(targets, seen, value);
        }
    }
}

pub(super) fn strip_tool_target_markers(text: &mut String) {
    if !text.contains("[orx-") {
        return;
    }
    let filtered = text
        .split_inclusive('\n')
        .filter(|line| {
            let trimmed = line.trim();
            !(trimmed.starts_with("[orx-run:") || trimmed.starts_with("[orx-experiment:"))
                || !trimmed.ends_with(']')
        })
        .collect::<String>();
    *text = filtered;
}

pub(super) fn preserve_tool_targets(state: &mut WireToolState) {
    let Some(input) = state.input.as_mut().and_then(Value::as_object_mut) else {
        return;
    };
    let normalized_command = tool_command(input)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    let resource = if normalized_command.contains("orx logs") {
        "runs"
    } else if normalized_command.contains("orx exp status")
        || normalized_command.contains("orx exp desc")
    {
        "experiments"
    } else {
        return;
    };
    let key = if resource == "runs" {
        "runTargetIds"
    } else {
        "experimentTargetIds"
    };
    let authority_key = format!("{key}Authoritative");
    let texts = [state.output.as_deref(), state.error.as_deref()]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
    let mut marker_targets = Vec::new();
    let mut marker_seen = HashSet::new();
    for text in &texts {
        for window in bounded_tool_scan_windows(text) {
            marker_tool_targets(window, resource, &mut marker_targets, &mut marker_seen);
        }
    }
    let previously_authoritative = input
        .get(&authority_key)
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let authoritative = !marker_targets.is_empty() || previously_authoritative;
    let existing = input
        .get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .take(TOOL_TARGET_INSPECTION_CAP)
        .collect::<Vec<_>>();
    let mut targets = Vec::new();
    let mut seen = HashSet::new();
    if !marker_targets.is_empty() {
        if previously_authoritative {
            for target in existing {
                push_tool_target(&mut targets, &mut seen, target);
            }
        }
        for target in marker_targets {
            push_tool_target(&mut targets, &mut seen, &target);
        }
    } else {
        for target in existing {
            push_tool_target(&mut targets, &mut seen, target);
        }
        if !authoritative {
            for text in &texts {
                for window in bounded_tool_scan_windows(text) {
                    heuristic_tool_targets(window, resource, &mut targets, &mut seen);
                }
            }
        }
    }
    if !targets.is_empty() {
        input.insert(key.into(), json!(targets));
    }
    if authoritative {
        input.insert(authority_key, Value::Bool(true));
    }
    if let Some(legacy) = input.get("targetIds").and_then(Value::as_array) {
        let mut normalized = Vec::new();
        let mut legacy_seen = HashSet::new();
        for target in legacy
            .iter()
            .take(TOOL_TARGET_INSPECTION_CAP)
            .filter_map(Value::as_str)
        {
            push_tool_target(&mut normalized, &mut legacy_seen, target);
        }
        input.insert("targetIds".into(), json!(normalized));
    }
    if let Some(output) = state.output.as_mut() {
        cap_tool_text(output);
    }
    if let Some(error) = state.error.as_mut() {
        cap_tool_text(error);
    }
    if let Some(output) = state.output.as_mut() {
        strip_tool_target_markers(output);
    }
    if let Some(error) = state.error.as_mut() {
        strip_tool_target_markers(error);
    }
}

pub(super) fn safe_session_name(session_id: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut encoded = String::with_capacity(session_id.len() * 2);
    for byte in session_id.as_bytes() {
        encoded.push(HEX[(byte >> 4) as usize] as char);
        encoded.push(HEX[(byte & 0x0f) as usize] as char);
    }
    encoded
}

pub(super) fn target_event_path(session_id: &str, message_id: &str) -> PathBuf {
    let safe = safe_session_name(session_id);
    let message = safe_session_name(message_id);
    crate::store::data_dir()
        .join("chat-targets")
        .join(format!("{safe}-{message}.events"))
}

pub(super) fn target_event_pointer(session_id: &str) -> PathBuf {
    crate::store::data_dir()
        .join("chat-targets")
        .join(format!("{}.current", safe_session_name(session_id)))
}

pub(super) fn shell_hook_dir(session_id: &str) -> PathBuf {
    crate::store::data_dir()
        .join("chat-shell")
        .join(safe_session_name(session_id))
}

pub(super) fn target_event_start(session_id: &str, message_id: &str) -> (PathBuf, u64) {
    let path = target_event_path(session_id, message_id);
    let _ = std::fs::remove_file(&path);
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::File::create(&path);
    let _ = std::fs::write(
        target_event_pointer(session_id),
        path.to_string_lossy().as_bytes(),
    );
    (path, 0)
}

pub fn record_chat_target(resource: &str, target: &str) {
    let Some(path) = std::env::var_os(CHAT_TARGET_FILE_ENV).map(PathBuf::from) else {
        return;
    };
    if !matches!(resource, "runs" | "experiments") || !valid_tool_target(target) {
        return;
    }
    let Some(parent) = path.parent() else {
        return;
    };
    if std::fs::create_dir_all(parent).is_err() {
        return;
    }
    if let Ok(file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .read(true)
        .open(path)
    {
        let scope = std::env::var("ORX_CHAT_TOOL_SCOPE").unwrap_or_default();
        let command = std::env::var("ORX_CHAT_TOOL_COMMAND").unwrap_or_default();
        let cwd = std::env::current_dir()
            .ok()
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default();
        let event = json!({
            "scope": scope.to_string(),
            "command": command,
            "cwd": cwd,
            "resource": resource,
            "target": target,
        });
        if let Ok(mut encoded) = serde_json::to_vec(&event) {
            encoded.push(b'\n');
            let mut lock = fd_lock::RwLock::new(file);
            if let Ok(mut guard) = lock.write() {
                let _ = guard.write_all(&encoded);
            };
        }
    }
}

pub(super) fn target_command_matches(command: &str, command_hint: &str, resource: &str) -> bool {
    let resource_matches = if resource == "runs" {
        command.contains("orx logs")
    } else {
        command.contains("orx exp status") || command.contains("orx exp desc")
    };
    resource_matches
        && (command_hint.is_empty()
            || command.contains(command_hint)
            || command_hint.contains(command))
}

pub(super) fn target_candidates(
    parts: &[WirePart],
    command_hint: &str,
    resource: &str,
    candidates: &mut Vec<(String, String, Option<String>)>,
) {
    for part in parts.iter().rev() {
        target_candidates(&part.children, command_hint, resource, candidates);
        let Some(input) = part
            .state
            .as_ref()
            .and_then(|state| state.input.as_ref())
            .and_then(Value::as_object)
        else {
            continue;
        };
        let command = tool_command(input)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_ascii_lowercase();
        if target_command_matches(&command, command_hint, resource) {
            let cwd = input
                .get("cwd")
                .or_else(|| input.get("workdir"))
                .and_then(Value::as_str)
                .map(str::to_string);
            candidates.push((part.id.clone(), command, cwd));
        }
    }
}

pub(super) fn attach_target_to_ids(
    parts: &mut [WirePart],
    part_ids: &HashSet<String>,
    resource: &str,
    target: &str,
) {
    for part in parts {
        attach_target_to_ids(&mut part.children, part_ids, resource, target);
        if !part_ids.contains(&part.id) {
            continue;
        }
        let Some(input) = part
            .state
            .as_mut()
            .and_then(|state| state.input.as_mut())
            .and_then(Value::as_object_mut)
        else {
            continue;
        };
        let key = if resource == "runs" {
            "runTargetIds"
        } else {
            "experimentTargetIds"
        };
        let mut targets = input
            .get(key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .take(TOOL_TARGET_INSPECTION_CAP)
            .map(str::to_string)
            .collect::<Vec<_>>();
        let mut seen = targets
            .iter()
            .map(|value| value.to_ascii_lowercase())
            .collect();
        push_tool_target(&mut targets, &mut seen, target);
        input.insert(key.into(), json!(targets));
        input.insert(format!("{key}Authoritative"), Value::Bool(true));
    }
}

pub(super) fn attach_target_event(
    parts: &mut [WirePart],
    bound_part_ids: Option<&[String]>,
    claimed_part_ids: &HashSet<String>,
    command_hint: &str,
    cwd_hint: &str,
    resource: &str,
    target: &str,
) -> Vec<String> {
    let ids = if let Some(bound) = bound_part_ids {
        bound.iter().cloned().collect::<HashSet<_>>()
    } else {
        let normalized_hint = command_hint
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_ascii_lowercase();
        let mut candidates = Vec::new();
        target_candidates(parts, &normalized_hint, resource, &mut candidates);
        if !cwd_hint.is_empty()
            && candidates
                .iter()
                .any(|(_, _, cwd)| cwd.as_deref() == Some(cwd_hint))
        {
            candidates.retain(|(_, _, cwd)| cwd.as_deref() == Some(cwd_hint));
        }
        candidates.retain(|(id, _, _)| !claimed_part_ids.contains(id));
        let Some((_, selected_command, _)) = candidates.first() else {
            return Vec::new();
        };
        let selected_command = selected_command.clone();
        let ids = candidates
            .into_iter()
            .filter(|(_, command, _)| command == &selected_command)
            .map(|(id, _, _)| id)
            .collect::<HashSet<_>>();
        if ids.len() != 1 {
            return Vec::new();
        }
        ids
    };
    attach_target_to_ids(parts, &ids, resource, target);
    ids.into_iter().collect()
}

pub(super) fn reconcile_target_file(session_id: &str, message_id: &str) -> Option<WireMessage> {
    let path = target_event_path(session_id, message_id);
    let mut contents = String::new();
    if let Ok(file) = std::fs::File::open(&path) {
        let _ = file
            .take(TOOL_TARGET_SCAN_BYTES as u64)
            .read_to_string(&mut contents);
    }
    let Ok(store) = Store::open() else {
        return None;
    };
    let message = reconcile_target_message(&store, session_id, message_id, &contents)?;
    let _ = std::fs::remove_file(path);
    remove_target_pointer_if_matches(session_id, message_id);
    Some(message)
}

pub(super) fn reconcile_target_message(
    store: &Store,
    session_id: &str,
    message_id: &str,
    contents: &str,
) -> Option<WireMessage> {
    // Tool recovery concerns one message, not every transcript payload. Retain
    // the session boundary that the old session-scoped list query enforced.
    let stored = store.get_chat_message(message_id).ok()??;
    if stored.session_id != session_id {
        return None;
    }
    let mut message = stored_to_wire(&stored);
    let mut bindings = HashMap::new();
    let mut claimed = HashSet::new();
    for line in contents.lines().take(TOOL_TARGET_INSPECTION_CAP) {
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
        let cwd = event.get("cwd").and_then(Value::as_str).unwrap_or_default();
        let bound = bindings.get(scope).map(Vec::as_slice);
        let part_ids = attach_target_event(
            &mut message.parts,
            bound,
            &claimed,
            command,
            cwd,
            resource,
            target,
        );
        if part_ids.is_empty() {
            continue;
        }
        bindings
            .entry(scope.to_string())
            .or_insert_with(|| part_ids.clone());
        claimed.extend(part_ids);
    }
    settle_interrupted_tool_parts(&mut message.parts);
    if store
        .upsert_chat_message(&StoredChatMessage {
            id: message.id.clone(),
            session_id: session_id.to_string(),
            role: message.role.clone(),
            parts_json: serde_json::to_string(&message.parts).unwrap_or_default(),
            ..stored
        })
        .is_err()
    {
        return None;
    }
    Some(message)
}

pub(super) fn settle_interrupted_tool_parts(parts: &mut [WirePart]) {
    for part in parts {
        settle_interrupted_tool_parts(&mut part.children);
        if let Some(state) = part.state.as_mut() {
            if state.status == "running" {
                state.status = "interrupted".into();
            }
        }
    }
}

pub(super) fn remove_target_pointer_if_matches(session_id: &str, message_id: &str) {
    let pointer = target_event_pointer(session_id);
    let expected = target_event_path(session_id, message_id);
    remove_target_pointer_if_matches_at(&pointer, &expected);
}

pub(super) fn remove_target_pointer_if_matches_at(
    pointer: &std::path::Path,
    expected: &std::path::Path,
) {
    if std::fs::read_to_string(pointer)
        .ok()
        .is_some_and(|path| path == expected.to_string_lossy())
    {
        let _ = std::fs::remove_file(pointer);
    }
}

pub fn cleanup_session_transcript_artifacts(session_id: &str) {
    let directory = crate::store::data_dir().join("chat-targets");
    let prefix = format!("{}-", safe_session_name(session_id));
    if let Ok(entries) = std::fs::read_dir(&directory) {
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if name.starts_with(&prefix) && name.ends_with(".events") {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    let _ = std::fs::remove_file(target_event_pointer(session_id));
    let _ = std::fs::remove_dir_all(shell_hook_dir(session_id));
}

/// Find a part by id anywhere in the tree (depth-first), returning `&mut` to it.
/// Shared by the harnesses that route sub-agent events into a spawn part's
/// `children`.
pub fn find_part_mut<'a>(parts: &'a mut [WirePart], id: &str) -> Option<&'a mut WirePart> {
    for part in parts.iter_mut() {
        if part.id == id {
            return Some(part);
        }
        if let Some(found) = find_part_mut(&mut part.children, id) {
            return Some(found);
        }
    }
    None
}

/// Upsert by id, carrying forward the existing part's `children`. Used for spawn
/// parts: a fresh build has empty children, but the sub-agent transcript already
/// streamed into the on-transcript part — replacing the whole part would drop it.
/// Non-spawn parts have no children, so this is equivalent to a plain upsert.
pub fn upsert_preserving_children(parts: &mut Vec<WirePart>, mut part: WirePart) {
    match parts.iter_mut().find(|p| p.id == part.id) {
        Some(existing) => {
            part.phase = part.phase.or(existing.phase);
            if part.children.is_empty() {
                part.children = std::mem::take(&mut existing.children);
            }
            if let (Some(incoming), Some(previous)) = (part.state.as_mut(), existing.state.as_ref())
            {
                if let (Some(incoming_input), Some(previous_input)) = (
                    incoming.input.as_mut().and_then(Value::as_object_mut),
                    previous.input.as_ref(),
                ) {
                    for key in [
                        "runTargetIds",
                        "runTargetIdsAuthoritative",
                        "experimentTargetIds",
                        "experimentTargetIdsAuthoritative",
                        "targetIds",
                    ] {
                        if !incoming_input.contains_key(key) {
                            if let Some(value) = previous_input.get(key) {
                                incoming_input.insert(key.into(), value.clone());
                            }
                        }
                    }
                }
            }
            *existing = part;
        }
        None => parts.push(part),
    }
}

/// Bound every live tool part's `output`/`error` before persistence. The
/// head-and-tail cap keeps accepting new tail output without growing memory.
fn cap_tool_input(input: &mut Value) {
    match input {
        Value::String(text) => cap_tool_text(text),
        Value::Array(items) => items.iter_mut().for_each(cap_tool_input),
        Value::Object(fields) => fields.values_mut().for_each(cap_tool_input),
        Value::Null | Value::Bool(_) | Value::Number(_) => {}
    }
}

pub(super) fn cap_tool_parts(parts: &mut [WirePart]) {
    for part in parts.iter_mut() {
        if let Some(state) = part.state.as_mut() {
            preserve_tool_targets(state);
            if state.status != "running" {
                if let Some(input) = state.input.as_mut() {
                    cap_tool_input(input);
                }
            }
            if let Some(output) = state.output.as_mut() {
                cap_tool_text(output);
            }
            if let Some(error) = state.error.as_mut() {
                cap_tool_text(error);
            }
        }
        cap_tool_parts(&mut part.children);
    }
}

pub(super) fn tool_state_signature(parts: &[WirePart]) -> Vec<(String, String)> {
    fn collect(parts: &[WirePart], parent: &str, states: &mut Vec<(String, String)>) {
        for part in parts {
            let path = if parent.is_empty() {
                part.id.clone()
            } else {
                format!("{parent}/{}", part.id)
            };
            if let Some(state) = &part.state {
                states.push((path.clone(), state.status.clone()));
            }
            collect(&part.children, &path, states);
        }
    }

    let mut states = Vec::new();
    collect(parts, "", &mut states);
    states
}
