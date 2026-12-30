use rusqlite::{params, OptionalExtension};
use serde::Serialize;

use crate::error::{anyhow, Result};

use super::chat_sessions::{upsert_chat_message_with, StoredChatMessage};
use super::migrations::{expire_turn_leases, QUIT_ERROR_KIND, RECOVERY_ACTION_SQL};
use super::{now_ms, steering, Store};

impl Store {
    /// Admit one user turn and its transcript bubble as one durable operation.
    ///
    /// The `(session_id, client_turn_id)` pair is the browser-to-server
    /// idempotency key. A duplicate with the same request hash returns the
    /// existing row; a different payload is rejected without changing either
    /// the transcript or the turn.
    pub fn admit_chat_turn(
        &self,
        user_message: Option<&StoredChatMessage>,
        turn: &StoredChatTurn,
    ) -> Result<ChatTurnAdmission> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let session_exists = tx
            .query_row(
                "SELECT 1 FROM chat_sessions WHERE id = ?1",
                params![turn.session_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if !session_exists {
            return Err(anyhow!("chat session not found"));
        }
        let existing = tx
            .query_row(
                &format!(
                    "SELECT {CHAT_TURN_COLS} FROM chat_turns
                     WHERE session_id = ?1 AND client_turn_id = ?2"
                ),
                params![turn.session_id, turn.client_turn_id],
                row_to_chat_turn,
            )
            .optional()?;
        if let Some(existing) = existing {
            tx.commit()?;
            return Ok(if existing.request_hash == turn.request_hash {
                ChatTurnAdmission::Existing(Box::new(existing))
            } else {
                ChatTurnAdmission::Conflict
            });
        }
        let steer = tx
            .query_row(
                "SELECT id, request_hash FROM chat_steering_requests s
             WHERE s.session_id = ?1 AND s.client_turn_id = ?2
             AND NOT (s.state = 'queued' AND s.request_hash = ?3 AND EXISTS (
                 SELECT 1 FROM chat_queued_messages q WHERE q.session_id = s.session_id
                 AND q.client_turn_id = s.client_turn_id AND q.request_hash = s.request_hash))",
                params![turn.session_id, turn.client_turn_id, turn.request_hash],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        if let Some((id, hash)) = steer {
            return Ok(if hash == turn.request_hash {
                ChatTurnAdmission::Steered(id)
            } else {
                ChatTurnAdmission::Conflict
            });
        }
        let mut prepared_input_override: Option<String> = None;
        if let Some(message) = user_message {
            tx.execute(
                "INSERT INTO chat_messages
                 (id, session_id, role, parts_json, created_at, parent_id,
                  base_native_session_id, result_native_session_id, completed_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                params![
                    message.id,
                    message.session_id,
                    message.role,
                    message.parts_json,
                    message.created_at,
                    message.parent_id,
                    message.base_native_session_id,
                    message.result_native_session_id,
                    message.completed_at,
                ],
            )?;
            tx.execute(
                "UPDATE chat_sessions SET active_leaf_id = ?2 WHERE id = ?1",
                params![message.session_id, message.id],
            )?;
            // 建会话时暂存的工作流在首条真实用户消息入库后同事务绑定：此时 session_ids 已沿
            // 新 active_leaf_id 读到本条消息的材料包，计划 v1 直接冻结正确材料范围，且任何一步
            // 失败都会连同用户消息与 turn 一起回滚（调用方已跳过预拼 research 上下文，绑定后补回）。
            let pending = self
                .research_for_session(&turn.session_id)?
                .and_then(|study| {
                    if study.plans.is_empty() {
                        study
                            .pending_workflow_draft_id
                            .map(|draft_id| (study.objective, draft_id))
                    } else {
                        None
                    }
                });
            if let Some((objective, draft_id)) = pending {
                self.research_use_workflow(&turn.session_id, &draft_id, &objective)?;
                let mut input = turn.prepared_input.clone();
                if let Some(context) = crate::local::research::turn_context(self, &turn.session_id)?
                {
                    input.push_str(&context);
                }
                prepared_input_override = Some(input);
            }
        }
        let prepared_input = prepared_input_override
            .as_deref()
            .unwrap_or(&turn.prepared_input);
        tx.execute(
            "INSERT INTO chat_turns
             (id, session_id, user_message_id, assistant_message_id, client_turn_id,
              request_hash, prepared_input, settings_json, state, delivery_state,
              attempt_count, next_retry_at, error_kind, error_message, recovery_action,
              recovered_by_turn_id, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                     ?14, ?15, ?16, ?17, ?18)",
            params![
                turn.id,
                turn.session_id,
                turn.user_message_id,
                turn.assistant_message_id,
                turn.client_turn_id,
                turn.request_hash,
                prepared_input,
                turn.settings_json,
                turn.state,
                turn.delivery_state,
                turn.attempt_count,
                turn.next_retry_at,
                turn.error_kind,
                turn.error_message,
                turn.recovery_action,
                turn.recovered_by_turn_id,
                turn.created_at,
                turn.updated_at,
            ],
        )?;
        self.research_bind_nudge_turn_in_tx(&turn.session_id, &turn.id)?;
        tx.commit()?;
        Ok(ChatTurnAdmission::Inserted)
    }

    pub fn get_chat_turn(&self, session_id: &str, turn_id: &str) -> Result<Option<StoredChatTurn>> {
        Ok(self
            .conn
            .query_row(
                &format!(
                    "SELECT {CHAT_TURN_COLS} FROM chat_turns WHERE id = ?1 AND session_id = ?2"
                ),
                params![turn_id, session_id],
                row_to_chat_turn,
            )
            .optional()?)
    }

    pub fn latest_chat_turn(&self, session_id: &str) -> Result<Option<StoredChatTurn>> {
        Ok(self
            .conn
            .query_row(
                &format!(
                    "SELECT {CHAT_TURN_COLS} FROM chat_turns WHERE session_id = ?1
                     ORDER BY created_at DESC, rowid DESC LIMIT 1"
                ),
                params![session_id],
                row_to_chat_turn,
            )
            .optional()?)
    }

    pub fn get_chat_turn_by_client_id(
        &self,
        session_id: &str,
        client_turn_id: &str,
    ) -> Result<Option<StoredChatTurn>> {
        Ok(self
            .conn
            .query_row(
                &format!(
                    "SELECT {CHAT_TURN_COLS} FROM chat_turns
                     WHERE session_id = ?1 AND client_turn_id = ?2"
                ),
                params![session_id, client_turn_id],
                row_to_chat_turn,
            )
            .optional()?)
    }

    /// One indexed snapshot across queue promotion; absence is not a rejection.
    pub fn chat_submission_by_client_id(
        &self,
        session_id: &str,
        client_turn_id: &str,
    ) -> Result<Option<(String, String)>> {
        Ok(self
            .chat_submission(session_id, client_turn_id)?
            .map(|receipt| (receipt.kind, receipt.id)))
    }

    pub fn chat_native_thread_has_named_model(
        &self,
        session_id: &str,
        native_session_id: &str,
    ) -> Result<bool> {
        Ok(self.conn.query_row(
            "SELECT EXISTS (
                SELECT 1 FROM chat_turns t
                JOIN chat_messages m ON m.id = t.assistant_message_id
                WHERE t.session_id = ?1 AND m.result_native_session_id = ?2
                  AND json_extract(t.settings_json, '$.model') IS NOT NULL
            )",
            params![session_id, native_session_id],
            |row| row.get(0),
        )?)
    }

    pub fn insert_queued_chat_message(&self, message: &StoredQueuedChatMessage) -> Result<()> {
        let changed = self.conn.execute(
            "INSERT INTO chat_queued_messages
             (id, session_id, client_turn_id, request_hash, payload_json, created_at)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6
             WHERE EXISTS (SELECT 1 FROM chat_sessions WHERE id = ?2)
             AND NOT EXISTS (SELECT 1 FROM chat_steering_requests
                 WHERE session_id = ?2 AND client_turn_id = ?3)",
            params![
                message.id,
                message.session_id,
                message.client_turn_id,
                message.request_hash,
                message.payload_json,
                message.created_at,
            ],
        )?;
        if changed == 0 {
            if self
                .chat_submission(&message.session_id, &message.client_turn_id)?
                .is_some_and(|receipt| receipt.request_hash != message.request_hash)
            {
                return Err(crate::error::Error::new(steering::ClientTurnConflict));
            }
            return Err(anyhow!(
                "chat session missing or request already registered as steering"
            ));
        }
        Ok(())
    }

    pub fn update_queued_chat_message(&self, id: &str, payload_json: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_queued_messages SET payload_json = ?2 WHERE id = ?1",
            params![id, payload_json],
        )?;
        Ok(())
    }

    pub fn delete_queued_chat_message(&self, id: &str) -> Result<()> {
        self.conn.execute(
            "DELETE FROM chat_queued_messages WHERE id = ?1",
            params![id],
        )?;
        Ok(())
    }

    pub fn delete_queued_chat_messages_for_session(&self, session_id: &str) -> Result<()> {
        self.conn.execute(
            "DELETE FROM chat_queued_messages WHERE session_id = ?1",
            params![session_id],
        )?;
        Ok(())
    }

    pub fn list_queued_chat_messages(&self) -> Result<Vec<StoredQueuedChatMessage>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, session_id, client_turn_id, request_hash, payload_json, created_at
             FROM chat_queued_messages ORDER BY created_at ASC, rowid ASC",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(StoredQueuedChatMessage {
                id: row.get(0)?,
                session_id: row.get(1)?,
                client_turn_id: row.get(2)?,
                request_hash: row.get(3)?,
                payload_json: row.get(4)?,
                created_at: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn list_queued_chat_messages_for_session(
        &self,
        session_id: &str,
    ) -> Result<Vec<StoredQueuedChatMessage>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, session_id, client_turn_id, request_hash, payload_json, created_at
             FROM chat_queued_messages WHERE session_id = ?1
             ORDER BY created_at ASC, rowid ASC",
        )?;
        let rows = stmt.query_map(params![session_id], |row| {
            Ok(StoredQueuedChatMessage {
                id: row.get(0)?,
                session_id: row.get(1)?,
                client_turn_id: row.get(2)?,
                request_hash: row.get(3)?,
                payload_json: row.get(4)?,
                created_at: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn update_chat_turn_progress(
        &self,
        id: &str,
        state: &str,
        delivery_state: &str,
        attempt_count: i64,
        next_retry_at: Option<i64>,
    ) -> Result<()> {
        let tx = self.begin_immediate()?;
        let changed = tx.execute(
            "UPDATE chat_turns SET state = ?2, delivery_state = ?3, attempt_count = ?4,
                 next_retry_at = ?5, updated_at = ?6
             WHERE id = ?1 AND state IN ('preparing', 'retrying', 'running')",
            params![
                id,
                state,
                delivery_state,
                attempt_count,
                next_retry_at,
                now_ms()
            ],
        )?;
        if changed > 0 && (state == "running" || attempt_count > 0) {
            if let Some(session_id) = tx
                .query_row(
                    "SELECT session_id FROM chat_turns WHERE id = ?1",
                    params![id],
                    |row| row.get::<_, String>(0),
                )
                .optional()?
            {
                self.research_confirm_turn_started_in_tx(&session_id, id)?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn complete_chat_turn(&self, id: &str) -> Result<bool> {
        let changed = self.conn.execute(
            "UPDATE chat_turns SET state = 'completed', next_retry_at = NULL,
                 error_kind = NULL, error_message = NULL, recovery_action = NULL,
                 updated_at = ?2 WHERE id = ?1
                   AND state IN ('preparing', 'retrying', 'running')",
            params![id, now_ms()],
        )?;
        Ok(changed > 0)
    }

    pub fn fail_chat_turn(
        &self,
        id: &str,
        delivery_state: &str,
        error_kind: &str,
        error_message: &str,
        recovery_action: Option<&str>,
    ) -> Result<bool> {
        let changed = self.conn.execute(
            "UPDATE chat_turns SET state = 'failed', delivery_state = ?2,
                 next_retry_at = NULL, error_kind = ?3, error_message = ?4,
                 recovery_action = ?5, updated_at = ?6 WHERE id = ?1
                   AND state IN ('preparing', 'retrying', 'running')",
            params![
                id,
                delivery_state,
                error_kind,
                error_message,
                recovery_action,
                now_ms(),
            ],
        )?;
        Ok(changed > 0)
    }

    pub fn interrupt_chat_turn(&self, id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_turns SET state = 'interrupted', next_retry_at = NULL,
                 recovery_action = NULL, error_kind = 'cancelled', updated_at = ?2
             WHERE id = ?1 AND state IN ('preparing', 'retrying', 'running', 'failed')
               AND recovered_by_turn_id IS NULL",
            params![id, now_ms()],
        )?;
        Ok(())
    }

    /// Claim a terminal recovery action exactly once. `Retry` reuses this row;
    /// `Continue` records the newly-created recovery turn after admission.
    pub fn mark_chat_turn_recovered(&self, id: &str, recovered_by: &str) -> Result<bool> {
        let changed = self.conn.execute(
            "UPDATE chat_turns SET recovered_by_turn_id = ?2, recovery_action = NULL,
                 updated_at = ?3
             WHERE id = ?1 AND recovered_by_turn_id IS NULL AND state = 'failed'",
            params![id, recovered_by, now_ms()],
        )?;
        Ok(changed > 0)
    }

    pub fn mark_chat_turn_recovered_with_message(
        &self,
        id: &str,
        recovered_by: &str,
        message: &StoredChatMessage,
    ) -> Result<bool> {
        let transaction = self.begin_immediate()?;
        let changed = transaction.execute(
            "UPDATE chat_turns SET recovered_by_turn_id = ?2, recovery_action = NULL,
                 updated_at = ?3
             WHERE id = ?1 AND recovered_by_turn_id IS NULL AND state = 'failed'",
            params![id, recovered_by, now_ms()],
        )?;
        if changed > 0 {
            upsert_chat_message_with(&transaction, message)?;
        }
        transaction.commit()?;
        Ok(changed > 0)
    }

    pub fn reset_chat_turn_for_retry(&self, id: &str, started_at: i64) -> Result<bool> {
        let transaction = self.begin_immediate()?;
        let changed = transaction.execute(
            "UPDATE chat_turns SET state = 'preparing', delivery_state = 'not_sent',
                 attempt_count = 0, next_retry_at = NULL, error_kind = NULL,
                 error_message = NULL, recovery_action = NULL, updated_at = ?2
             WHERE id = ?1 AND state = 'failed' AND recovery_action = 'retry'
                   AND recovered_by_turn_id IS NULL",
            params![id, started_at],
        )?;
        if changed > 0 {
            transaction.execute("UPDATE chat_activity_spans SET ended_at=observed_at WHERE ended_at IS NULL AND message_id=(SELECT assistant_message_id FROM chat_turns WHERE id=?1)",[id])?;
            transaction.execute(
                "UPDATE chat_messages SET completed_at = NULL, created_at = ?2 WHERE id =
                 (SELECT assistant_message_id FROM chat_turns WHERE id = ?1)",
                params![id, started_at],
            )?;
        }
        transaction.commit()?;
        Ok(changed > 0)
    }

    pub fn set_chat_turn_settings(&self, id: &str, settings_json: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_turns SET settings_json = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, settings_json, now_ms()],
        )?;
        Ok(())
    }

    pub fn set_chat_session_recovery_settings(
        &self,
        id: &str,
        model: Option<&str>,
        service_tier: Option<&str>,
        permission_mode: Option<&str>,
        plan_state: Option<(bool, bool)>,
        reasoning_level: Option<&str>,
    ) -> Result<()> {
        let transaction = self.begin_immediate()?;
        let (plan_mode, plan_reset_pending) = plan_state
            .map(|(mode, reset)| (Some(mode), Some(reset)))
            .unwrap_or((None, None));
        transaction.execute(
            "UPDATE chat_sessions
             SET model = ?2, service_tier = ?3, permission_mode = ?4,
                 plan_mode = COALESCE(?5, plan_mode),
                 plan_reset_pending = COALESCE(?6, plan_reset_pending),
                 reasoning_level = ?7, updated_at = ?8
             WHERE id = ?1",
            params![
                id,
                model,
                service_tier,
                permission_mode,
                plan_mode,
                plan_reset_pending,
                reasoning_level,
                now_ms()
            ],
        )?;
        transaction.commit()?;
        Ok(())
    }

    /// Fail an in-flight turn because this server is quitting, so the next start resumes it;
    /// a turn a crash cuts short waits for the user instead.
    pub fn fail_chat_turn_for_quit(&self, turn_id: &str) -> Result<()> {
        self.conn.execute(
            &format!(
                "UPDATE chat_turns
                 SET state = 'failed', error_kind = '{QUIT_ERROR_KIND}',
                     error_message = 'MobileSci quit before this turn finished.',
                     recovery_action = {RECOVERY_ACTION_SQL},
                     next_retry_at = NULL, updated_at = ?1
                 WHERE state IN ('preparing', 'retrying', 'running')
                   AND id = ?2"
            ),
            params![now_ms(), turn_id],
        )?;
        Ok(())
    }

    /// Turns a quit cut short that are still their chat's latest and unrecovered, oldest first.
    pub fn chat_turns_to_resume(&self) -> Result<Vec<StoredChatTurn>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {CHAT_TURN_COLS} FROM chat_turns
             WHERE state = 'failed' AND error_kind = '{QUIT_ERROR_KIND}'
               AND recovery_action IS NOT NULL AND recovered_by_turn_id IS NULL
               AND NOT EXISTS (
                 SELECT 1 FROM chat_turns later
                 WHERE later.session_id = chat_turns.session_id
                   AND (later.created_at, later.rowid) > (chat_turns.created_at, chat_turns.rowid)
               )
             ORDER BY created_at ASC"
        ))?;
        let rows = stmt.query_map([], row_to_chat_turn)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    /// On server startup no in-flight task survives. Convert unfinished rows
    /// into explicit, user-recoverable terminal states without replaying them.
    pub fn reconcile_unfinished_chat_turns(&self) -> Result<Vec<StoredChatTurn>> {
        // Sub-agent usage outliving its parent turn: its native connection died with the server.
        self.finalize_usage_turns("codex-late:", "cancelled")?;
        self.reconcile_unfinished_chat_turns_inner(true, &[])
    }

    pub fn reconcile_expired_unfinished_chat_turns(
        &self,
        held: &[String],
    ) -> Result<Vec<StoredChatTurn>> {
        self.reconcile_unfinished_chat_turns_inner(false, held)
    }

    fn reconcile_unfinished_chat_turns_inner(
        &self,
        include_existing_failures: bool,
        held: &[String],
    ) -> Result<Vec<StoredChatTurn>> {
        let now = now_ms();
        let transaction = self.begin_immediate()?;
        expire_turn_leases(&transaction, held)?;
        transaction.execute(
            "UPDATE chat_activity_spans SET ended_at=observed_at WHERE ended_at IS NULL AND NOT EXISTS(SELECT 1 FROM chat_turn_leases l WHERE l.chat_session_id=chat_activity_spans.session_id)", [],
        )?;
        let newly_reconciled = {
            let mut statement = transaction.prepare(
                "SELECT id FROM chat_turns
                 WHERE state IN ('preparing', 'retrying', 'running')
                   AND NOT EXISTS (
                     SELECT 1 FROM chat_turn_leases
                     WHERE chat_turn_leases.chat_session_id = chat_turns.session_id
                   )",
            )?;
            let rows = statement.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<std::result::Result<std::collections::HashSet<_>, _>>()?
        };
        transaction.execute(
            &format!(
                "UPDATE chat_turns
                 SET state = 'failed', error_kind = 'server_restarted',
                     error_message = 'MobileSci restarted before this turn finished.',
                     recovery_action = {RECOVERY_ACTION_SQL},
                     next_retry_at = NULL, updated_at = ?1
                 WHERE state IN ('preparing', 'retrying', 'running')
                   AND NOT EXISTS (
                     SELECT 1 FROM chat_turn_leases
                     WHERE chat_turn_leases.chat_session_id = chat_turns.session_id
                   )"
            ),
            params![now],
        )?;
        transaction.commit()?;
        self.recover_terminal_usage()?;
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {CHAT_TURN_COLS} FROM chat_turns
             WHERE state = 'failed' AND recovery_action IS NOT NULL
               AND recovered_by_turn_id IS NULL
             ORDER BY created_at ASC"
        ))?;
        let rows = stmt.query_map([], row_to_chat_turn)?;
        let rows = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        if include_existing_failures {
            Ok(rows)
        } else {
            Ok(rows
                .into_iter()
                .filter(|turn| newly_reconciled.contains(&turn.id))
                .collect())
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredChatTurn {
    pub id: String,
    pub session_id: String,
    pub user_message_id: Option<String>,
    pub assistant_message_id: String,
    pub client_turn_id: String,
    pub request_hash: String,
    pub prepared_input: String,
    pub settings_json: String,
    pub state: String,
    pub delivery_state: String,
    pub attempt_count: i64,
    pub next_retry_at: Option<i64>,
    pub error_kind: Option<String>,
    pub error_message: Option<String>,
    pub recovery_action: Option<String>,
    pub recovered_by_turn_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct StoredQueuedChatMessage {
    pub id: String,
    pub session_id: String,
    pub client_turn_id: String,
    pub request_hash: String,
    pub payload_json: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChatTurnAdmission {
    Inserted,
    Existing(Box<StoredChatTurn>),
    Steered(String),
    Conflict,
}

pub(super) const CHAT_TURN_COLS: &str = "id, session_id, user_message_id, assistant_message_id, \
    client_turn_id, request_hash, prepared_input, settings_json, state, delivery_state, \
    attempt_count, next_retry_at, error_kind, error_message, recovery_action, \
    recovered_by_turn_id, created_at, updated_at";

pub(super) fn row_to_chat_turn(
    row: &rusqlite::Row<'_>,
) -> std::result::Result<StoredChatTurn, rusqlite::Error> {
    Ok(StoredChatTurn {
        id: row.get(0)?,
        session_id: row.get(1)?,
        user_message_id: row.get(2)?,
        assistant_message_id: row.get(3)?,
        client_turn_id: row.get(4)?,
        request_hash: row.get(5)?,
        prepared_input: row.get(6)?,
        settings_json: row.get(7)?,
        state: row.get(8)?,
        delivery_state: row.get(9)?,
        attempt_count: row.get(10)?,
        next_retry_at: row.get(11)?,
        error_kind: row.get(12)?,
        error_message: row.get(13)?,
        recovery_action: row.get(14)?,
        recovered_by_turn_id: row.get(15)?,
        created_at: row.get(16)?,
        updated_at: row.get(17)?,
    })
}
