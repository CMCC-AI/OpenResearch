use rusqlite::{params, Connection};

use crate::error::{anyhow, Result};

use super::{now_ms, CHAT_TURN_LEASE_TTL_MS};

/// Delete turn leases not renewed within the TTL, except `held`, the claim tokens of this
/// process's running turns: a stall or sleep leaves them stale but their turns alive.
/// The recovery a turn cut short offers: replay a prompt the agent never saw, otherwise
/// ask it to carry on, since replaying could repeat work.
pub(super) const RECOVERY_ACTION_SQL: &str =
    "CASE WHEN delivery_state IN ('not_sent', 'rejected') THEN 'retry' ELSE 'continue' END";

pub(super) const QUIT_ERROR_KIND: &str = "server_quit";

pub(super) fn expire_turn_leases(conn: &Connection, held: &[String]) -> Result<()> {
    conn.execute(
        "DELETE FROM chat_turn_leases
         WHERE heartbeat_at < ?1 AND claim_token NOT IN (SELECT value FROM json_each(?2))",
        params![
            now_ms() - CHAT_TURN_LEASE_TTL_MS,
            serde_json::to_string(held)?
        ],
    )?;
    Ok(())
}

pub(super) fn migrate_chat_spawns(conn: &Connection) -> Result<()> {
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    tx.execute_batch("CREATE TABLE IF NOT EXISTS product_migrations (name TEXT PRIMARY KEY)")?;
    let migrated: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM product_migrations WHERE name = 'independent-chats-v0.2.19')",
        [],
        |row| row.get(0),
    )?;
    if migrated {
        return Ok(());
    }
    let exists: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_spawns')",
        [],
        |row| row.get(0),
    )?;
    if !exists {
        return Ok(());
    }
    let pending = {
        let mut statement = tx.prepare(
            "SELECT sp.session_id, sp.prompt, sp.requested_at FROM chat_spawns sp
             JOIN chat_sessions s ON s.id = sp.session_id
             WHERE sp.state IN ('pending', 'starting')
               AND NOT EXISTS (SELECT 1 FROM research_sessions rs WHERE rs.session_id = sp.session_id)
               AND NOT EXISTS (SELECT 1 FROM chat_turns t WHERE t.session_id = sp.session_id)
             ORDER BY sp.requested_at, sp.session_id",
        )?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()?
    };
    for (session_id, prompt, requested_at) in pending {
        let leased: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_turn_leases WHERE chat_session_id = ?1 AND heartbeat_at > ?2)",
            params![session_id, now_ms() - CHAT_TURN_LEASE_TTL_MS], |row| row.get(0),
        )?;
        if leased {
            return Err(anyhow!(
                "Stop the older OpenResearch process before migrating its pending agent chats."
            ));
        }
        let parts = {
            let mut statement = tx.prepare("SELECT role, parts_json FROM chat_messages WHERE session_id = ?1 ORDER BY created_at, rowid")?;
            let rows = statement.query_map(params![session_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?;
            rows.collect::<std::result::Result<Vec<_>, _>>()?
        };
        let brief_recorded = match parts.as_slice() {
            [] => false,
            [(role, parts)] if role == "user" => {
                let parts: Vec<crate::local::chat::WirePart> = serde_json::from_str(parts)?;
                let text = parts
                    .iter()
                    .filter(|part| part.kind == "text")
                    .filter_map(|part| part.text.as_deref())
                    .collect::<Vec<_>>()
                    .join("\n\n");
                if text.trim() != prompt.trim() {
                    continue;
                }
                true
            }
            _ => continue,
        };
        let message = crate::local::chat::legacy_opening_message(
            &session_id,
            prompt,
            requested_at,
            brief_recorded,
        )?;
        tx.execute(
            "INSERT OR IGNORE INTO chat_queued_messages (id, session_id, client_turn_id, request_hash, payload_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![message.id, message.session_id, message.client_turn_id, message.request_hash, message.payload_json, message.created_at],
        )?;
    }
    // Keep the product scheduler's schema for expert tasks and binary rollback.
    // Ordinary legacy helpers no longer wake their creators, as in upstream.
    tx.execute_batch("UPDATE chat_sessions SET parent_session_id = NULL
        WHERE id IN (SELECT session_id FROM chat_spawns)
          AND NOT EXISTS (SELECT 1 FROM research_sessions rs WHERE rs.session_id = chat_sessions.id);
        UPDATE chat_spawns SET state = 'done', claim_token = NULL, claimed_at = NULL
        WHERE NOT EXISTS (SELECT 1 FROM research_sessions rs WHERE rs.session_id = chat_spawns.session_id);
        INSERT INTO product_migrations (name) VALUES ('independent-chats-v0.2.19');")?;
    tx.commit()?;
    Ok(())
}

/// Recheck current rows on every open: older writers/imports may introduce
/// retired values after initial migration. A clean store only needs reads;
/// do not take SQLite's writer lock for dozens of no-op UPDATEs.
pub(super) fn normalize_permission_modes(conn: &Connection) -> Result<()> {
    // Keep these accepted values aligned with the conversions below. NULL
    // session modes are normalized; NULL preference modes remain unchanged.
    let needed: bool = conn.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM ui_state WHERE id = 1)
         OR EXISTS(SELECT 1 FROM chat_sessions WHERE
           (harness = 'claude-code' AND (permission_mode IS NULL OR permission_mode NOT IN ('manual','acceptEdits','plan','auto','bypassPermissions')))
           OR (harness = 'codex' AND (permission_mode IS NULL OR permission_mode NOT IN ('ask','approve-for-me','full-access')))
           OR (harness = 'opencode' AND (permission_mode IS NULL OR permission_mode NOT IN ('manual','auto','auto-approve'))))
         OR EXISTS(SELECT 1 FROM ui_state WHERE
           (preferred_harness = 'claude-code' AND preferred_permission_mode NOT IN ('manual','acceptEdits','auto','bypassPermissions'))
           OR (preferred_harness = 'codex' AND preferred_permission_mode NOT IN ('ask','approve-for-me','full-access'))
           OR (preferred_harness = 'opencode' AND preferred_permission_mode NOT IN ('manual','auto','auto-approve')))",
        [], |row| row.get(0),
    )?;
    if !needed {
        return Ok(());
    }
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)?;
    // Provider-owned permission ids + the independent Codex/OpenCode Plan
    // axis. These updates are idempotent and intentionally do not touch
    // Claude's native `plan`, Manual, or Accept edits modes.
    tx.execute(
        "UPDATE chat_sessions
         SET plan_mode = 1, permission_mode = 'ask'
         WHERE harness = 'codex' AND permission_mode = 'plan'",
        [],
    )?;
    tx.execute(
        "UPDATE chat_sessions
         SET plan_mode = 1, permission_mode = 'auto-approve'
         WHERE harness = 'opencode' AND permission_mode = 'plan'",
        [],
    )?;
    for (harness, old, new) in [
        ("claude-code", "ask", "manual"),
        ("claude-code", "default", "manual"),
        ("claude-code", "accept-edits", "acceptEdits"),
        ("claude-code", "bypass", "bypassPermissions"),
        ("codex", "auto", "approve-for-me"),
        ("codex", "bypass", "full-access"),
        ("codex", "accept-edits", "ask"),
        ("codex", "acceptEdits", "ask"),
        ("opencode", "default", "auto-approve"),
        ("opencode", "bypass", "auto-approve"),
        ("opencode", "ask", "auto-approve"),
        ("opencode", "accept-edits", "auto-approve"),
        ("opencode", "acceptEdits", "auto-approve"),
    ] {
        tx.execute(
            "UPDATE chat_sessions SET permission_mode = ?3
             WHERE harness = ?1 AND permission_mode = ?2",
            params![harness, old, new],
        )?;
    }
    tx.execute(
        "UPDATE chat_sessions SET permission_mode = 'auto'
         WHERE harness = 'claude-code'
           AND (permission_mode IS NULL OR permission_mode NOT IN
                ('manual', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'))",
        [],
    )?;
    tx.execute(
        "UPDATE chat_sessions SET permission_mode = 'approve-for-me'
         WHERE harness = 'codex'
           AND (permission_mode IS NULL OR permission_mode NOT IN
                ('ask', 'approve-for-me', 'full-access'))",
        [],
    )?;
    tx.execute(
        "UPDATE chat_sessions SET permission_mode = 'auto-approve'
         WHERE harness = 'opencode'
           AND (permission_mode IS NULL OR permission_mode NOT IN
                ('manual', 'auto', 'auto-approve'))",
        [],
    )?;
    // Seed before normalizing preferences: on the first open of an older
    // database the latest session may itself carry a retired mode or Plan.
    tx.execute(
        "INSERT OR IGNORE INTO ui_state (
             id, onboarding_completed, tour_completed,
             preferred_harness, preferred_model,
             preferred_service_tier, preferred_permission_mode, preferred_reasoning_level
         )
         SELECT 1,
                EXISTS(SELECT 1 FROM local_projects),
                EXISTS(SELECT 1 FROM local_projects),
                harness, model, service_tier, permission_mode, reasoning_level
         FROM (SELECT 1) seed
         LEFT JOIN chat_sessions ON chat_sessions.id = (
             SELECT id FROM chat_sessions ORDER BY updated_at DESC LIMIT 1
         )",
        [],
    )?;
    // Preferred-agent state never carries Plan for command-activated
    // harnesses: new sessions start in Build/Default until `/plan` is used.
    tx.execute(
        "UPDATE ui_state SET preferred_permission_mode = 'ask'
         WHERE preferred_harness = 'codex' AND preferred_permission_mode = 'plan'",
        [],
    )?;
    tx.execute(
        "UPDATE ui_state SET preferred_permission_mode = 'auto-approve'
         WHERE preferred_harness = 'opencode' AND preferred_permission_mode = 'plan'",
        [],
    )?;
    tx.execute(
        "UPDATE ui_state SET preferred_permission_mode = 'auto'
         WHERE preferred_harness = 'claude-code' AND preferred_permission_mode = 'plan'",
        [],
    )?;
    for (harness, old, new) in [
        ("claude-code", "ask", "manual"),
        ("claude-code", "default", "manual"),
        ("claude-code", "accept-edits", "acceptEdits"),
        ("claude-code", "bypass", "bypassPermissions"),
        ("codex", "auto", "approve-for-me"),
        ("codex", "bypass", "full-access"),
        ("opencode", "default", "auto-approve"),
        ("opencode", "bypass", "auto-approve"),
    ] {
        tx.execute(
            "UPDATE ui_state SET preferred_permission_mode = ?3
             WHERE preferred_harness = ?1 AND preferred_permission_mode = ?2",
            params![harness, old, new],
        )?;
    }
    tx.execute(
        "UPDATE ui_state SET preferred_permission_mode = 'auto'
         WHERE preferred_harness = 'claude-code'
           AND preferred_permission_mode NOT IN
               ('manual', 'acceptEdits', 'plan', 'auto', 'bypassPermissions')",
        [],
    )?;
    tx.execute(
        "UPDATE ui_state SET preferred_permission_mode = 'approve-for-me'
         WHERE preferred_harness = 'codex'
           AND preferred_permission_mode NOT IN ('ask', 'approve-for-me', 'full-access')",
        [],
    )?;
    tx.execute(
        "UPDATE ui_state SET preferred_permission_mode = 'auto-approve'
         WHERE preferred_harness = 'opencode'
           AND preferred_permission_mode NOT IN ('manual', 'auto', 'auto-approve')",
        [],
    )?;
    tx.commit()?;
    Ok(())
}
