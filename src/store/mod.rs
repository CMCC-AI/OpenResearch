//! Local run store — orx's own truth for externally-executed runs.
//!
//! Mirrors the opencode model: state lives in a SQLite db beside the work
//! (`orx.db` under the data dir), and `orx serve` exposes it over loopback
//! HTTP/SSE. Run logs are plain append-only files under `run-logs/<runId>.log`
//! so tailing (serve) and appending (supervise) never contend on the db.
//!
//! Data dir: `$ORX_DATA_DIR`, else `$XDG_DATA_HOME/mobilesci`, else
//! `~/.local/share/mobilesci`.

pub(crate) mod discover_history;
pub(crate) mod extractions;
pub(crate) mod input_sets;
pub(crate) mod local_jobs;
pub(crate) mod material_reads;
pub(crate) mod mcp;
pub(crate) mod metric_evidence;
pub(crate) mod paper_library;
pub(crate) mod radar;
pub(crate) mod research;
mod research_metrics;
mod schema;
pub(crate) mod skills;
pub(crate) mod steering;
pub(crate) mod storage_usage;
mod telemetry;
pub(crate) mod workflow;
pub(crate) use telemetry::{InvocationIdentity, TokenUsage};

use std::path::{Path, PathBuf};
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use crate::error::{anyhow, Context, Result};

pub fn data_dir() -> PathBuf {
    // Resolution order (most to least authoritative):
    //   1. $MOBILESCI_DATA_DIR (shell_env/process) or process-only $ORX_DATA_DIR
    //      — explicit imperative override (launch.json, tests, Docker, Codex pin).
    //   2. persisted user choice (config_dir()/settings.json `dataDir`) — set
    //      from the UI's Storage settings. Read fresh every call (no cache) so a
    //      just-completed data-dir move is picked up by the next Store::open().
    //   3. $XDG_DATA_HOME/mobilesci — ambient system default *base*; an
    //      explicit UI choice rightly beats it, so it sits below (2).
    //   4. ~/.local/share/mobilesci — hardcoded default.
    if let Some((dir, _)) = env_data_dir() {
        return dir;
    }
    if let Some(dir) = crate::config::settings_data_dir() {
        return dir;
    }
    xdg_default_data_dir()
}

pub(crate) fn open_lifecycle_lock() -> Result<fd_lock::RwLock<std::fs::File>> {
    open_lifecycle_lock_in(&crate::config::config_dir())
}

pub(crate) fn open_lifecycle_lock_in(config_dir: &Path) -> Result<fd_lock::RwLock<std::fs::File>> {
    // The config dir stays put while the user can move the live data directory.
    let path = lifecycle_lock_path_in(config_dir);
    let legacy = config_dir.join("orx.lifecycle.lock");
    if !path.exists() {
        drop(open_lifecycle_lock_at(&legacy)?);
        // Keep the legacy lock if this filesystem cannot share its inode.
        if path
            .parent()
            .is_some_and(|parent| std::fs::create_dir_all(parent).is_err())
        {
            return open_lifecycle_lock_at(&legacy);
        }
        match std::fs::hard_link(&legacy, &path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(_) => return open_lifecycle_lock_at(&legacy),
        }
    }
    if !same_file::is_same_file(&legacy, &path)? {
        return Err(anyhow!(
            "Lifecycle lock paths differ; refusing to run without a shared lock"
        ));
    }
    open_lifecycle_lock_at(&path)
}

pub(crate) fn lifecycle_lock_path_in(config_dir: &Path) -> PathBuf {
    config_dir.join("locks/orx.lifecycle.lock")
}

pub(crate) fn open_lifecycle_lock_at(
    path: &std::path::Path,
) -> Result<fd_lock::RwLock<std::fs::File>> {
    if let Some(parent) = path.parent() {
        crate::paths::create_dir_all(parent)?;
    }
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(path)
        .with_context(|| format!("Could not open {}", path.display()))?;
    Ok(fd_lock::RwLock::new(file))
}

fn data_dir_move_lock_path() -> PathBuf {
    crate::config::config_dir().join("orx.data-dir-move.lock")
}

pub(crate) struct DataDirMoveLock {
    release: Option<std::sync::mpsc::Sender<()>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Drop for DataDirMoveLock {
    fn drop(&mut self) {
        self.release.take();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn acquire_data_dir_move_lock(path: PathBuf) -> Result<DataDirMoveLock> {
    let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel(1);
    let (release_tx, release_rx) = std::sync::mpsc::channel();
    let thread = std::thread::spawn(move || {
        let result = (|| -> Result<()> {
            let mut lock = open_lifecycle_lock_at(&path)?;
            let _guard = lock.try_write()?;
            ready_tx
                .send(Ok(()))
                .map_err(|_| anyhow!("data-directory move lock receiver closed"))?;
            let _ = release_rx.recv();
            Ok(())
        })();
        if let Err(error) = result {
            let _ = ready_tx.send(Err(error.to_string()));
        }
    });
    match ready_rx.recv() {
        Ok(Ok(())) => Ok(DataDirMoveLock {
            release: Some(release_tx),
            thread: Some(thread),
        }),
        Ok(Err(error)) => {
            let _ = thread.join();
            Err(anyhow!(error))
        }
        Err(_) => {
            let _ = thread.join();
            Err(anyhow!("data-directory move lock thread exited"))
        }
    }
}

/// Read an env var as a path, treating unset **and empty** the same (an empty
/// `export MOBILESCI_DATA_DIR=` is a shell footgun that must not resolve to `""`).
fn env_path(key: &str) -> Option<PathBuf> {
    crate::local::shell_env::var(key)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// Process-only env var lookup (does NOT consult login-shell hydration so
/// OpenResearch exports in `~/.zshrc` cannot bleed into Finder-launched MobileSci).
fn process_env_path(key: &str) -> Option<PathBuf> {
    std::env::var_os(key)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// Resolve an explicit data-dir environment override and the variable that set it.
/// `MOBILESCI_DATA_DIR` (shell + process) takes precedence over process-only `ORX_DATA_DIR`.
pub(crate) fn env_data_dir() -> Option<(PathBuf, &'static str)> {
    if let Some(dir) = env_path(crate::product::DATA_DIR_ENV) {
        return Some((dir, crate::product::DATA_DIR_ENV));
    }
    if let Some(dir) = process_env_path("ORX_DATA_DIR") {
        return Some((dir, "ORX_DATA_DIR"));
    }
    None
}

/// `$XDG_DATA_HOME/mobilesci` else `~/.local/share/mobilesci` — the tail
/// of the resolution chain, shared by `data_dir()` and `default_data_dir()`.
fn xdg_default_data_dir() -> PathBuf {
    let base = env_path("XDG_DATA_HOME").unwrap_or_else(|| {
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".local")
            .join("share")
    });
    base.join(crate::product::DIR_SLUG)
}

/// The data dir ignoring any persisted user choice — where resolution would
/// land if `settings.json` had no `dataDir`. Used by the Storage UI to show the
/// "(default)" path and offer resetting to it. `$ORX_DATA_DIR` still wins, since
/// it's a forced override.
pub fn default_data_dir() -> PathBuf {
    if let Some((dir, _)) = env_data_dir() {
        return dir;
    }
    xdg_default_data_dir()
}

/// Where `data_dir()`'s answer came from — surfaced by the Storage settings API
/// so the UI can explain a forced env override (read-only) vs. a user choice.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum DataDirSource {
    /// `$ORX_DATA_DIR` is set — forces the path, UI field is read-only.
    Env,
    /// Persisted user choice in `settings.json`.
    Config,
    /// Derived from `$XDG_DATA_HOME` (no user choice).
    Xdg,
    /// Hardcoded `~/.local/share/mobilesci`.
    Default,
}

/// Classify the current `data_dir()` resolution for the Storage settings UI.
pub fn data_dir_source() -> DataDirSource {
    if env_data_dir().is_some() {
        return DataDirSource::Env;
    }
    if crate::config::settings_data_dir().is_some() {
        return DataDirSource::Config;
    }
    if env_path("XDG_DATA_HOME").is_some() {
        return DataDirSource::Xdg;
    }
    DataDirSource::Default
}

/// Compact human-readable byte size (e.g. `1.2 KB`, `3.4 MB`). Shared by the
/// artifacts listing and the data-dir move so the two don't drift.
pub fn human_bytes(n: u64) -> String {
    const UNITS: [&str; 5] = ["B", "KB", "MB", "GB", "TB"];
    if n < 1024 {
        return format!("{n} B");
    }
    let mut size = n as f64;
    let mut unit = 0;
    while size >= 1024.0 && unit < UNITS.len() - 1 {
        size /= 1024.0;
        unit += 1;
    }
    format!("{:.1} {}", size, UNITS[unit])
}

pub fn log_path(run_id: &str) -> PathBuf {
    // Sanitize the id so malformed local data cannot escape the log directory.
    let safe: String = run_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    data_dir().join("run-logs").join(format!("{safe}.log"))
}

mod chat_sessions;
mod chat_turns;
mod migrations;
mod pool;
mod projects;
mod runs;
mod ui_state;

pub use chat_sessions::{StoredChatMessage, StoredChatSession};
pub use chat_turns::{ChatTurnAdmission, StoredChatTurn, StoredQueuedChatMessage};
pub(crate) use pool::{install_process_pool, StorePool};
pub use projects::{OverleafLink, ProjectActivitySummary, ProjectOwnerMigrationPlan, SshHostTest};
pub(crate) use runs::CHAT_TURN_LEASE_TTL_MS;
pub use runs::{
    is_terminal_status, ChatSpawn, ChatSpawnState, RunStatus, RunWakeup, RunWakeupRegistration,
    StoredRun,
};
pub use ui_state::{StoredAgentSelection, StoredUiState};

pub(in crate::store) use migrations::{migrate_chat_spawns, normalize_permission_modes};
#[cfg(test)]
pub(in crate::store) use runs::CHAT_SPAWN_CLAIM_TTL_MS;
/// Default wait for ordinary SQLite writer contention.
pub(crate) const BUSY_TIMEOUT: Duration = Duration::from_millis(5000);

/// The schema this build sets up, recorded in `store_metadata` once a store has it.
const SCHEMA: i64 = match i64::from_str_radix(env!("ORX_STORE_SCHEMA"), 10) {
    Ok(schema) => schema,
    Err(_) => panic!("ORX_STORE_SCHEMA is not an integer"),
};

pub struct Store {
    conn: std::mem::ManuallyDrop<Connection>,
    pool_slot: Option<pool::PoolSlot>,
    timeout_modified: std::cell::Cell<bool>,
    data_dir_move_lock_path: PathBuf,
}

impl Drop for Store {
    fn drop(&mut self) {
        // SAFETY: `Drop` runs at most once per `Store` value, and `pool_slot`
        // takes ownership of `conn` without running `ManuallyDrop` again.
        let conn = unsafe { std::mem::ManuallyDrop::take(&mut self.conn) };
        if let Some(slot) = self.pool_slot.take() {
            slot.release(conn, self.timeout_modified.get());
        } else {
            drop(conn);
        }
    }
}

impl Store {
    /// Read a boolean store-level flag from the `store_metadata` key-value
    /// table. Absent means false, so callers can probe without a prior write.
    pub fn metadata_flag(&self, key: &str) -> Result<bool> {
        match self.conn.query_row(
            "SELECT value FROM store_metadata WHERE key = ?1",
            params![key],
            |row| row.get::<_, i64>(0),
        ) {
            Ok(value) => Ok(value != 0),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(false),
            Err(err) => Err(err.into()),
        }
    }

    /// Set a store-level flag to true; used for one-time provisioning markers.
    pub fn set_metadata_flag(&self, key: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO store_metadata(key, value) VALUES(?1, 1)
             ON CONFLICT(key) DO UPDATE SET value = 1",
            params![key],
        )?;
        Ok(())
    }

    pub(crate) fn relocate_project_paths(&self, paths: &[(String, String)]) -> Result<()> {
        let tx = self.begin()?;
        for (old, new) in paths {
            tx.execute(
                "UPDATE local_projects SET repo_path = ?2 WHERE repo_path = ?1",
                params![old, new],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Open (creating dirs/schema as needed). WAL so the supervise writers and
    /// the serve readers never block each other. Routes through the process
    /// [`StorePool`] when installed by `orx up`.
    pub fn open() -> Result<Self> {
        Self::open_with_busy_timeout(BUSY_TIMEOUT)
    }

    /// Open like `open`, but cap SQLite's lock wait — `orx exp wait` shrinks
    /// this to its deadline so one blocked open can't overshoot it.
    pub fn open_with_busy_timeout(busy_timeout: Duration) -> Result<Self> {
        if let Some(pool) = pool::active_process_pool() {
            return pool.open_with_busy_timeout(busy_timeout);
        }
        Self::open_uncached(data_dir(), data_dir_move_lock_path(), busy_timeout)
    }

    pub(super) fn open_uncached(
        dir: PathBuf,
        data_dir_move_lock_path: PathBuf,
        busy_timeout: Duration,
    ) -> Result<Self> {
        Self::open_profiled(dir, data_dir_move_lock_path, busy_timeout, |_| {})
    }

    /// Open a store rooted at an explicit directory, bypassing `data_dir()`
    /// resolution. For tests: a throwaway temp dir here avoids mutating the
    /// process-global `$ORX_DATA_DIR`, which the localbox lifecycle test owns
    /// (tests in different modules share env under the parallel runner).
    pub fn open_at(dir: PathBuf) -> Result<Self> {
        let move_lock_path = dir.join(".orx-data-dir-move.lock");
        Self::open_at_with_move_lock(dir, move_lock_path, BUSY_TIMEOUT)
    }

    /// Opens the store for a command that only reads it. Where the store cannot be
    /// written, as in a sandboxed agent, it opens read-only and applies no schema;
    /// elsewhere it opens as `open` does, so a newer reader still finds its columns.
    pub fn open_for_reading() -> Result<Self> {
        Self::open_for_reading_within(BUSY_TIMEOUT)
    }

    /// Open like `open_for_reading`, but cap SQLite's lock wait — `orx exp wait`
    /// shrinks this to its deadline so one blocked open can't overshoot it.
    pub fn open_for_reading_within(busy_timeout: Duration) -> Result<Self> {
        let dir = data_dir();
        let db = dir.join("orx.db");
        let exists = db
            .try_exists()
            .with_context(|| format!("Could not read {}", db.display()))?;
        let writable =
            || Self::open_at_with_move_lock(data_dir(), data_dir_move_lock_path(), busy_timeout);
        if !exists {
            return writable();
        }
        // SQLite opens a file it may not write read-only.
        let conn = Connection::open_with_flags(&db, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
            .with_context(|| format!("Could not open {}", db.display()))?;
        if !conn.is_readonly(rusqlite::MAIN_DB)? {
            drop(conn);
            return writable();
        }
        conn.pragma_update(None, "busy_timeout", busy_timeout.as_millis() as u64)?;
        Ok(Self {
            conn: std::mem::ManuallyDrop::new(conn),
            pool_slot: None,
            timeout_modified: std::cell::Cell::new(false),
            data_dir_move_lock_path: data_dir_move_lock_path(),
        })
    }

    /// Read the store without acquiring its WAL write lock, creating it first if it doesn't exist.
    #[cfg_attr(windows, allow(dead_code))]
    pub(crate) fn open_read_only(dir: PathBuf) -> Result<Self> {
        let db = dir.join("orx.db");
        let exists = db
            .try_exists()
            .with_context(|| format!("Could not read {}", db.display()))?;
        if !exists {
            return Self::open_at_with_move_lock(dir, data_dir_move_lock_path(), BUSY_TIMEOUT);
        }
        let conn = Connection::open_with_flags(&db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .with_context(|| format!("Could not open {}", db.display()))?;
        conn.busy_timeout(BUSY_TIMEOUT)?;
        Ok(Self {
            conn: std::mem::ManuallyDrop::new(conn),
            pool_slot: None,
            timeout_modified: std::cell::Cell::new(false),
            data_dir_move_lock_path: data_dir_move_lock_path(),
        })
    }

    /// Shrink this connection's lock wait (e.g. to a wait loop's remaining
    /// deadline). The next call can pass the default back to restore it.
    pub(crate) fn set_busy_timeout(&self, timeout: Duration) -> Result<()> {
        self.conn
            .pragma_update(None, "busy_timeout", timeout.as_millis() as u64)?;
        self.timeout_modified.set(true);
        Ok(())
    }

    fn open_at_with_move_lock(
        dir: PathBuf,
        data_dir_move_lock_path: PathBuf,
        busy_timeout: Duration,
    ) -> Result<Self> {
        Self::open_profiled(dir, data_dir_move_lock_path, busy_timeout, |_| {})
    }

    fn open_profiled(
        dir: PathBuf,
        data_dir_move_lock_path: PathBuf,
        busy_timeout: Duration,
        mut phase: impl FnMut(&'static str),
    ) -> Result<Self> {
        crate::paths::create_dir_all(&dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
        }
        crate::paths::create_dir_all(&dir.join("run-logs"))?;
        let db_path = dir.join("orx.db");
        let conn = Connection::open(&db_path)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&db_path, std::fs::Permissions::from_mode(0o600));
        }
        conn.busy_timeout(busy_timeout)?;
        // WAL conversion can return SQLITE_BUSY without invoking SQLite's busy handler.
        let wal_start = std::time::Instant::now();
        let mut delay = Duration::from_millis(1);
        while let Err(error) = conn.pragma_update(None, "journal_mode", "WAL") {
            let remaining = busy_timeout.saturating_sub(wal_start.elapsed());
            if remaining.is_zero()
                || error.sqlite_error_code() != Some(rusqlite::ErrorCode::DatabaseBusy)
            {
                return Err(error).with_context(|| {
                    format!(
                        "Could not prepare the database at {}. Try again.",
                        dir.join("orx.db").display()
                    )
                });
            }
            std::thread::sleep(delay.min(remaining));
            conn.busy_timeout(busy_timeout.saturating_sub(wal_start.elapsed()))?;
            delay = (delay * 2).min(Duration::from_millis(50));
        }
        conn.busy_timeout(busy_timeout)?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "temp_store", "MEMORY")?;
        phase("connection");
        // Schemas only grow, so a store this build already set up needs no write lock to open.
        let has_metadata: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'store_metadata')",
            [],
            |row| row.get(0),
        )?;
        let set_up: bool = has_metadata
            && conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM store_metadata WHERE key = 'schema' AND value = ?1)",
                params![SCHEMA],
                |row| row.get(0),
            )?;
        if set_up {
            conn.busy_timeout(busy_timeout)?;
            return Ok(Self {
                conn: std::mem::ManuallyDrop::new(conn),
                pool_slot: None,
                timeout_modified: std::cell::Cell::new(false),
                data_dir_move_lock_path,
            });
        }
        let schema =
            rusqlite::Transaction::new_unchecked(&conn, rusqlite::TransactionBehavior::Immediate)?;
        schema.execute_batch(
            "CREATE TABLE IF NOT EXISTS store_metadata (
                key TEXT PRIMARY KEY,
                value INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS runs (
                id           TEXT PRIMARY KEY,
                experiment_id TEXT NOT NULL,
                project_id   TEXT NOT NULL,
                status       TEXT NOT NULL,
                backend_json TEXT NOT NULL,
                command      TEXT NOT NULL DEFAULT '',
                created_at   INTEGER NOT NULL,
                updated_at   INTEGER NOT NULL,
                ended_at     INTEGER,
                exit_code    INTEGER
            );
            CREATE TABLE IF NOT EXISTS native_invocation_identities (
                harness TEXT NOT NULL,
                call_id TEXT NOT NULL,
                identity_json TEXT NOT NULL,
                PRIMARY KEY (harness, call_id)
            );
            CREATE TABLE IF NOT EXISTS run_telemetry (
                run_id TEXT PRIMARY KEY,
                identity_json TEXT,
                report_json TEXT
            );
            CREATE TABLE IF NOT EXISTS telemetry_pending_events (
                event_id TEXT PRIMARY KEY,
                payload_json TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS native_usage_totals (
                harness TEXT NOT NULL,
                native_scope TEXT NOT NULL,
                totals_json TEXT NOT NULL,
                PRIMARY KEY (harness, native_scope)
            );
            CREATE TABLE IF NOT EXISTS native_usage_baselines (
                execution_id TEXT NOT NULL,
                prefix TEXT NOT NULL,
                totals_json TEXT,
                PRIMARY KEY (execution_id, prefix)
            );
            CREATE TABLE IF NOT EXISTS chat_usage_executions (
                execution_id TEXT PRIMARY KEY,
                turn_id TEXT NOT NULL,
                harness TEXT NOT NULL,
                report_id TEXT NOT NULL,
                suppressed INTEGER NOT NULL,
                outcome TEXT
            );
            CREATE TABLE IF NOT EXISTS chat_usage_samples (
                execution_id TEXT NOT NULL,
                sample_id TEXT NOT NULL,
                harness TEXT NOT NULL,
                model TEXT,
                provider TEXT,
                usage_json TEXT NOT NULL,
                complete INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (execution_id, sample_id)
            );
            CREATE TABLE IF NOT EXISTS local_projects (
                id              TEXT PRIMARY KEY,
                name            TEXT NOT NULL,
                slug            TEXT NOT NULL UNIQUE,
                github_owner    TEXT NOT NULL,
                github_repo     TEXT NOT NULL,
                github_sync_enabled INTEGER NOT NULL DEFAULT 1,
                baseline_branch TEXT NOT NULL DEFAULT 'main',
                repo_path       TEXT NOT NULL,
                run_command     TEXT,
                paper_id        TEXT,
                created_at      INTEGER NOT NULL,
                updated_at      INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS local_experiments (
                id                   TEXT PRIMARY KEY,
                project_id           TEXT NOT NULL,
                parent_experiment_id TEXT,
                slug                 TEXT NOT NULL,
                branch_name          TEXT NOT NULL,
                title                TEXT,
                description          TEXT,
                run_command          TEXT NOT NULL,
                agent_status         TEXT NOT NULL DEFAULT 'idle',
                created_at           INTEGER NOT NULL,
                updated_at           INTEGER NOT NULL,
                chat_session_id      TEXT,
                archived             INTEGER NOT NULL DEFAULT 0,
                UNIQUE(project_id, slug)
            );
            DROP TABLE IF EXISTS local_reports;
            CREATE TABLE IF NOT EXISTS chat_sessions (
                id                TEXT PRIMARY KEY,
                project_id        TEXT NOT NULL,
                harness           TEXT NOT NULL,
                native_session_id TEXT,
                title             TEXT,
                title_source      TEXT,
                model             TEXT,
                service_tier      TEXT,
                permission_mode   TEXT,
                plan_mode         INTEGER NOT NULL DEFAULT 0,
                plan_reset_pending INTEGER NOT NULL DEFAULT 0,
                reasoning_level   TEXT,
                archived          INTEGER NOT NULL DEFAULT 0,
                context_usage_json TEXT,
                bootstrap_context TEXT,
                parent_session_id TEXT,
                created_at        INTEGER NOT NULL,
                updated_at        INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS chat_messages (
                id         TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                role       TEXT NOT NULL,
                parts_json TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                parent_id                TEXT,
                base_native_session_id   TEXT,
                result_native_session_id TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_chat_messages_session
                ON chat_messages(session_id, created_at);
            CREATE TABLE IF NOT EXISTS chat_turns (
                id                   TEXT PRIMARY KEY,
                session_id           TEXT NOT NULL,
                user_message_id      TEXT,
                assistant_message_id TEXT NOT NULL,
                client_turn_id       TEXT NOT NULL,
                request_hash         TEXT NOT NULL,
                prepared_input       TEXT NOT NULL,
                settings_json        TEXT NOT NULL,
                state                TEXT NOT NULL,
                delivery_state       TEXT NOT NULL,
                attempt_count        INTEGER NOT NULL DEFAULT 0,
                next_retry_at        INTEGER,
                error_kind           TEXT,
                error_message        TEXT,
                recovery_action      TEXT,
                recovered_by_turn_id TEXT,
                created_at           INTEGER NOT NULL,
                updated_at           INTEGER NOT NULL,
                UNIQUE(session_id, client_turn_id)
            );
            CREATE INDEX IF NOT EXISTS idx_chat_turns_session
                ON chat_turns(session_id, created_at);
            CREATE TABLE IF NOT EXISTS chat_queued_messages (
                id             TEXT PRIMARY KEY,
                session_id     TEXT NOT NULL,
                client_turn_id TEXT NOT NULL,
                request_hash   TEXT NOT NULL,
                payload_json   TEXT NOT NULL,
                created_at     INTEGER NOT NULL,
                UNIQUE(session_id, client_turn_id)
            );
            CREATE INDEX IF NOT EXISTS idx_chat_queued_messages_session
                ON chat_queued_messages(session_id, created_at);
            CREATE TABLE IF NOT EXISTS chat_steering_requests (
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                client_turn_id TEXT NOT NULL,
                request_hash TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                state TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                UNIQUE(session_id, client_turn_id)
            );
            CREATE TABLE IF NOT EXISTS chat_run_wakeups (
                run_id          TEXT NOT NULL,
                chat_session_id TEXT NOT NULL,
                requested_at    INTEGER NOT NULL,
                state           TEXT NOT NULL DEFAULT 'pending',
                claim_token     TEXT,
                claimed_at      INTEGER,
                delivered_at    INTEGER,
                monitoring_alerted INTEGER NOT NULL DEFAULT 0,
                monitoring_delivery_id TEXT,
                PRIMARY KEY(run_id, chat_session_id)
            );
            CREATE INDEX IF NOT EXISTS idx_chat_run_wakeups_requested
                ON chat_run_wakeups(requested_at);
            CREATE TABLE IF NOT EXISTS chat_spawns (
                session_id        TEXT PRIMARY KEY,
                parent_session_id TEXT NOT NULL,
                prompt            TEXT NOT NULL,
                wake_parent       INTEGER NOT NULL DEFAULT 1,
                state             TEXT NOT NULL DEFAULT 'pending',
                requested_at      INTEGER NOT NULL,
                claim_token       TEXT,
                claimed_at        INTEGER,
                claim_from_state  TEXT,
                attempts          INTEGER NOT NULL DEFAULT 0,
                finished_at       INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_chat_spawns_state
                ON chat_spawns(state, requested_at);
            CREATE TABLE IF NOT EXISTS chat_turn_leases (
                chat_session_id TEXT PRIMARY KEY,
                claim_token     TEXT NOT NULL,
                heartbeat_at    INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS data_dir_move_lease (
                id           INTEGER PRIMARY KEY CHECK (id = 1),
                claim_token  TEXT NOT NULL,
                heartbeat_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS ssh_host_tests (
                host      TEXT PRIMARY KEY,
                reachable INTEGER NOT NULL,
                git_found INTEGER NOT NULL,
                tools_found INTEGER NOT NULL DEFAULT 0,
                missing_tools TEXT NOT NULL DEFAULT '',
                error     TEXT,
                tested_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS overleaf_links (
                project_id TEXT NOT NULL,
                tex_path   TEXT NOT NULL,
                overleaf_project_id TEXT NOT NULL,
                host       TEXT NOT NULL,
                head       TEXT NOT NULL DEFAULT '',
                baseline   TEXT NOT NULL DEFAULT '{}',
                root       TEXT NOT NULL DEFAULT '',
                PRIMARY KEY (project_id, tex_path)
            );
            CREATE TABLE IF NOT EXISTS ui_state (
                id                       INTEGER PRIMARY KEY CHECK (id = 1),
                onboarding_completed     INTEGER NOT NULL DEFAULT 0,
                tour_completed           INTEGER NOT NULL DEFAULT 0,
                preferred_harness        TEXT,
                preferred_model          TEXT,
                preferred_service_tier   TEXT,
                preferred_permission_mode TEXT,
                preferred_reasoning_level TEXT
            );
            CREATE TABLE IF NOT EXISTS local_jobs (
                id               TEXT PRIMARY KEY,
                project_id       TEXT NOT NULL,
                owner_user_id    TEXT,
                kind             TEXT NOT NULL,
                tool_name        TEXT NOT NULL,
                arguments_json   TEXT NOT NULL,
                status           TEXT NOT NULL,
                phase            TEXT,
                current_item     TEXT,
                progress_percent REAL,
                message          TEXT,
                pid              INTEGER,
                log_path         TEXT,
                result_json      TEXT,
                error_text       TEXT,
                created_at       INTEGER NOT NULL,
                started_at       INTEGER,
                updated_at       INTEGER NOT NULL,
                finished_at      INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_local_jobs_project
                ON local_jobs(project_id, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_local_jobs_status
                ON local_jobs(status, created_at DESC);",
        )?;
        schema.commit()?;
        // Keep this applied batch immutable; future columns require a new migration.
        phase("tables");
        schema::migrate_columns(&conn, "legacy-columns-v1", &[
            "ALTER TABLE native_invocation_identities ADD COLUMN session_id TEXT",
            "ALTER TABLE native_invocation_identities ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE chat_usage_samples ADD COLUMN complete INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE runs ADD COLUMN commit_sha TEXT",
            "ALTER TABLE runs ADD COLUMN result_markdown TEXT",
            "ALTER TABLE runs ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE runs ADD COLUMN chat_session_id TEXT",
            "ALTER TABLE chat_sessions ADD COLUMN permission_mode TEXT",
            "ALTER TABLE chat_sessions ADD COLUMN service_tier TEXT",
            "ALTER TABLE chat_sessions ADD COLUMN plan_mode INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE chat_sessions ADD COLUMN plan_reset_pending INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE chat_sessions ADD COLUMN reasoning_level TEXT",
            "ALTER TABLE chat_sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE chat_sessions ADD COLUMN context_usage_json TEXT",
            "ALTER TABLE chat_sessions ADD COLUMN bootstrap_context TEXT",
            "ALTER TABLE chat_sessions ADD COLUMN title_source TEXT",
            "ALTER TABLE local_projects ADD COLUMN paper_id TEXT",
            "ALTER TABLE local_projects ADD COLUMN github_sync_enabled INTEGER NOT NULL DEFAULT 1",
            "ALTER TABLE local_projects ADD COLUMN workspace_state_json TEXT",
            "ALTER TABLE local_experiments ADD COLUMN chat_session_id TEXT",
            "ALTER TABLE local_experiments ADD COLUMN archived INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE ssh_host_tests ADD COLUMN tools_found INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE ssh_host_tests ADD COLUMN missing_tools TEXT NOT NULL DEFAULT ''",
            "ALTER TABLE chat_run_wakeups ADD COLUMN state TEXT NOT NULL DEFAULT 'pending'",
            "ALTER TABLE chat_run_wakeups ADD COLUMN claim_token TEXT",
            "ALTER TABLE chat_run_wakeups ADD COLUMN claimed_at INTEGER",
            "ALTER TABLE chat_run_wakeups ADD COLUMN delivered_at INTEGER",
            "ALTER TABLE chat_run_wakeups ADD COLUMN monitoring_alerted INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE chat_messages ADD COLUMN parent_id TEXT",
            "ALTER TABLE chat_messages ADD COLUMN base_native_session_id TEXT",
            "ALTER TABLE chat_messages ADD COLUMN result_native_session_id TEXT",
            "ALTER TABLE chat_sessions ADD COLUMN active_leaf_id TEXT",
            "ALTER TABLE chat_sessions ADD COLUMN parent_session_id TEXT",
            "ALTER TABLE chat_sessions ADD COLUMN goal TEXT",
            "ALTER TABLE chat_sessions ADD COLUMN autonomy TEXT",
            "ALTER TABLE chat_sessions ADD COLUMN side_parent_session_id TEXT",
            "ALTER TABLE ui_state ADD COLUMN preferred_service_tier TEXT",
            "ALTER TABLE ui_state ADD COLUMN workspace_state_json TEXT",
            "ALTER TABLE ui_state ADD COLUMN preferred_autonomy TEXT",
            "ALTER TABLE chat_spawns ADD COLUMN wake_parent INTEGER NOT NULL DEFAULT 1",
            "ALTER TABLE chat_spawns ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0",
            "ALTER TABLE chat_spawns ADD COLUMN finished_at INTEGER",
            "ALTER TABLE chat_messages ADD COLUMN completed_at INTEGER",
            "ALTER TABLE runs ADD COLUMN cancel_reason TEXT",
        ])?;
        schema::migrate_columns(
            &conn,
            "persistent-side-chats-v1",
            &["ALTER TABLE chat_sessions ADD COLUMN side_parent_leaf_id TEXT"],
        )?;
        schema::migrate_columns(
            &conn,
            "spawn-claim-origin-v1",
            &["ALTER TABLE chat_spawns ADD COLUMN claim_from_state TEXT"],
        )?;
        schema::migrate_columns(
            &conn,
            "monitoring-delivery-v1",
            &["ALTER TABLE chat_run_wakeups ADD COLUMN monitoring_delivery_id TEXT"],
        )?;
        schema::migrate_columns(
            &conn,
            "opencode-review-model-v1",
            &["ALTER TABLE ui_state ADD COLUMN opencode_review_model TEXT"],
        )?;
        schema::migrate_columns(
            &conn,
            "project-owner-v0.2.30-hybrid",
            &["ALTER TABLE local_projects ADD COLUMN owner_user_id TEXT"],
        )?;
        schema::migrate_columns(
            &conn,
            "workflow-draft-model-v1",
            &["ALTER TABLE ui_state ADD COLUMN draft_model TEXT"],
        )?;
        schema::migrate_columns(
            &conn,
            "discover-model-v1",
            &["ALTER TABLE ui_state ADD COLUMN discover_model TEXT"],
        )?;
        schema::migrate_columns(
            &conn,
            "project-owner-context-v1",
            &[
                "ALTER TABLE local_projects ADD COLUMN owner_email TEXT",
                "ALTER TABLE local_projects ADD COLUMN owner_account_url TEXT",
            ],
        )?;
        phase("columns");
        conn.execute_batch("CREATE TRIGGER IF NOT EXISTS delete_chat_invocation_identities AFTER DELETE ON chat_sessions BEGIN DELETE FROM native_invocation_identities WHERE session_id = OLD.id; END;")?;
        // Legacy tool failures cannot identify the missing dependency, so require one fresh check.
        conn.execute(
            "DELETE FROM ssh_host_tests
             WHERE reachable = 1 AND tools_found = 0 AND missing_tools = ''",
            [],
        )?;
        phase("cleanup");
        // Chat messages became a tree (forked turns). Legacy rows are one linear
        // chain each; after this a NULL parent_id genuinely means "branch root".
        // All-or-nothing, because a half-applied backfill that still bumped the
        // marker would leave those transcripts unparented for good.
        let schema_version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if schema_version < 1 {
            let tx = rusqlite::Transaction::new_unchecked(
                &conn,
                rusqlite::TransactionBehavior::Immediate,
            )?;
            tx.execute(
                "UPDATE chat_messages AS m SET parent_id = (
                     SELECT p.id FROM chat_messages p
                     WHERE p.session_id = m.session_id
                       AND (p.created_at, p.rowid) < (m.created_at, m.rowid)
                     ORDER BY p.created_at DESC, p.rowid DESC LIMIT 1
                 ) WHERE m.parent_id IS NULL",
                [],
            )?;
            tx.execute(
                "UPDATE chat_sessions SET active_leaf_id = (
                     SELECT m.id FROM chat_messages m WHERE m.session_id = chat_sessions.id
                     ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
                 ) WHERE active_leaf_id IS NULL",
                [],
            )?;
            // Legacy turns never recorded where the harness stood, so hand the
            // session's live id to its newest message: without it, switching
            // back to a pre-upgrade branch would resume from nothing and strand
            // that conversation's harness history.
            tx.execute(
                "UPDATE chat_messages SET result_native_session_id = (
                     SELECT s.native_session_id FROM chat_sessions s WHERE s.id = session_id
                 ) WHERE id IN (
                     SELECT active_leaf_id FROM chat_sessions WHERE active_leaf_id IS NOT NULL
                 )",
                [],
            )?;
            tx.pragma_update(None, "user_version", 1)?;
            tx.commit()?;
        }
        // Older builds of this branch created a one-root-per-project unique
        // index; multiple baselines are allowed, so make sure it's gone.
        let _ = conn.execute(
            "DROP INDEX IF EXISTS uidx_local_experiments_project_baseline",
            [],
        );
        normalize_permission_modes(&conn)?;
        // NOTE: `reasoning_level` deliberately has NO migration for issue #123,
        // unlike the permission modes above. Rows written by older builds carry
        // an implicit effort (`high`), but every value the old builds wrote is
        // still a value the picker offers, so a blanket reset here would be
        // indistinguishable from — and would silently destroy — a level the user
        // just chose, on the very next open. That is the failure mode the NOTE
        // above warns about. Stale levels are reconciled where the information
        // to do it safely exists: `reconcileReasoning` in `ui/src/api.ts` drops
        // one the selected model doesn't offer, and each harness's mapper drops
        // it again before it can reach a CLI.
        phase("compatibility");
        research::migrate(&conn)?;
        material_reads::migrate(&conn)?;
        metric_evidence::migrate(&conn)?;
        input_sets::migrate(&conn)?;
        workflow::migrate(&conn)?;
        mcp::migrate(&conn)?;
        skills::migrate(&conn)?;
        discover_history::migrate(&conn)?;
        radar::migrate(&conn)?;
        extractions::migrate(&conn)?;
        paper_library::migrate(&conn)?;
        migrate_chat_spawns(&conn)?;
        schema::run_numbered_migrations(&conn, schema::NUMBERED_MIGRATIONS)?;
        phase("research-and-spawns");
        conn.execute(
            "INSERT INTO store_metadata (key, value) VALUES ('schema', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![SCHEMA],
        )?;
        Ok(Self {
            conn: std::mem::ManuallyDrop::new(conn),
            pool_slot: None,
            timeout_modified: std::cell::Cell::new(false),
            data_dir_move_lock_path,
        })
    }

    /// Short write transaction over this connection; rolls back when dropped
    /// without `commit()`. Keep network I/O out of the closure it guards.
    /// Immediate so read-then-write callers wait on `busy_timeout` instead of failing on upgrade.
    pub fn begin(&self) -> Result<rusqlite::Transaction<'_>> {
        self.begin_immediate()
    }

    /// `begin` that takes the write lock up front, so a check made inside it
    /// cannot be raced by another writer between the check and the insert.
    pub fn begin_immediate(&self) -> Result<rusqlite::Transaction<'_>> {
        Ok(rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?)
    }

    /// Coalesce the WAL back into the main `orx.db` file and truncate it, so a
    /// filesystem-level copy of `orx.db` alone captures all committed data.
    /// Best-effort — used before relocating the data dir. Errors are returned so
    /// the caller can decide, but a busy checkpoint is non-fatal (the WAL sidecar
    /// gets copied too when present).
    pub fn checkpoint(&self) -> Result<()> {
        self.conn
            .pragma_update(None, "wal_checkpoint", "TRUNCATE")?;
        Ok(())
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod steering_tests;
