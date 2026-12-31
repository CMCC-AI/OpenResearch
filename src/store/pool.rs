//! Process-local SQLite connection pool owned by `orx up`.
//!
//! Avoids reopening `orx.db`, re-running `journal_mode=WAL`, and querying
//! `sqlite_master` on every HTTP request and background poll while preserving
//! clean handoff during data-directory relocation (`drain_for_move`).

use std::cell::Cell;
use std::mem::ManuallyDrop;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

use rusqlite::Connection;

use crate::error::Result;

use super::{data_dir, data_dir_move_lock_path, Store, BUSY_TIMEOUT};

const DEFAULT_MAX_IDLE: usize = 8;

/// Process-wide pool installed by `orx up` while the server runs.
/// `Store::open()` routes here when installed; `Store::open_at(dir)` always
/// bypasses it so parallel tests remain isolated.
static PROCESS_POOL: OnceLock<RwLock<Option<Arc<StorePool>>>> = OnceLock::new();

fn process_pool_slot() -> &'static RwLock<Option<Arc<StorePool>>> {
    PROCESS_POOL.get_or_init(|| RwLock::new(None))
}

pub(super) fn active_process_pool() -> Option<Arc<StorePool>> {
    process_pool_slot()
        .read()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

/// Install `pool` as the process-wide pool used by `Store::open()` until the
/// returned guard drops.
pub(crate) fn install_process_pool(pool: Arc<StorePool>) -> ProcessPoolGuard {
    let mut slot = process_pool_slot()
        .write()
        .unwrap_or_else(|e| e.into_inner());
    let previous = slot.replace(pool.clone());
    ProcessPoolGuard { pool, previous }
}

pub(crate) struct ProcessPoolGuard {
    pool: Arc<StorePool>,
    previous: Option<Arc<StorePool>>,
}

impl Drop for ProcessPoolGuard {
    fn drop(&mut self) {
        let mut slot = process_pool_slot()
            .write()
            .unwrap_or_else(|e| e.into_inner());
        if slot
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, &self.pool))
        {
            *slot = self.previous.take();
        }
        drop(slot);
        let _drain = self.pool.drain_for_move();
    }
}

struct PoolInner {
    active_dir: Option<PathBuf>,
    generation: u64,
    schema_verified_generation: Option<u64>,
    idle: Vec<Connection>,
    max_idle: usize,
    draining: bool,
}

pub(crate) struct StorePool {
    inner: Mutex<PoolInner>,
    #[cfg(test)]
    fixed_dir: Option<PathBuf>,
    #[cfg(test)]
    opened_count: std::sync::atomic::AtomicUsize,
}

pub(super) struct PoolSlot {
    pool: Arc<StorePool>,
    generation: u64,
}

impl PoolSlot {
    pub(super) fn release(self, conn: Connection, timeout_modified: bool) {
        if !conn.is_autocommit() {
            // Never return a connection holding an open transaction.
            drop(conn);
            return;
        }
        if timeout_modified && conn.busy_timeout(BUSY_TIMEOUT).is_err() {
            drop(conn);
            return;
        }
        let mut inner = self.pool.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !inner.draining
            && inner.generation == self.generation
            && inner.idle.len() < inner.max_idle
        {
            inner.idle.push(conn);
        } else {
            drop(inner);
            drop(conn);
        }
    }
}

/// While held, the pool refuses to cache connections and all previously idle
/// connections have been dropped (with a best-effort WAL TRUNCATE checkpoint).
pub(crate) struct MoveDrainGuard {
    pool: Arc<StorePool>,
}

impl Drop for MoveDrainGuard {
    fn drop(&mut self) {
        let mut inner = self.pool.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.draining = false;
    }
}

impl StorePool {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(PoolInner {
                active_dir: None,
                generation: 0,
                schema_verified_generation: None,
                idle: Vec::new(),
                max_idle: DEFAULT_MAX_IDLE,
                draining: false,
            }),
            #[cfg(test)]
            fixed_dir: None,
            #[cfg(test)]
            opened_count: std::sync::atomic::AtomicUsize::new(0),
        })
    }

    #[cfg(test)]
    fn for_dir(dir: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(PoolInner {
                active_dir: None,
                generation: 0,
                schema_verified_generation: None,
                idle: Vec::new(),
                max_idle: DEFAULT_MAX_IDLE,
                draining: false,
            }),
            fixed_dir: Some(dir),
            opened_count: std::sync::atomic::AtomicUsize::new(0),
        })
    }

    fn resolve_paths(&self) -> (PathBuf, PathBuf) {
        #[cfg(test)]
        if let Some(dir) = &self.fixed_dir {
            return (dir.clone(), dir.join(".orx-data-dir-move.lock"));
        }
        (data_dir(), data_dir_move_lock_path())
    }

    pub(crate) fn open(self: &Arc<Self>) -> Result<Store> {
        self.open_with_busy_timeout(BUSY_TIMEOUT)
    }

    pub(crate) fn open_with_busy_timeout(
        self: &Arc<Self>,
        busy_timeout: Duration,
    ) -> Result<Store> {
        let (dir, move_lock_path) = self.resolve_paths();
        let (generation, needs_schema, recycled) = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.draining {
                drop(inner);
                return Store::open_uncached(dir, move_lock_path, busy_timeout);
            }
            if inner.active_dir.as_ref() != Some(&dir) {
                inner.generation += 1;
                inner.idle.clear();
                inner.active_dir = Some(dir.clone());
                inner.schema_verified_generation = None;
            }
            let generation = inner.generation;
            let verified = inner.schema_verified_generation == Some(generation);
            let recycled = if verified { inner.idle.pop() } else { None };
            (generation, !verified, recycled)
        };

        if let Some(conn) = recycled {
            let timeout_modified = busy_timeout != BUSY_TIMEOUT;
            if timeout_modified {
                conn.busy_timeout(busy_timeout)?;
            }
            return Ok(Store {
                conn: ManuallyDrop::new(conn),
                pool_slot: Some(PoolSlot {
                    pool: self.clone(),
                    generation,
                }),
                timeout_modified: Cell::new(timeout_modified),
                data_dir_move_lock_path: move_lock_path,
            });
        }

        #[cfg(test)]
        self.opened_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);

        let conn = if needs_schema {
            let mut store = Store::open_uncached(dir, move_lock_path.clone(), busy_timeout)?;
            let _ = store.conn.pragma_update(None, "cache_size", -8000i64);
            // Take the connection out without dropping it via Store::Drop.
            let conn = unsafe { ManuallyDrop::take(&mut store.conn) };
            std::mem::forget(store);
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if inner.generation == generation && !inner.draining {
                inner.schema_verified_generation = Some(generation);
            }
            conn
        } else {
            let db_path = dir.join("orx.db");
            let conn = Connection::open(&db_path)?;
            conn.busy_timeout(busy_timeout)?;
            conn.pragma_update(None, "synchronous", "NORMAL")?;
            conn.pragma_update(None, "temp_store", "MEMORY")?;
            let _ = conn.pragma_update(None, "cache_size", -8000i64);
            conn
        };

        Ok(Store {
            conn: ManuallyDrop::new(conn),
            pool_slot: Some(PoolSlot {
                pool: self.clone(),
                generation,
            }),
            timeout_modified: Cell::new(busy_timeout != BUSY_TIMEOUT),
            data_dir_move_lock_path: move_lock_path,
        })
    }

    /// Drop every idle connection immediately so filesystem relocation never
    /// races with open pooled handles, and prevent new handles from being
    /// cached until the returned guard is dropped.
    pub(crate) fn drain_for_move(self: &Arc<Self>) -> MoveDrainGuard {
        let idle = {
            let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            inner.draining = true;
            inner.generation += 1;
            inner.schema_verified_generation = None;
            std::mem::take(&mut inner.idle)
        };
        if let Some(first) = idle.first() {
            let _ = first.pragma_update(None, "wal_checkpoint", "TRUNCATE");
        }
        drop(idle);
        MoveDrainGuard { pool: self.clone() }
    }

    #[cfg(test)]
    fn idle_len(&self) -> usize {
        self.inner.lock().unwrap().idle.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pool_reuses_connections_and_restores_busy_timeout() {
        let dir = std::env::temp_dir().join(format!("orx-pool-reuse-{}", uuid::Uuid::new_v4()));
        let pool = StorePool::for_dir(dir.clone());
        {
            let store = pool.open().unwrap();
            assert!(store.list_local_projects().unwrap().is_empty());
            store.set_busy_timeout(Duration::from_millis(250)).unwrap();
        }
        assert_eq!(pool.idle_len(), 1);
        assert_eq!(
            pool.opened_count.load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        {
            let store = pool.open().unwrap();
            let timeout_ms: i64 = store
                .conn
                .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
                .unwrap();
            assert_eq!(timeout_ms, BUSY_TIMEOUT.as_millis() as i64);
        }
        assert_eq!(
            pool.opened_count.load(std::sync::atomic::Ordering::SeqCst),
            1
        );
        assert_eq!(pool.idle_len(), 1);
        drop(pool);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn pool_drops_connections_with_uncommitted_transactions() {
        let dir = std::env::temp_dir().join(format!("orx-pool-tx-{}", uuid::Uuid::new_v4()));
        let pool = StorePool::for_dir(dir.clone());
        {
            let store = pool.open().unwrap();
            store.conn.execute_batch("BEGIN IMMEDIATE").unwrap();
            assert!(!store.conn.is_autocommit());
        }
        assert_eq!(pool.idle_len(), 0);
        drop(pool);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn drain_for_move_clears_idle_and_suspends_caching() {
        let dir = std::env::temp_dir().join(format!("orx-pool-drain-{}", uuid::Uuid::new_v4()));
        let pool = StorePool::for_dir(dir.clone());
        {
            let _s = pool.open().unwrap();
        }
        assert_eq!(pool.idle_len(), 1);
        let guard = pool.drain_for_move();
        assert_eq!(pool.idle_len(), 0);
        {
            let _s = pool.open().unwrap();
        }
        assert_eq!(pool.idle_len(), 0);
        drop(guard);
        {
            let _s = pool.open().unwrap();
        }
        assert_eq!(pool.idle_len(), 1);
        drop(pool);
        let _ = std::fs::remove_dir_all(dir);
    }
}
