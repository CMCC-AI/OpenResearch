//! Versioned compatibility migrations. Applied batches are immutable; add a new
//! migration name for future columns rather than changing an applied batch.
use rusqlite::{Connection, Transaction, TransactionBehavior};

use crate::error::{anyhow, Result};

use super::now_ms;

pub(super) struct NumberedMigration {
    pub(super) version: u32,
    pub(super) name: &'static str,
    pub(super) sql: &'static str,
}

/// Ordered, immutable SQL migrations applied once per database via `schema_migrations`.
pub(super) const NUMBERED_MIGRATIONS: &[NumberedMigration] = &[
    NumberedMigration {
        version: 1,
        name: "0001_hot_path_composite_indexes",
        sql: "
            CREATE INDEX IF NOT EXISTS idx_runs_status_updated ON runs(status, updated_at DESC);
            CREATE INDEX IF NOT EXISTS idx_runs_project_created ON runs(project_id, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_runs_experiment_created ON runs(experiment_id, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_runs_updated_created ON runs(updated_at DESC, created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_chat_sessions_project_updated ON chat_sessions(project_id, updated_at DESC);
            CREATE INDEX IF NOT EXISTS idx_chat_sessions_sidebar ON chat_sessions(archived, updated_at DESC, id DESC)
                WHERE side_parent_session_id IS NULL AND parent_session_id IS NULL;
            CREATE INDEX IF NOT EXISTS idx_chat_sessions_side_parent ON chat_sessions(side_parent_session_id)
                WHERE side_parent_session_id IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_local_experiments_project_updated ON local_experiments(project_id, updated_at DESC);
            CREATE INDEX IF NOT EXISTS idx_chat_turns_state_updated ON chat_turns(state, updated_at);
        ",
    },
    NumberedMigration {
        version: 2,
        name: "0002_prune_legacy_telemetry_outbox",
        sql: "
            DELETE FROM telemetry_pending_events;
            UPDATE run_telemetry SET report_json = NULL WHERE report_json IS NOT NULL;
        ",
    },
];

pub(super) fn run_numbered_migrations(
    conn: &Connection,
    migrations: &[NumberedMigration],
) -> Result<()> {
    let mut prev = 0u32;
    for migration in migrations {
        if migration.version == 0 || migration.version <= prev {
            return Err(anyhow!(
                "Numbered migrations must be non-zero and strictly increasing: {} ({})",
                migration.version,
                migration.name
            ));
        }
        prev = migration.version;
    }
    let Some(max_version) = migrations.last().map(|m| i64::from(m.version)) else {
        return Ok(());
    };
    let has_table: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations')",
        [],
        |row| row.get(0),
    )?;
    if has_table {
        let current: i64 = conn.query_row(
            "SELECT COALESCE(MAX(version), 0) FROM schema_migrations",
            [],
            |row| row.get(0),
        )?;
        if current >= max_version {
            return Ok(());
        }
    }
    for migration in migrations {
        let version = i64::from(migration.version);
        if has_table {
            let done: bool = conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = ?1)",
                [version],
                |row| row.get(0),
            )?;
            if done {
                continue;
            }
        }
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS schema_migrations (
                version INTEGER PRIMARY KEY,
                name TEXT NOT NULL,
                applied_at INTEGER NOT NULL
            )",
        )?;
        let done: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM schema_migrations WHERE version = ?1)",
            [version],
            |row| row.get(0),
        )?;
        if done {
            continue;
        }
        tx.execute_batch(migration.sql).map_err(|error| {
            anyhow!(
                "Schema migration {} ({}) failed: {error}",
                migration.version,
                migration.name
            )
        })?;
        tx.execute(
            "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?1, ?2, ?3)",
            rusqlite::params![version, migration.name, now_ms()],
        )?;
        tx.commit()?;
    }
    Ok(())
}

pub(super) fn migrate_columns(conn: &Connection, name: &str, statements: &[&str]) -> Result<()> {
    let exists: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='product_schema_migrations')",
        [], |row| row.get(0),
    )?;
    if exists && applied(conn, name)? {
        return Ok(());
    }
    let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS product_schema_migrations (name TEXT PRIMARY KEY)",
    )?;
    // Another process may have completed this migration while we waited for the writer.
    if applied(&tx, name)? {
        return Ok(());
    }
    for ddl in statements {
        let words: Vec<_> = ddl.split_whitespace().collect();
        if words.len() < 7 || words[..2] != ["ALTER", "TABLE"] || words[3..5] != ["ADD", "COLUMN"] {
            return Err(anyhow!("Invalid column migration: {ddl}"));
        }
        let (table, column) = (words[2], words[5]);
        if ![table, column]
            .iter()
            .all(|word| word.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'))
        {
            return Err(anyhow!("Invalid migration identifier: {ddl}"));
        }
        let present = {
            let mut query = tx.prepare(&format!("PRAGMA table_info({table})"))?;
            let columns = query.query_map([], |row| row.get::<_, String>(1))?;
            columns
                .collect::<std::result::Result<Vec<_>, _>>()?
                .iter()
                .any(|existing| existing == column)
        };
        if !present {
            tx.execute(ddl, []).map_err(|error| {
                anyhow!("Schema migration {name} failed at {table}.{column}: {error}")
            })?;
        }
    }
    tx.execute(
        "INSERT INTO product_schema_migrations (name) VALUES (?1)",
        [name],
    )?;
    tx.commit()?;
    Ok(())
}

fn applied(conn: &Connection, name: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM product_schema_migrations WHERE name=?1)",
        [name],
        |row| row.get(0),
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_columns_are_idempotent_and_preserve_rows() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE example (id TEXT, existing TEXT); INSERT INTO example VALUES ('one', 'keep')").unwrap();
        let ddl = [
            "ALTER TABLE example ADD COLUMN existing TEXT",
            "ALTER TABLE example ADD COLUMN added INTEGER NOT NULL DEFAULT 7",
        ];
        migrate_columns(&db, "v1", &ddl).unwrap();
        migrate_columns(&db, "v1", &ddl).unwrap();
        let row: (String, i64) = db
            .query_row("SELECT existing, added FROM example", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(row, ("keep".into(), 7));
    }

    #[test]
    fn failed_migration_rolls_back_columns_and_marker_then_retries() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE example (id TEXT)").unwrap();
        let ddl = [
            "ALTER TABLE example ADD COLUMN added TEXT",
            "ALTER TABLE missing ADD COLUMN added TEXT",
        ];
        let error = migrate_columns(&db, "v1", &ddl).unwrap_err();
        assert!(error.to_string().contains("missing.added"));
        assert!(db.prepare("SELECT added FROM example").is_err());
        db.execute_batch("CREATE TABLE missing (id TEXT)").unwrap();
        migrate_columns(&db, "v1", &ddl).unwrap();
        assert!(applied(&db, "v1").unwrap());
    }

    #[test]
    fn numbered_migrations_validate_order_and_are_idempotent() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE items (id TEXT PRIMARY KEY, kind TEXT);")
            .unwrap();
        let bad_order = [
            NumberedMigration {
                version: 2,
                name: "two",
                sql: "CREATE INDEX idx_two ON items(id);",
            },
            NumberedMigration {
                version: 1,
                name: "one",
                sql: "CREATE INDEX idx_one ON items(kind);",
            },
        ];
        assert!(run_numbered_migrations(&db, &bad_order).is_err());

        let zero = [NumberedMigration {
            version: 0,
            name: "zero",
            sql: "",
        }];
        assert!(run_numbered_migrations(&db, &zero).is_err());

        let migrations = [
            NumberedMigration {
                version: 1,
                name: "0001_items_idx",
                sql: "CREATE INDEX idx_items_kind ON items(kind);",
            },
            NumberedMigration {
                version: 2,
                name: "0002_items_seed",
                sql: "INSERT INTO items VALUES ('a', 'k');",
            },
        ];
        run_numbered_migrations(&db, &migrations).unwrap();
        run_numbered_migrations(&db, &migrations).unwrap();
        let count: i64 = db
            .query_row("SELECT COUNT(*) FROM items", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
        let applied_count: i64 = db
            .query_row("SELECT COUNT(*) FROM schema_migrations", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(applied_count, 2);
    }

    #[test]
    fn failed_numbered_migration_rolls_back_atomically() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE items (id TEXT PRIMARY KEY);")
            .unwrap();
        let failing = [NumberedMigration {
            version: 1,
            name: "0001_failing",
            sql: "INSERT INTO items VALUES ('kept_if_broken'); INSERT INTO missing VALUES (1);",
        }];
        assert!(run_numbered_migrations(&db, &failing).is_err());
        let rows: i64 = db
            .query_row("SELECT COUNT(*) FROM items", [], |row| row.get(0))
            .unwrap();
        assert_eq!(rows, 0);
        let recorded: i64 = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(recorded, 0);
    }
}
