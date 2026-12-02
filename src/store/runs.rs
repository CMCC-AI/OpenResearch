use rusqlite::{params, OptionalExtension};
use serde::Serialize;

use crate::error::{anyhow, Result};

use super::migrations::expire_turn_leases;
use super::{acquire_data_dir_move_lock, now_ms, open_lifecycle_lock_at, DataDirMoveLock, Store};

/// A locally tracked run. `backend_json` stores the backend descriptor used by
/// the detached supervisor.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredRun {
    pub id: String,
    pub experiment_id: String,
    pub project_id: String,
    pub status: String,
    pub backend_json: String,
    pub command: String,
    /// Unix millis.
    pub created_at: i64,
    pub updated_at: i64,
    pub ended_at: Option<i64>,
    pub exit_code: Option<i64>,
    pub commit_sha: Option<String>,
    pub result_markdown: Option<String>,
    /// Cancel intent polled by the detached supervisor.
    pub cancel_requested: bool,
    /// Who asked for the cancel; written only by `Store::request_cancel`, never by `upsert_run`.
    pub cancel_reason: Option<String>,
    /// The `orx up` chat session that launched this run, when it was started by
    /// an agent harness child (which exports `ORX_CHAT_SESSION_ID`). `None` for
    /// CLI-launched runs. This records attribution; wake-ups are
    /// separately and explicitly registered in `chat_run_wakeups`.
    pub chat_session_id: Option<String>,
}

/// Run lifecycle: active states can finish once; terminal outcomes never change.
/// Both status updates and submission upserts enforce these transitions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunStatus {
    /// Submitted to the backend; not yet observed running.
    Starting,
    /// The backend has confirmed the job is under way.
    Running,
    /// Terminal: the job ran to completion with a successful exit.
    Done,
    /// Terminal: the job errored, or was never observed as launched.
    Failed,
    /// Terminal: cancellation was requested and honored.
    Cancelled,
}

impl RunStatus {
    #[cfg(test)]
    pub(super) const ALL: [RunStatus; 5] = [
        Self::Starting,
        Self::Running,
        Self::Done,
        Self::Failed,
        Self::Cancelled,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
        }
    }

    /// Parses the stored/wire vocabulary. `None` for anything else — callers
    /// that only need "is this finished" should prefer [`is_terminal_status`],
    /// which treats an unrecognized string the same as a non-terminal one.
    pub fn parse(status: &str) -> Option<Self> {
        Some(match status {
            "starting" => Self::Starting,
            "running" => Self::Running,
            "done" => Self::Done,
            "failed" => Self::Failed,
            "cancelled" => Self::Cancelled,
            _ => return None,
        })
    }

    /// A run in a terminal state is finished and will never change again.
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Done | Self::Failed | Self::Cancelled)
    }

    pub(super) fn can_transition_to(self, to: RunStatus) -> bool {
        use RunStatus::*;
        match self {
            Starting => true,
            Running => matches!(to, Running | Done | Failed | Cancelled),
            Done | Failed | Cancelled => false,
        }
    }
}

impl std::fmt::Display for RunStatus {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Whether a stored run status string denotes a finished run. An unrecognized
/// string is treated as non-terminal (the conservative choice: it keeps a run
/// visible as active rather than silently dropping it from "in flight" views).
pub fn is_terminal_status(status: &str) -> bool {
    RunStatus::parse(status).is_some_and(RunStatus::is_terminal)
}

#[derive(Debug, Clone)]
pub struct RunWakeup {
    pub run: StoredRun,
    pub chat_session_id: String,
    pub state: String,
    pub monitoring_alerted: bool,
    pub monitoring_delivery_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunWakeupRegistration {
    Scheduled,
    AlreadyPending,
    AlreadyDelivered,
}

/// A helper session an agent created with `orx agent spawn`, and the task it
/// was spawned to do. The CLI only writes the row; the resident `orx up`
/// watcher is what starts the child's first turn and reports back.
#[derive(Debug, Clone)]
pub struct ChatSpawn {
    pub session_id: String,
    pub parent_session_id: String,
    pub prompt: String,
    /// Whether the parent gets a wake-up once the helper finishes.
    pub wake_parent: bool,
    /// Failed attempts to start the helper's first turn.
    pub attempts: i64,
    /// Set by `finish_turn` when the helper's turn ends. Absent on a row whose
    /// turn is still running — or whose `orx up` died mid-turn, which is how a
    /// crash is told from a completion.
    pub finished_at: Option<i64>,
}

/// Lifecycle of a [`ChatSpawn`]: `Pending → Starting → Running → Waking →
/// Done`. The two `-ing` states are claims — one watcher owns the transition
/// and holds a token, so a crash mid-step is reclaimable rather than lost.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatSpawnState {
    /// Row written; the child's first turn has not been delivered yet.
    Pending,
    /// Claimed for delivery of the brief to the helper.
    Starting,
    /// The helper is working on its task.
    Running,
    /// Claimed for delivery of the wake-up to the parent.
    Waking,
    /// Terminal: the parent has been told, or never asked to be.
    Done,
}

impl ChatSpawnState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Waking => "waking",
            Self::Done => "done",
        }
    }
}

pub(super) const RUN_WAKEUP_CLAIM_TTL_MS: i64 = 60 * 1000;
pub(crate) const CHAT_TURN_LEASE_TTL_MS: i64 = 60 * 1000;
pub(super) const CHAT_SPAWN_CLAIM_TTL_MS: i64 = 60 * 1000;

impl Store {
    pub fn upsert_run(&self, run: &StoredRun) -> Result<()> {
        let status = RunStatus::parse(&run.status)
            .ok_or_else(|| anyhow!("Unknown run status: {}", run.status))?;
        let tx = self
            .conn
            .is_autocommit()
            .then(|| self.begin())
            .transpose()?;
        self.conn.execute(
            "INSERT INTO runs (id, experiment_id, project_id, status, backend_json, command,
                               created_at, updated_at, ended_at, exit_code,
                               commit_sha, result_markdown, cancel_requested,
                               chat_session_id)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(id) DO UPDATE SET
               backend_json = excluded.backend_json,
               commit_sha = excluded.commit_sha",
            // chat_session_id is deliberately absent from the DO UPDATE SET:
            // run ownership is immutable, so a later status upsert never
            // rewrites (or clears) the session that launched the run.
            params![
                run.id,
                run.experiment_id,
                run.project_id,
                run.status,
                run.backend_json,
                run.command,
                run.created_at,
                run.updated_at,
                run.ended_at,
                run.exit_code,
                run.commit_sha,
                run.result_markdown,
                run.cancel_requested,
                run.chat_session_id,
            ],
        )?;
        // Late submission handles must survive even when their status update is stale.
        if self.update_status(&run.id, status, run.ended_at, run.exit_code)? {
            self.conn.execute(
                "UPDATE runs SET result_markdown = ?2, updated_at = ?3 WHERE id = ?1",
                params![run.id, run.result_markdown, run.updated_at],
            )?;
        }
        if let Some(tx) = tx {
            tx.commit()?;
        }
        Ok(())
    }

    /// Atomically apply a legal transition; false leaves the outcome untouched.
    pub fn update_status(
        &self,
        run_id: &str,
        status: RunStatus,
        ended_at: Option<i64>,
        exit_code: Option<i64>,
    ) -> Result<bool> {
        let tx = self
            .conn
            .is_autocommit()
            .then(|| self.begin())
            .transpose()?;
        let applied = self.conn.execute(
            "UPDATE runs SET status = ?2, updated_at = ?3, ended_at = COALESCE(?4, ended_at),
                             exit_code = COALESCE(?5, exit_code)
             WHERE id = ?1 AND ((status = 'starting' AND ?6) OR (status = 'running' AND ?7))",
            params![
                run_id,
                status.as_str(),
                now_ms(),
                ended_at,
                exit_code,
                RunStatus::Starting.can_transition_to(status),
                RunStatus::Running.can_transition_to(status),
            ],
        )?;
        if applied == 1 && status.is_terminal() {
            self.stage_run_terminal(run_id, status)?;
        }
        if let Some(tx) = tx {
            tx.commit()?;
        }
        Ok(applied == 1)
    }

    pub fn get_run(&self, run_id: &str) -> Result<Option<StoredRun>> {
        let run = self
            .conn
            .query_row(
                &format!("{SELECT_RUN} WHERE id = ?1"),
                params![run_id],
                row_to_run,
            )
            .optional()?;
        Ok(run)
    }

    /// Newest first (creation time).
    pub fn list_runs(&self, limit: usize) -> Result<Vec<StoredRun>> {
        let mut stmt = self
            .conn
            .prepare(&format!("{SELECT_RUN} ORDER BY created_at DESC LIMIT ?1"))?;
        let rows = stmt.query_map(params![limit as i64], row_to_run)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    /// Count runs in an active state (`starting`/`running`) — SQL-side and
    /// unbounded, so a long-running job older than the newest N rows still
    /// counts. Used by the data-dir move's in-flight guard.
    pub fn count_active_runs(&self) -> Result<usize> {
        let n: i64 = self.conn.query_row(
            "SELECT COUNT(*) FROM runs WHERE status IN ('starting', 'running')",
            [],
            |r| r.get(0),
        )?;
        Ok(n as usize)
    }

    pub fn list_active_runs(&self) -> Result<Vec<StoredRun>> {
        let mut stmt = self.conn.prepare(&format!(
            "{SELECT_RUN} WHERE status IN ('starting', 'running') ORDER BY created_at DESC"
        ))?;
        let rows = stmt.query_map([], row_to_run)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn list_runs_by_project(&self, project_id: &str) -> Result<Vec<StoredRun>> {
        let mut stmt = self.conn.prepare(&format!(
            "{SELECT_RUN} WHERE project_id = ?1 ORDER BY created_at DESC"
        ))?;
        let rows = stmt.query_map(params![project_id], row_to_run)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    // Consumed by later local-mode stages (supervise + `orx up` API).
    #[allow(dead_code)]
    pub fn list_runs_by_experiment(&self, experiment_id: &str) -> Result<Vec<StoredRun>> {
        let mut stmt = self.conn.prepare(&format!(
            "{SELECT_RUN} WHERE experiment_id = ?1 ORDER BY created_at DESC"
        ))?;
        let rows = stmt.query_map(params![experiment_id], row_to_run)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn latest_run_for_experiment(&self, experiment_id: &str) -> Result<Option<StoredRun>> {
        let run = self
            .conn
            .query_row(
                &format!("{SELECT_RUN} WHERE experiment_id = ?1 ORDER BY created_at DESC LIMIT 1"),
                params![experiment_id],
                row_to_run,
            )
            .optional()?;
        Ok(run)
    }

    pub fn register_run_wakeup(
        &self,
        run_id: &str,
        chat_session_id: &str,
    ) -> Result<RunWakeupRegistration> {
        let inserted = self.conn.execute(
            "INSERT OR IGNORE INTO chat_run_wakeups (run_id, chat_session_id, requested_at)
             VALUES (?1, ?2, ?3)",
            params![run_id, chat_session_id, now_ms()],
        )?;
        if inserted == 1 {
            return Ok(RunWakeupRegistration::Scheduled);
        }
        let state: String = self.conn.query_row(
            "SELECT state FROM chat_run_wakeups WHERE run_id = ?1 AND chat_session_id = ?2",
            params![run_id, chat_session_id],
            |row| row.get(0),
        )?;
        Ok(if state == "delivered" {
            RunWakeupRegistration::AlreadyDelivered
        } else {
            RunWakeupRegistration::AlreadyPending
        })
    }

    pub fn remove_run_wakeup(&self, run_id: &str, chat_session_id: &str) -> Result<()> {
        self.conn.execute(
            "DELETE FROM chat_run_wakeups WHERE run_id = ?1 AND chat_session_id = ?2",
            params![run_id, chat_session_id],
        )?;
        Ok(())
    }

    pub fn prune_run_wakeups(&self) -> Result<()> {
        self.clear_stale_data_dir_move_lease()?;
        let now = now_ms();
        self.conn.execute(
            "UPDATE chat_run_wakeups
             SET state = 'pending', claim_token = NULL, claimed_at = NULL
             WHERE state = 'claimed' AND claimed_at < ?1
               AND NOT EXISTS (SELECT 1 FROM data_dir_move_lease WHERE id = 1)
               AND NOT EXISTS (
                   SELECT 1 FROM chat_turn_leases l
                   WHERE l.chat_session_id = chat_run_wakeups.chat_session_id
                     AND l.heartbeat_at >= ?2
               )",
            params![now - RUN_WAKEUP_CLAIM_TTL_MS, now - CHAT_TURN_LEASE_TTL_MS],
        )?;
        self.conn.execute(
            "DELETE FROM chat_run_wakeups
             WHERE NOT EXISTS (SELECT 1 FROM data_dir_move_lease WHERE id = 1)
               AND (
                 NOT EXISTS (SELECT 1 FROM runs WHERE runs.id = chat_run_wakeups.run_id)
                OR NOT EXISTS (
                    SELECT 1 FROM chat_sessions
                    WHERE chat_sessions.id = chat_run_wakeups.chat_session_id
                )
                OR EXISTS (
                    SELECT 1 FROM runs
                    WHERE runs.id = chat_run_wakeups.run_id
                      AND runs.status = 'cancelled'
                )
               )",
            [],
        )?;
        Ok(())
    }

    pub fn list_ready_run_wakeups(&self) -> Result<Vec<RunWakeup>> {
        self.list_run_wakeups(
            "w.state IN ('pending', 'claimed') AND r.status IN ('done', 'failed')
             ORDER BY COALESCE(r.ended_at, r.updated_at), w.requested_at, r.id",
        )
    }

    /// Pending wake-ups whose run is still live, for monitoring alerts.
    pub fn list_active_run_wakeups(&self) -> Result<Vec<RunWakeup>> {
        self.list_run_wakeups(
            "w.state = 'pending' AND r.status IN ('starting', 'running')
             ORDER BY w.requested_at, r.id",
        )
    }

    fn list_run_wakeups(&self, filter: &'static str) -> Result<Vec<RunWakeup>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT r.id, r.experiment_id, r.project_id, r.status, r.backend_json, r.command,
                    r.created_at, r.updated_at, r.ended_at, r.exit_code,
                    r.commit_sha, r.result_markdown, r.cancel_requested, r.chat_session_id,
                    r.cancel_reason, w.chat_session_id, w.state, w.monitoring_alerted, w.monitoring_delivery_id
             FROM chat_run_wakeups w
             JOIN runs r ON r.id = w.run_id
             WHERE {filter}"
        ))?;
        let rows = stmt.query_map([], |row| {
            Ok(RunWakeup {
                run: row_to_run(row)?,
                chat_session_id: row.get(15)?,
                state: row.get(16)?,
                monitoring_alerted: row.get(17)?,
                monitoring_delivery_id: row.get(18)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    /// Flips a pending wake-up's monitoring alert flag; `true` when this call changed it,
    /// which makes setting it an atomic claim across `orx up` processes.
    pub fn set_run_wakeup_monitoring_alerted(
        &self,
        run_id: &str,
        chat_session_id: &str,
        alerted: bool,
    ) -> Result<bool> {
        let changed = self.conn.execute(
            "UPDATE chat_run_wakeups SET monitoring_alerted = ?3
             WHERE run_id = ?1 AND chat_session_id = ?2
               AND state = 'pending' AND monitoring_alerted != ?3",
            params![run_id, chat_session_id, alerted],
        )?;
        Ok(changed == 1)
    }

    /// Keep the batch identity durable until a chat turn accepts its notification.
    pub fn claim_run_monitoring_delivery(
        &self,
        run_id: &str,
        session: &str,
        delivery: &str,
    ) -> Result<bool> {
        Ok(self.conn.execute(
            "UPDATE chat_run_wakeups SET monitoring_alerted=1, monitoring_delivery_id=?3
             WHERE run_id=?1 AND chat_session_id=?2 AND state='pending'
               AND monitoring_alerted=0 AND monitoring_delivery_id IS NULL",
            params![run_id, session, delivery],
        )? == 1)
    }

    pub fn complete_run_monitoring_delivery(&self, session: &str, delivery: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_run_wakeups SET monitoring_alerted=1, monitoring_delivery_id=NULL
             WHERE chat_session_id=?1 AND monitoring_delivery_id=?2",
            params![session, delivery],
        )?;
        Ok(())
    }

    pub fn clear_run_monitoring_delivery(&self, run: &str, session: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_run_wakeups SET monitoring_alerted=0, monitoring_delivery_id=NULL
             WHERE run_id=?1 AND chat_session_id=?2",
            params![run, session],
        )?;
        Ok(())
    }

    pub fn claim_run_wakeup(&self, run_id: &str, chat_session_id: &str) -> Result<Option<String>> {
        let token = uuid::Uuid::new_v4().to_string();
        let claimed = self.conn.execute(
            "UPDATE chat_run_wakeups
             SET state = 'claimed', claim_token = ?3, claimed_at = ?4
             WHERE run_id = ?1 AND chat_session_id = ?2 AND state = 'pending'",
            params![run_id, chat_session_id, token, now_ms()],
        )?;
        Ok((claimed == 1).then_some(token))
    }

    pub fn renew_run_wakeup_claim(
        &self,
        run_id: &str,
        chat_session_id: &str,
        token: &str,
    ) -> Result<bool> {
        let renewed = self.conn.execute(
            "UPDATE chat_run_wakeups SET claimed_at = ?4
             WHERE run_id = ?1 AND chat_session_id = ?2
               AND state = 'claimed' AND claim_token = ?3",
            params![run_id, chat_session_id, token, now_ms()],
        )?;
        Ok(renewed == 1)
    }

    pub fn release_run_wakeup(
        &self,
        run_id: &str,
        chat_session_id: &str,
        token: &str,
    ) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_run_wakeups
             SET state = 'pending', claim_token = NULL, claimed_at = NULL
             WHERE run_id = ?1 AND chat_session_id = ?2
               AND state = 'claimed' AND claim_token = ?3",
            params![run_id, chat_session_id, token],
        )?;
        Ok(())
    }

    pub fn mark_run_wakeup_delivered(
        &self,
        run_id: &str,
        chat_session_id: &str,
        token: &str,
    ) -> Result<bool> {
        let delivered = self.conn.execute(
            "UPDATE chat_run_wakeups
             SET state = 'delivered', claim_token = NULL, claimed_at = NULL, delivered_at = ?4
             WHERE run_id = ?1 AND chat_session_id = ?2
               AND state = 'claimed' AND claim_token = ?3",
            params![run_id, chat_session_id, token, now_ms()],
        )?;
        Ok(delivered == 1)
    }

    pub fn create_chat_spawn(&self, spawn: &ChatSpawn) -> Result<()> {
        self.conn.execute(
            "INSERT INTO chat_spawns
                 (session_id, parent_session_id, prompt, wake_parent, state, requested_at)
             VALUES (?1, ?2, ?3, ?4, 'pending', ?5)",
            params![
                spawn.session_id,
                spawn.parent_session_id,
                spawn.prompt,
                spawn.wake_parent,
                now_ms(),
            ],
        )?;
        Ok(())
    }

    /// Return abandoned claims to their prior state and drop rows whose child
    /// session is gone. A live turn lease on the delivery target protects slow
    /// starts (child) and parent wake-ups (parent) from age-only reclamation.
    /// A missing *parent* is not pruned here: the child keeps working, and the
    /// wake step retires the row on its own.
    pub fn prune_chat_spawns(&self) -> Result<()> {
        self.clear_stale_data_dir_move_lease()?;
        let now = now_ms();
        let stale = now - CHAT_SPAWN_CLAIM_TTL_MS;
        self.conn.execute(
            "UPDATE chat_spawns
             SET state = CASE WHEN state = 'starting' OR claim_from_state = 'pending' THEN 'pending' ELSE 'running' END,
                 attempts = attempts + CASE state WHEN 'starting' THEN 1 ELSE 0 END,
                 claim_token = NULL, claimed_at = NULL, claim_from_state = NULL
             WHERE state IN ('starting', 'waking') AND claimed_at < ?1
               AND NOT EXISTS (SELECT 1 FROM data_dir_move_lease WHERE id = 1)
               AND NOT EXISTS (
                   SELECT 1 FROM chat_turn_leases l
                   WHERE l.chat_session_id = CASE chat_spawns.state
                       WHEN 'starting' THEN chat_spawns.session_id
                       ELSE chat_spawns.parent_session_id END
                     AND l.heartbeat_at >= ?2
               )",
            params![stale, now - CHAT_TURN_LEASE_TTL_MS],
        )?;
        self.conn.execute(
            "DELETE FROM chat_spawns
             WHERE NOT EXISTS (SELECT 1 FROM data_dir_move_lease WHERE id = 1)
               AND NOT EXISTS (
                   SELECT 1 FROM chat_sessions WHERE chat_sessions.id = chat_spawns.session_id
               )",
            [],
        )?;
        Ok(())
    }

    /// Spawns sitting in one state, oldest request first.
    pub fn list_chat_spawns(&self, state: ChatSpawnState) -> Result<Vec<ChatSpawn>> {
        let mut stmt = self.conn.prepare(
            "SELECT session_id, parent_session_id, prompt, wake_parent, attempts, finished_at
             FROM chat_spawns WHERE state = ?1 ORDER BY requested_at, session_id",
        )?;
        let rows = stmt.query_map(params![state.as_str()], row_to_chat_spawn)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn get_chat_spawn(&self, session_id: &str) -> Result<Option<ChatSpawn>> {
        let mut stmt = self.conn.prepare(
            "SELECT session_id, parent_session_id, prompt, wake_parent, attempts, finished_at
             FROM chat_spawns WHERE session_id = ?1",
        )?;
        let mut rows = stmt.query_map(params![session_id], row_to_chat_spawn)?;
        Ok(rows.next().transpose()?)
    }

    /// Take ownership of a spawn's next step, moving it into the claimed state
    /// and returning the token that proves the claim. `None` means another
    /// watcher got there first.
    pub fn claim_chat_spawn(
        &self,
        session_id: &str,
        from: ChatSpawnState,
        to: ChatSpawnState,
    ) -> Result<Option<String>> {
        let token = uuid::Uuid::new_v4().to_string();
        let claimed = self.conn.execute(
            "UPDATE chat_spawns
             SET state = ?3, claim_token = ?4, claimed_at = ?5, claim_from_state = ?2
             WHERE session_id = ?1 AND state = ?2",
            params![session_id, from.as_str(), to.as_str(), token, now_ms()],
        )?;
        Ok((claimed == 1).then_some(token))
    }

    /// Finish (or hand back) a claimed step. `false` means the claim expired
    /// and someone else reclaimed the row, so the caller's work is NOT recorded
    /// and must not be treated as done. Returning a failed start to pending
    /// charges one attempt in the same token-guarded update.
    pub fn settle_chat_spawn(
        &self,
        session_id: &str,
        token: &str,
        to: ChatSpawnState,
    ) -> Result<bool> {
        let settled = self.conn.execute(
            "UPDATE chat_spawns
             SET state = ?3, claim_token = NULL, claimed_at = NULL, claim_from_state = NULL,
                 attempts = attempts + CASE WHEN state = 'starting' AND ?3 = 'pending' THEN 1 ELSE 0 END
             WHERE session_id = ?1 AND claim_token = ?2",
            params![session_id, token, to.as_str()],
        )?;
        Ok(settled == 1)
    }

    /// Whether any `orx up` currently holds a turn lease on this session.
    ///
    /// The durable counterpart to `ChatHost::is_busy`, which reads a map this
    /// process owns: a helper started by a different `orx up` — or by one that
    /// has since restarted — is busy without this process knowing it.
    pub fn chat_turn_leased(&self, chat_session_id: &str) -> Result<bool> {
        let leased = self.conn.query_row(
            "SELECT 1 FROM chat_turn_leases WHERE chat_session_id = ?1 AND heartbeat_at >= ?2",
            params![chat_session_id, now_ms() - CHAT_TURN_LEASE_TTL_MS],
            |_| Ok(()),
        );
        Ok(leased.optional()?.is_some())
    }

    /// Record that a spawned helper's turn ended. An unstamped row whose lease
    /// has lapsed is how the watcher recognizes an `orx up` that died mid-turn,
    /// so the parent hears "interrupted" rather than a false completion.
    pub fn mark_chat_spawn_finished(&self, chat_session_id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE chat_spawns SET finished_at = ?2
             WHERE session_id = ?1 AND finished_at IS NULL",
            params![chat_session_id, now_ms()],
        )?;
        Ok(())
    }

    /// Helpers this parent has in flight, for the fan-out cap.
    pub fn count_live_chat_spawns(&self, parent_session_id: &str) -> Result<i64> {
        Ok(self.conn.query_row(
            "SELECT count(*) FROM chat_spawns
             WHERE parent_session_id = ?1 AND state != 'done'",
            params![parent_session_id],
            |row| row.get(0),
        )?)
    }

    pub fn claim_chat_turn(
        &self,
        chat_session_id: &str,
        token: &str,
        held: &[String],
    ) -> Result<bool> {
        self.clear_stale_data_dir_move_lease()?;
        expire_turn_leases(&self.conn, held)?;
        self.conn.execute(
            "DELETE FROM chat_turn_leases
             WHERE NOT EXISTS (
                 SELECT 1 FROM chat_sessions
                 WHERE chat_sessions.id = chat_turn_leases.chat_session_id
             )",
            [],
        )?;
        let claimed = self.conn.execute(
            "INSERT OR IGNORE INTO chat_turn_leases
                 (chat_session_id, claim_token, heartbeat_at)
             SELECT ?1, ?2, ?3
             WHERE NOT EXISTS (SELECT 1 FROM data_dir_move_lease WHERE id = 1)",
            params![chat_session_id, token, now_ms()],
        )?;
        Ok(claimed == 1)
    }

    pub fn renew_chat_turn(&self, chat_session_id: &str, token: &str) -> Result<bool> {
        let renewed = self.conn.execute(
            "UPDATE chat_turn_leases SET heartbeat_at = ?3
             WHERE chat_session_id = ?1 AND claim_token = ?2",
            params![chat_session_id, token, now_ms()],
        )?;
        Ok(renewed == 1)
    }

    pub fn release_chat_turn(&self, chat_session_id: &str, token: &str) -> Result<()> {
        self.conn.execute(
            "DELETE FROM chat_turn_leases
             WHERE chat_session_id = ?1 AND claim_token = ?2",
            params![chat_session_id, token],
        )?;
        Ok(())
    }

    pub fn claim_data_dir_move(&self, token: &str, held: &[String]) -> Result<bool> {
        expire_turn_leases(&self.conn, held)?;
        self.clear_stale_data_dir_move_lease()?;
        let claimed = self.conn.execute(
            "INSERT OR IGNORE INTO data_dir_move_lease (id, claim_token, heartbeat_at)
             SELECT 1, ?1, ?2
             WHERE NOT EXISTS (SELECT 1 FROM chat_turn_leases)",
            params![token, now_ms()],
        )?;
        Ok(claimed == 1)
    }

    pub(crate) fn acquire_data_dir_move_lock(&self) -> Result<DataDirMoveLock> {
        acquire_data_dir_move_lock(self.data_dir_move_lock_path.clone())
    }

    fn clear_stale_data_dir_move_lease(&self) -> Result<()> {
        let token = self
            .conn
            .query_row(
                "SELECT claim_token FROM data_dir_move_lease WHERE id = 1",
                [],
                |row| row.get::<_, String>(0),
            )
            .optional()?;
        let Some(token) = token else {
            return Ok(());
        };
        let mut lock = open_lifecycle_lock_at(&self.data_dir_move_lock_path)?;
        match lock.try_write() {
            Ok(_guard) => {
                self.conn.execute(
                    "DELETE FROM data_dir_move_lease WHERE id = 1 AND claim_token = ?1",
                    params![token],
                )?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {}
            Err(error) => return Err(error.into()),
        }
        Ok(())
    }

    pub fn release_data_dir_move(&self, token: &str) -> Result<()> {
        self.conn.execute(
            "DELETE FROM data_dir_move_lease WHERE id = 1 AND claim_token = ?1",
            params![token],
        )?;
        Ok(())
    }

    /// First requester wins; true when this call set the cancel intent.
    pub fn request_cancel(&self, run_id: &str, reason: &str) -> Result<bool> {
        let changed = self.conn.execute(
            "UPDATE runs SET cancel_requested = 1, cancel_reason = ?2, updated_at = ?3
             WHERE id = ?1 AND cancel_requested = 0 AND status IN ('starting', 'running')",
            params![run_id, reason, now_ms()],
        )?;
        Ok(changed == 1)
    }

    /// Keeps the reason: a live supervisor may already have acted on the request.
    pub fn withdraw_cancel(&self, run_id: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE runs SET cancel_requested = 0, updated_at = ?2 WHERE id = ?1",
            params![run_id, now_ms()],
        )?;
        Ok(())
    }

    pub fn set_result_markdown(&self, run_id: &str, markdown: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE runs SET result_markdown = ?2, updated_at = ?3 WHERE id = ?1",
            params![run_id, markdown, now_ms()],
        )?;
        Ok(())
    }

    /// Update only the run's backend descriptor — for a supervisor learning
    /// more about its job mid-flight (e.g. the openresearch box's SSH
    /// endpoint) without clobbering status/markdown/cancel state.
    pub fn set_backend_json(&self, run_id: &str, backend_json: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE runs SET backend_json = ?2, updated_at = ?3 WHERE id = ?1",
            params![run_id, backend_json, now_ms()],
        )?;
        Ok(())
    }
}

pub(super) fn row_to_chat_spawn(
    row: &rusqlite::Row<'_>,
) -> std::result::Result<ChatSpawn, rusqlite::Error> {
    Ok(ChatSpawn {
        session_id: row.get(0)?,
        parent_session_id: row.get(1)?,
        prompt: row.get(2)?,
        wake_parent: row.get(3)?,
        attempts: row.get(4)?,
        finished_at: row.get(5)?,
    })
}

pub(super) const SELECT_RUN: &str =
    "SELECT id, experiment_id, project_id, status, backend_json, command,
                                 created_at, updated_at, ended_at, exit_code,
                                 commit_sha, result_markdown, cancel_requested,
                                 chat_session_id, cancel_reason FROM runs";

pub(super) fn row_to_run(
    row: &rusqlite::Row<'_>,
) -> std::result::Result<StoredRun, rusqlite::Error> {
    Ok(StoredRun {
        id: row.get(0)?,
        experiment_id: row.get(1)?,
        project_id: row.get(2)?,
        status: row.get(3)?,
        backend_json: row.get(4)?,
        command: row.get(5)?,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
        ended_at: row.get(8)?,
        exit_code: row.get(9)?,
        commit_sha: row.get(10)?,
        result_markdown: row.get(11)?,
        cancel_requested: row.get(12)?,
        chat_session_id: row.get(13)?,
        cancel_reason: row.get(14)?,
    })
}
