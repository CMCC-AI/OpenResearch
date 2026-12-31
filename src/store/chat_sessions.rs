use rusqlite::{params, Connection, OptionalExtension};

use crate::error::{anyhow, Result};
use crate::local::autonomy::Autonomy;

use super::{now_ms, research_metrics, ProjectActivitySummary, Store};

impl Store {
    // --- chat sessions / messages ------------------------------------------

    pub fn create_chat_session(&self, s: &StoredChatSession) -> Result<()> {
        self.conn.execute(
            "INSERT INTO chat_sessions (id, project_id, harness, native_session_id, title, title_source, model,
                                        service_tier, permission_mode, plan_mode, plan_reset_pending, reasoning_level, archived, bootstrap_context,
                                        active_leaf_id, parent_session_id, created_at, updated_at, autonomy,
                                        side_parent_session_id, side_parent_leaf_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)",
            params![
                s.id,
                s.project_id,
                s.harness,
                s.native_session_id,
                s.title,
                s.title_source,
                s.model,
                s.service_tier,
                s.permission_mode,
                s.plan_mode,
                s.plan_reset_pending,
                s.reasoning_level,
                s.archived,
                s.bootstrap_context,
                s.active_leaf_id,
                s.parent_session_id,
                s.created_at,
                s.updated_at,
                s.autonomy,
                s.side_parent_session_id,
                s.side_parent_leaf_id,
            ],
        )?;
        Ok(())
    }

    pub fn get_chat_session(&self, id: &str) -> Result<Option<StoredChatSession>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {CHAT_SESSION_COLS} FROM chat_sessions WHERE id = ?1"
        ))?;
        let mut rows = stmt.query_map(params![id], row_to_chat_session)?;
        Ok(rows.next().transpose()?)
    }

    pub fn list_chat_sessions_by_project(
        &self,
        project_id: &str,
    ) -> Result<Vec<StoredChatSession>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {CHAT_SESSION_COLS} FROM chat_sessions WHERE project_id = ?1
             ORDER BY updated_at DESC"
        ))?;
        let rows = stmt.query_map(params![project_id], row_to_chat_session)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    /// Every project's sessions for the composer's `/resume` picker, capped so a
    /// long-lived install cannot turn one dialog open into a multi-megabyte read.
    pub fn list_all_chat_sessions(&self) -> Result<Vec<StoredChatSession>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {CHAT_SESSION_COLS} FROM chat_sessions WHERE side_parent_session_id IS NULL
             ORDER BY updated_at DESC LIMIT 500"
        ))?;
        let rows = stmt.query_map([], row_to_chat_session)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn list_sidebar_chat_sessions(
        &self,
        archived: Option<bool>,
        before: Option<(i64, &str)>,
    ) -> Result<Vec<StoredChatSession>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {CHAT_SESSION_COLS} FROM chat_sessions
             WHERE side_parent_session_id IS NULL AND parent_session_id IS NULL
               AND (?1 IS NULL OR archived = ?1)
               AND (?2 IS NULL OR updated_at < ?2 OR (updated_at = ?2 AND id < ?3))
             ORDER BY updated_at DESC, id DESC LIMIT 51"
        ))?;
        let rows = stmt.query_map(
            params![
                archived,
                before.map(|cursor| cursor.0),
                before.map(|cursor| cursor.1)
            ],
            row_to_chat_session,
        )?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn side_chats_of(&self, parent_id: &str) -> Result<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT id FROM chat_sessions WHERE side_parent_session_id = ?1")?;
        let rows = stmt.query_map(params![parent_id], |row| row.get(0))?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    /// The session whose worktree `id` runs in: its side-chat parent while that
    /// parent exists, else itself.
    pub fn chat_worktree_owner(&self, id: &str) -> Result<String> {
        let owner: Option<String> = self
            .conn
            .query_row(
                "SELECT parent.id FROM chat_sessions side
                 JOIN chat_sessions parent ON parent.id = side.side_parent_session_id
                 WHERE side.id = ?1",
                params![id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(owner.unwrap_or_else(|| id.to_string()))
    }

    pub fn list_chat_session_project_ids(&self) -> Result<Vec<(String, String)>> {
        let mut stmt = self
            .conn
            .prepare("SELECT id, project_id FROM chat_sessions")?;
        let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    /// Project totals include archived sessions so the agent count reflects
    /// every agent that has worked on the project, not only the visible rail.
    pub fn list_project_activity_summaries(&self) -> Result<Vec<ProjectActivitySummary>> {
        let mut stmt = self.conn.prepare(
            "WITH agent_counts AS (
                 SELECT project_id, COUNT(*) AS total_agents
                 FROM chat_sessions
                 WHERE side_parent_session_id IS NULL
                 GROUP BY project_id
             ),
             experiment_counts AS (
                 SELECT project_id, COUNT(*) AS total_experiments
                 FROM local_experiments
                 GROUP BY project_id
             ),
             running_experiment_counts AS (
                 SELECT runs.project_id, COUNT(DISTINCT runs.experiment_id) AS running_experiments
                 FROM runs
                 JOIN local_experiments
                   ON local_experiments.id = runs.experiment_id
                  AND local_experiments.project_id = runs.project_id
                 WHERE runs.status IN ('starting', 'running')
                 GROUP BY runs.project_id
             ),
             latest_messages AS (
                 SELECT chat_sessions.project_id, MAX(chat_messages.created_at) AS last_message_at
                 FROM chat_messages
                 JOIN chat_sessions ON chat_sessions.id = chat_messages.session_id
                 WHERE chat_messages.role IN ('user', 'assistant')
                 GROUP BY chat_sessions.project_id
             )
             , latest_activity AS (
                 SELECT project_id, MAX(updated_at) AS last_activity_at FROM (
                     SELECT id AS project_id, updated_at FROM local_projects
                     UNION ALL SELECT project_id, updated_at FROM chat_sessions
                     UNION ALL SELECT project_id, updated_at FROM local_experiments
                     UNION ALL SELECT project_id, updated_at FROM runs
                     UNION ALL
                     SELECT chat_sessions.project_id, chat_messages.created_at
                     FROM chat_messages JOIN chat_sessions ON chat_sessions.id = chat_messages.session_id
                 ) GROUP BY project_id
             )
             SELECT local_projects.id,
                    COALESCE(agent_counts.total_agents, 0),
                    COALESCE(running_experiment_counts.running_experiments, 0),
                    COALESCE(experiment_counts.total_experiments, 0),
                    latest_messages.last_message_at,
                    latest_activity.last_activity_at
             FROM local_projects
             LEFT JOIN agent_counts ON agent_counts.project_id = local_projects.id
             LEFT JOIN experiment_counts ON experiment_counts.project_id = local_projects.id
             LEFT JOIN running_experiment_counts
               ON running_experiment_counts.project_id = local_projects.id
             LEFT JOIN latest_messages ON latest_messages.project_id = local_projects.id
             JOIN latest_activity ON latest_activity.project_id = local_projects.id",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok(ProjectActivitySummary {
                project_id: row.get(0)?,
                total_agents: row.get::<_, i64>(1)? as usize,
                running_experiments: row.get::<_, i64>(2)? as usize,
                total_experiments: row.get::<_, i64>(3)? as usize,
                last_message_at: row.get(4)?,
                last_activity_at: row.get(5)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn delete_chat_session(&self, id: &str) -> Result<()> {
        let tx = self.begin_immediate()?;
        if let Some(study) = self.research_for_session(id)? {
            if study.status == "active" {
                return Err(anyhow!(
                    "这个对话关联的研究还没结束；请先结束本轮研究，再删除对话。"
                ));
            }
        }
        let has_children: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_sessions WHERE side_parent_session_id = ?1)",
            [id],
            |row| row.get(0),
        )?;
        if has_children {
            return Err(anyhow!("delete side chats before deleting their parent"));
        }
        tx.execute(
            "DELETE FROM chat_queued_messages WHERE session_id = ?1",
            params![id],
        )?;
        tx.execute(
            "DELETE FROM chat_steering_requests WHERE session_id = ?1",
            params![id],
        )?;
        tx.execute("DELETE FROM chat_turns WHERE session_id = ?1", params![id])?;
        tx.execute(
            "DELETE FROM chat_messages WHERE session_id = ?1",
            params![id],
        )?;
        tx.execute("DELETE FROM chat_spawns WHERE session_id = ?1", params![id])?;
        tx.execute("DELETE FROM chat_sessions WHERE id = ?1", params![id])?;
        tx.commit()?;
        Ok(())
    }

    /// `None` clears it, which a fork of the session's very first turn needs:
    /// that turn ran with no harness session to resume from.
    pub fn set_chat_session_native_id(&self, id: &str, native_id: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET native_session_id = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, native_id, now_ms()],
        )?;
        Ok(())
    }

    /// Deliberately leaves `updated_at` alone: paging between forks is not
    /// activity, and would otherwise reorder the Recents list.
    pub fn set_chat_session_active_leaf(&self, id: &str, leaf_id: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET active_leaf_id = ?2 WHERE id = ?1",
            params![id, leaf_id],
        )?;
        Ok(())
    }

    pub fn set_chat_session_model(&self, id: &str, model: &str) -> Result<()> {
        self.set_chat_session_model_value(id, Some(model))
    }

    pub fn set_chat_session_model_value(&self, id: &str, model: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET model = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, model, now_ms()],
        )?;
        Ok(())
    }

    pub fn set_chat_session_service_tier(&self, id: &str, tier: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET service_tier = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, tier, now_ms()],
        )?;
        Ok(())
    }

    /// Persist the latest context-window usage (serialized `ContextUsage`).
    /// Does not bump `updated_at` — usage is a passive by-product of a turn that
    /// already bumped it, and re-ordering the session on every token report would
    /// be noise.
    #[cfg(test)]
    pub fn set_chat_session_context_usage(&self, id: &str, json: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET context_usage_json = ?2 WHERE id = ?1",
            params![id, json],
        )?;
        Ok(())
    }

    /// A deferred usage write must still belong to the visible final message.
    /// Match its timestamps as a retry/stop fence, not just its reusable id.
    pub fn set_chat_session_context_usage_for_message(
        &self,
        session_id: &str,
        turn_id: &str,
        message_id: &str,
        created_at: i64,
        completed_at: i64,
        json: &str,
    ) -> Result<bool> {
        Ok(self.conn.execute(
            "UPDATE chat_sessions SET context_usage_json = ?5
             WHERE id = ?1 AND active_leaf_id = ?2
             AND EXISTS(SELECT 1 FROM chat_messages WHERE id = ?2
                 AND session_id = ?1 AND created_at = ?3 AND completed_at = ?4)
             AND EXISTS(SELECT 1 FROM chat_turns WHERE id = ?6
                 AND session_id = ?1 AND assistant_message_id = ?2
                 AND state IN ('preparing','retrying','running','completed','failed')
                 AND recovered_by_turn_id IS NULL)",
            params![
                session_id,
                message_id,
                created_at,
                completed_at,
                json,
                turn_id
            ],
        )? > 0)
    }

    /// The session bound to an agent's own chat, if one was already adopted.
    pub fn chat_session_for_native_id(&self, native_id: &str) -> Result<Option<StoredChatSession>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {CHAT_SESSION_COLS} FROM chat_sessions WHERE native_session_id = ?1
             ORDER BY created_at LIMIT 1"
        ))?;
        let mut rows = stmt.query_map(params![native_id], row_to_chat_session)?;
        Ok(rows.next().transpose()?)
    }

    /// Native ids orx already has a session for, so the `/resume` picker can
    /// offer each of the agent's own chats exactly once.
    pub fn native_session_ids(&self) -> Result<std::collections::HashSet<String>> {
        let mut stmt = self.conn.prepare(
            "SELECT native_session_id FROM chat_sessions WHERE native_session_id IS NOT NULL",
        )?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
        Ok(rows.flatten().collect())
    }

    pub fn set_chat_session_autonomy(&self, id: &str, autonomy: Autonomy) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET autonomy = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, autonomy.id(), now_ms()],
        )?;
        Ok(())
    }

    pub fn set_chat_session_goal(&self, id: &str, goal: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET goal = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, goal, now_ms()],
        )?;
        Ok(())
    }

    /// Cleared after a compaction: the pre-compaction total would otherwise be
    /// inherited by the next turn and keep the meter pinned high.
    pub fn clear_chat_session_context_usage(&self, id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET context_usage_json = NULL WHERE id = ?1",
            params![id],
        )?;
        Ok(())
    }

    pub fn set_chat_session_bootstrap_context(
        &self,
        id: &str,
        context: Option<&str>,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET bootstrap_context = ?2 WHERE id = ?1",
            params![id, context],
        )?;
        Ok(())
    }

    pub fn set_chat_session_permission_mode(&self, id: &str, mode: &str) -> Result<()> {
        self.set_chat_session_permission_mode_value(id, Some(mode))
    }

    pub fn set_chat_session_permission_mode_value(
        &self,
        id: &str,
        mode: Option<&str>,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET permission_mode = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, mode, now_ms()],
        )?;
        Ok(())
    }

    pub fn set_chat_session_plan_state(
        &self,
        id: &str,
        plan_mode: bool,
        reset_pending: bool,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions
             SET plan_mode = ?2, plan_reset_pending = ?3, updated_at = ?4
             WHERE id = ?1",
            params![id, plan_mode, reset_pending, now_ms()],
        )?;
        Ok(())
    }

    #[cfg(test)]
    pub fn clear_chat_session_plan_reset(&self, id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET plan_reset_pending = 0 WHERE id = ?1",
            params![id],
        )?;
        Ok(())
    }

    pub fn set_chat_session_reasoning_level(&self, id: &str, level: &str) -> Result<()> {
        self.set_chat_session_reasoning_level_value(id, Some(level))
    }

    pub fn set_chat_session_reasoning_level_value(
        &self,
        id: &str,
        level: Option<&str>,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET reasoning_level = ?2, updated_at = ?3 WHERE id = ?1",
            params![id, level, now_ms()],
        )?;
        Ok(())
    }

    /// Archive/unarchive. Doesn't bump `updated_at`, so the session keeps its
    /// place in the recency ordering when it comes back.
    pub fn set_chat_session_archived(&self, id: &str, archived: bool) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET archived = ?2 WHERE id = ?1",
            params![id, archived],
        )?;
        Ok(())
    }

    /// Unconditional title write. `source` records who wrote it — see
    /// [`StoredChatSession::title_source`] for the vocabulary — which is what
    /// later lets auto-titling tell a placeholder from a title worth keeping.
    pub fn set_chat_session_title(&self, id: &str, title: &str, source: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET title = ?2, title_source = ?3, updated_at = ?4 WHERE id = ?1",
            params![id, title, source, now_ms()],
        )?;
        Ok(())
    }

    /// Adopt a generated title only while the title is still unset or the
    /// first-line placeholder. Atomic check-and-set: a user Rename (`'user'`)
    /// and a legacy row (NULL source with a non-blank title) are never
    /// overwritten, and a session that already has a `'generated'` title is
    /// never re-titled. Returns true if a row was written.
    pub fn set_chat_session_title_if_placeholder(&self, id: &str, title: &str) -> Result<bool> {
        let n = self.conn.execute(
            "UPDATE chat_sessions SET title = ?2, title_source = 'generated', updated_at = ?3 \
             WHERE id = ?1 AND (title IS NULL OR trim(title) = '' OR title_source = 'fallback')",
            params![id, title, now_ms()],
        )?;
        Ok(n > 0)
    }

    pub fn touch_chat_session(&self, id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_sessions SET updated_at = ?2 WHERE id = ?1",
            params![id, now_ms()],
        )?;
        Ok(())
    }

    /// Insert or replace a message's parts — assistant messages are rewritten
    /// as their parts stream in.
    pub fn upsert_chat_message(&self, m: &StoredChatMessage) -> Result<()> {
        upsert_chat_message_with(&self.conn, m)
    }

    /// Persist a message on the session's active branch and report its parent.
    /// `m.parent_id` is derived from the session's leaf, not read. Immediate: a
    /// torn read-leaf/append would make a permission card and its own reply
    /// siblings, hiding one of them.
    pub fn upsert_chat_message_on_branch(&self, m: &StoredChatMessage) -> Result<Option<String>> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let parent = upsert_chat_message_on_branch_with(&tx, m)?;
        tx.commit()?;
        Ok(parent)
    }

    /// Write a queued checkpoint only while its durable turn is active. The
    /// state check and branch update share an immediate transaction: a worker
    /// left running after cancellation cannot overwrite terminal content.
    /// Outer None means skipped; inner None means a written branch root.
    pub fn checkpoint_chat_message(
        &self,
        turn_id: &str,
        m: &StoredChatMessage,
    ) -> Result<Option<Option<String>>> {
        self.write_turn_message(turn_id, m, false)
    }

    /// Persist the final snapshot without overwriting an interruption, an
    /// already-completed message, or a newer retry incarnation. Confirms
    /// read-back durability and runs a passive WAL checkpoint.
    pub fn finish_chat_message(
        &self,
        turn_id: &str,
        m: &StoredChatMessage,
    ) -> Result<Option<Option<String>>> {
        if m.completed_at.is_none() {
            return Err(anyhow!("final chat message requires completed_at"));
        }
        let written = self.write_turn_message(turn_id, m, true)?;
        if written.is_some() {
            let confirmed: Option<i64> = self
                .conn
                .query_row(
                    "SELECT completed_at FROM chat_messages WHERE id = ?1 AND session_id = ?2",
                    params![m.id, m.session_id],
                    |row| row.get(0),
                )
                .optional()?
                .flatten();
            if confirmed.is_none() {
                return Err(anyhow!(
                    "final chat message {} was not confirmed on disk",
                    m.id
                ));
            }
            let _ = self.conn.pragma_update(None, "wal_checkpoint", "PASSIVE");
        }
        Ok(written)
    }

    fn write_turn_message(
        &self,
        turn_id: &str,
        m: &StoredChatMessage,
        final_write: bool,
    ) -> Result<Option<Option<String>>> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let active: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_turns WHERE id = ?1
             AND session_id = ?2 AND assistant_message_id = ?3
             AND recovered_by_turn_id IS NULL
             AND (state IN ('preparing','retrying','running')
                  OR (?5 AND state IN ('completed','failed'))))
             AND NOT EXISTS(SELECT 1 FROM chat_messages WHERE id = ?3
               AND (session_id != ?2 OR completed_at IS NOT NULL OR created_at != ?4))",
            params![turn_id, m.session_id, m.id, m.created_at, final_write],
            |row| row.get(0),
        )?;
        let parent = if active {
            Some(upsert_chat_message_on_branch_with(&tx, m)?)
        } else {
            None
        };
        tx.commit()?;
        Ok(parent)
    }

    pub fn upsert_chat_recovery_message_if_actionable(
        &self,
        turn_id: &str,
        message: &StoredChatMessage,
    ) -> Result<bool> {
        let transaction = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        let actionable = transaction.query_row(
            "SELECT EXISTS(
               SELECT 1 FROM chat_turns
               WHERE id = ?1 AND state = 'failed' AND recovery_action IS NOT NULL
                 AND recovered_by_turn_id IS NULL
             )",
            params![turn_id],
            |row| row.get::<_, bool>(0),
        )?;
        if actionable {
            let exists = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM chat_messages WHERE id = ?1)",
                params![message.id],
                |row| row.get::<_, bool>(0),
            )?;
            upsert_chat_message_with(&transaction, message)?;
            if !exists {
                transaction.execute(
                    "UPDATE chat_sessions SET active_leaf_id = ?2 WHERE id = ?1",
                    params![message.session_id, message.id],
                )?;
            }
        }
        transaction.commit()?;
        Ok(actionable)
    }

    pub fn list_chat_messages(&self, session_id: &str) -> Result<Vec<StoredChatMessage>> {
        let mut stmt = self.conn.prepare(
            // rowid tiebreak: a user message and its reply can share a millisecond.
            "SELECT id, session_id, role, parts_json, created_at, parent_id,
                    base_native_session_id, result_native_session_id, completed_at
             FROM chat_messages
             WHERE session_id = ?1 ORDER BY created_at ASC, rowid ASC",
        )?;
        let rows = stmt.query_map(params![session_id], |row| {
            Ok(StoredChatMessage {
                id: row.get(0)?,
                session_id: row.get(1)?,
                role: row.get(2)?,
                parts_json: row.get(3)?,
                created_at: row.get(4)?,
                completed_at: row.get(8)?,
                parent_id: row.get(5)?,
                base_native_session_id: row.get(6)?,
                result_native_session_id: row.get(7)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn has_chat_messages(&self, session_id: &str) -> Result<bool> {
        Ok(self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_messages WHERE session_id = ?1)",
            params![session_id],
            |row| row.get(0),
        )?)
    }

    /// A single chat message by id (used to reconcile a message's persisted
    /// state against an in-memory copy mid-turn). `None` if it doesn't exist.
    pub fn get_chat_message(&self, id: &str) -> Result<Option<StoredChatMessage>> {
        Ok(self
            .conn
            .query_row(
                "SELECT id, session_id, role, parts_json, created_at, parent_id,
                        base_native_session_id, result_native_session_id, completed_at
                 FROM chat_messages WHERE id = ?1",
                params![id],
                |row| {
                    Ok(StoredChatMessage {
                        id: row.get(0)?,
                        session_id: row.get(1)?,
                        role: row.get(2)?,
                        parts_json: row.get(3)?,
                        created_at: row.get(4)?,
                        completed_at: row.get(8)?,
                        parent_id: row.get(5)?,
                        base_native_session_id: row.get(6)?,
                        result_native_session_id: row.get(7)?,
                    })
                },
            )
            .optional()?)
    }
}

/// One chat thread with a harness. `native_session_id` is the harness's own
/// session/rollout id (set after the first turn for CLIs that mint it lazily).
#[derive(Debug, Clone)]
pub struct StoredChatSession {
    pub id: String,
    pub project_id: String,
    pub harness: String,
    pub native_session_id: Option<String>,
    pub title: Option<String>,
    /// Who wrote `title`: `"fallback"` (first-line placeholder), `"generated"`
    /// (harness auto-title), `"user"` (explicitly chosen — a rename, or an
    /// agent's `orx agent spawn --title`, neither of which auto-titling may
    /// overwrite). NULL on legacy rows, which the conditional setter treats as
    /// "unknown, don't overwrite".
    pub title_source: Option<String>,
    pub model: Option<String>,
    /// Codex processing tier (`"default"` or `"priority"`); None uses CLI configuration.
    pub service_tier: Option<String>,
    /// Permission-mode wire id (`"auto"` / `"plan"` / …); None = harness default.
    pub permission_mode: Option<String>,
    /// Independent Plan state for Codex/OpenCode. Claude keeps Plan in
    /// `permission_mode`, matching its native permission-mode model.
    pub plan_mode: bool,
    /// Codex must send one `collaborationMode: default` after leaving Plan;
    /// persisted so a restart cannot strand the native thread in Plan.
    pub plan_reset_pending: bool,
    /// Reasoning-level wire id (`"low"` / `"medium"` / `"high"`); None = default.
    pub reasoning_level: Option<String>,
    /// Hidden from the default Recents list, but fully intact and resumable.
    pub archived: bool,
    /// Serialized `ContextUsage` for the latest turn; None until first reported.
    pub context_usage_json: Option<String>,
    /// Hidden context prepended only when a seeded transcript starts its first
    /// real native harness session. Never serialized to the UI.
    pub bootstrap_context: Option<String>,
    /// What the user asked the agent to keep working toward (`/goal`), carried
    /// into every turn until they clear it.
    pub goal: Option<String>,
    /// Research autonomy level id (`crate::local::autonomy`); `None` is the default.
    pub autonomy: Option<String>,
    /// Tip of the branch the UI is currently showing. Forked turns make the
    /// transcript a tree; this picks which path through it is live.
    pub active_leaf_id: Option<String>,
    /// Session that spawned this one with `orx agent spawn`. `None` for
    /// sessions the user started from the dashboard.
    pub parent_session_id: Option<String>,
    /// Chat this side chat branched from. Side chats share that chat's
    /// worktree, stay out of history, and are deleted with it.
    pub side_parent_session_id: Option<String>,
    /// Parent branch tip captured when this side chat was created.
    pub side_parent_leaf_id: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Normalized transcript entry; `parts_json` is the wire-format parts array
/// the UI renders (orx is the system of record for transcripts, not the
/// harness's own storage).
#[derive(Debug, Clone)]
pub struct StoredChatMessage {
    pub id: String,
    pub session_id: String,
    pub role: String,
    pub parts_json: String,
    pub created_at: i64,
    pub completed_at: Option<i64>,
    /// Message this one follows on its branch. NULL only for a branch root.
    pub parent_id: Option<String>,
    /// Harness session id current *before* this turn ran. Re-sampling a turn
    /// resumes from it, so a fork branches the harness's own history instead of
    /// appending onto the sibling's.
    pub base_native_session_id: Option<String>,
    /// Harness session id this turn ended at, recorded on the assistant reply.
    /// Selecting a branch restores it, so the next message continues the branch
    /// on screen rather than whichever fork ran most recently.
    pub result_native_session_id: Option<String>,
}

pub(super) fn upsert_chat_message_on_branch_with(
    tx: &Connection,
    m: &StoredChatMessage,
) -> Result<Option<String>> {
    // Outer None = no such row yet; inner None = a row that is a branch root.
    let known: Option<Option<String>> = tx
        .query_row(
            "SELECT parent_id FROM chat_messages WHERE id = ?1",
            params![m.id],
            |row| row.get(0),
        )
        .optional()?;
    let parent = match &known {
        Some(parent) => parent.clone(),
        None => tx
            .query_row(
                "SELECT active_leaf_id FROM chat_sessions WHERE id = ?1",
                params![m.session_id],
                |row| row.get(0),
            )
            .optional()?
            .flatten(),
    };
    upsert_chat_message_with(
        tx,
        &StoredChatMessage {
            parent_id: parent.clone(),
            ..m.clone()
        },
    )?;
    if known.is_none() {
        tx.execute(
            "UPDATE chat_sessions SET active_leaf_id = ?2 WHERE id = ?1",
            params![m.session_id, m.id],
        )?;
    }
    Ok(parent)
}

pub(super) fn upsert_chat_message_with(conn: &Connection, m: &StoredChatMessage) -> Result<()> {
    let first_seen = m.role == "assistant"
        && !conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_messages WHERE id=?1)",
            [&m.id],
            |row| row.get::<_, bool>(0),
        )?;
    conn.execute(
        // A streaming message is written many times; only its parts and a
        // late-arriving harness session id may change, never its place in
        // the tree.
        "INSERT INTO chat_messages
                 (id, session_id, role, parts_json, created_at, parent_id,
                  base_native_session_id, result_native_session_id, completed_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET
                 parts_json = excluded.parts_json,
                 completed_at = COALESCE(excluded.completed_at, completed_at),
                 result_native_session_id = COALESCE(
                     excluded.result_native_session_id, result_native_session_id)",
        params![
            m.id,
            m.session_id,
            m.role,
            m.parts_json,
            m.created_at,
            m.parent_id,
            m.base_native_session_id,
            m.result_native_session_id,
            m.completed_at
        ],
    )?;
    if let Err(error) = research_metrics::record_chat_activity(conn, m, first_seen) {
        eprintln!("orx: could not record chat activity: {error}");
    }
    Ok(())
}

pub(super) const CHAT_SESSION_COLS: &str = "id, project_id, harness, native_session_id, title, model, service_tier, \
     permission_mode, plan_mode, plan_reset_pending, reasoning_level, archived, context_usage_json, \
     created_at, updated_at, title_source, bootstrap_context, active_leaf_id, parent_session_id, \
     goal, autonomy, side_parent_session_id, side_parent_leaf_id";

pub(super) fn row_to_chat_session(
    row: &rusqlite::Row<'_>,
) -> std::result::Result<StoredChatSession, rusqlite::Error> {
    Ok(StoredChatSession {
        id: row.get(0)?,
        project_id: row.get(1)?,
        harness: row.get(2)?,
        native_session_id: row.get(3)?,
        title: row.get(4)?,
        model: row.get(5)?,
        service_tier: row.get(6)?,
        permission_mode: row.get(7)?,
        plan_mode: row.get(8)?,
        plan_reset_pending: row.get(9)?,
        reasoning_level: row.get(10)?,
        archived: row.get(11)?,
        context_usage_json: row.get(12)?,
        created_at: row.get(13)?,
        updated_at: row.get(14)?,
        title_source: row.get(15)?,
        bootstrap_context: row.get(16)?,
        active_leaf_id: row.get(17)?,
        parent_session_id: row.get(18)?,
        goal: row.get(19)?,
        autonomy: row.get(20)?,
        side_parent_session_id: row.get(21)?,
        side_parent_leaf_id: row.get(22)?,
    })
}
