use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::Store;
use crate::error::{anyhow, Result};

pub(crate) const MAX_DISCOVER_HISTORY_PER_OWNER: usize = 20;
pub(crate) const MAX_DISCOVER_SNAPSHOT_BYTES: usize = 4 * 1024 * 1024;
const MAX_OWNER_KEY_CHARS: usize = 128;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverHistoryMeta {
    pub id: String,
    pub query: String,
    pub scope: String,
    pub source: String,
    pub updated_at: i64,
    pub paper_count: i64,
    pub core_paper_count: i64,
    pub has_graph: bool,
    pub has_brief: bool,
    #[serde(default)]
    pub cluster_labels: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct UpsertDiscoverHistoryInput {
    pub owner_key: String,
    pub id: String,
    pub query: String,
    pub scope: String,
    pub source: String,
    pub updated_at: i64,
    pub paper_count: i64,
    pub core_paper_count: i64,
    pub has_graph: bool,
    pub has_brief: bool,
    pub cluster_labels: Vec<String>,
    pub snapshot_json: String,
}

pub(crate) fn normalize_owner_key(owner: Option<&str>) -> String {
    let trimmed = owner.unwrap_or("").trim();
    if trimmed.is_empty() {
        return "local".to_string();
    }
    trimmed.chars().take(MAX_OWNER_KEY_CHARS).collect()
}

pub(super) fn migrate(conn: &rusqlite::Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS discover_history (
            owner_key           TEXT NOT NULL,
            id                  TEXT NOT NULL,
            query               TEXT NOT NULL,
            scope               TEXT NOT NULL,
            source              TEXT NOT NULL,
            updated_at          INTEGER NOT NULL,
            paper_count         INTEGER NOT NULL DEFAULT 0,
            core_paper_count    INTEGER NOT NULL DEFAULT 0,
            has_graph           INTEGER NOT NULL DEFAULT 0,
            has_brief           INTEGER NOT NULL DEFAULT 0,
            cluster_labels_json TEXT NOT NULL DEFAULT '[]',
            snapshot_json       TEXT NOT NULL,
            PRIMARY KEY (owner_key, id)
        );
        CREATE INDEX IF NOT EXISTS idx_discover_history_owner_updated
            ON discover_history(owner_key, updated_at DESC);",
    )?;
    Ok(())
}

impl Store {
    pub fn list_discover_history(&self, owner_key: &str) -> Result<Vec<DiscoverHistoryMeta>> {
        let owner = normalize_owner_key(Some(owner_key));
        let mut stmt = self.conn.prepare(
            "SELECT id, query, scope, source, updated_at, paper_count, core_paper_count,
                    has_graph, has_brief, cluster_labels_json
             FROM discover_history
             WHERE owner_key = ?1
             ORDER BY updated_at DESC, id ASC
             LIMIT ?2",
        )?;
        let rows = stmt.query_map(
            params![owner, MAX_DISCOVER_HISTORY_PER_OWNER as i64],
            |row| {
                let labels_json: String = row.get(9)?;
                let cluster_labels =
                    serde_json::from_str::<Vec<String>>(&labels_json).unwrap_or_default();
                Ok(DiscoverHistoryMeta {
                    id: row.get(0)?,
                    query: row.get(1)?,
                    scope: row.get(2)?,
                    source: row.get(3)?,
                    updated_at: row.get(4)?,
                    paper_count: row.get(5)?,
                    core_paper_count: row.get(6)?,
                    has_graph: row.get::<_, i64>(7)? != 0,
                    has_brief: row.get::<_, i64>(8)? != 0,
                    cluster_labels,
                })
            },
        )?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn get_discover_history_snapshot(
        &self,
        owner_key: &str,
        id: &str,
    ) -> Result<Option<String>> {
        let owner = normalize_owner_key(Some(owner_key));
        let clean_id = id.trim();
        if clean_id.is_empty() {
            return Ok(None);
        }
        Ok(self
            .conn
            .query_row(
                "SELECT snapshot_json FROM discover_history WHERE owner_key = ?1 AND id = ?2",
                params![owner, clean_id],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn upsert_discover_history(
        &self,
        input: &UpsertDiscoverHistoryInput,
    ) -> Result<Vec<DiscoverHistoryMeta>> {
        let id = input.id.trim();
        let query = input.query.trim();
        if id.is_empty() || query.is_empty() {
            return Err(anyhow!("Discover history id and query must not be empty"));
        }
        if input.snapshot_json.len() > MAX_DISCOVER_SNAPSHOT_BYTES {
            return Err(anyhow!(
                "Discover history snapshot exceeds maximum size of {} bytes",
                MAX_DISCOVER_SNAPSHOT_BYTES
            ));
        }

        let owner = normalize_owner_key(Some(&input.owner_key));
        let labels_json = serde_json::to_string(&input.cluster_labels)?;
        let tx = self.begin_immediate()?;
        tx.execute(
            "INSERT INTO discover_history (
                owner_key, id, query, scope, source, updated_at,
                paper_count, core_paper_count, has_graph, has_brief,
                cluster_labels_json, snapshot_json
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
             ON CONFLICT(owner_key, id) DO UPDATE SET
                query = excluded.query,
                scope = excluded.scope,
                source = excluded.source,
                updated_at = excluded.updated_at,
                paper_count = excluded.paper_count,
                core_paper_count = excluded.core_paper_count,
                has_graph = excluded.has_graph,
                has_brief = excluded.has_brief,
                cluster_labels_json = excluded.cluster_labels_json,
                snapshot_json = excluded.snapshot_json",
            params![
                owner,
                id,
                query,
                input.scope.trim(),
                input.source.trim(),
                input.updated_at,
                input.paper_count,
                input.core_paper_count,
                if input.has_graph { 1_i64 } else { 0_i64 },
                if input.has_brief { 1_i64 } else { 0_i64 },
                labels_json,
                input.snapshot_json,
            ],
        )?;

        tx.execute(
            "DELETE FROM discover_history
             WHERE owner_key = ?1
               AND id NOT IN (
                   SELECT id FROM discover_history
                   WHERE owner_key = ?1
                   ORDER BY updated_at DESC, id ASC
                   LIMIT ?2
               )",
            params![owner, MAX_DISCOVER_HISTORY_PER_OWNER as i64],
        )?;
        tx.commit()?;
        self.list_discover_history(&owner)
    }

    pub fn delete_discover_history(&self, owner_key: &str, id: &str) -> Result<bool> {
        let owner = normalize_owner_key(Some(owner_key));
        let clean_id = id.trim();
        if clean_id.is_empty() {
            return Ok(false);
        }
        let changed = self.conn.execute(
            "DELETE FROM discover_history WHERE owner_key = ?1 AND id = ?2",
            params![owner, clean_id],
        )?;
        Ok(changed > 0)
    }

    pub fn clear_discover_history(&self, owner_key: &str) -> Result<usize> {
        let owner = normalize_owner_key(Some(owner_key));
        let changed = self.conn.execute(
            "DELETE FROM discover_history WHERE owner_key = ?1",
            params![owner],
        )?;
        Ok(changed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    struct TestDir(PathBuf);
    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "orx-discover-history-test-{}",
                uuid::Uuid::new_v4()
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn sample_input(
        owner_key: &str,
        id: &str,
        query: &str,
        updated_at: i64,
    ) -> UpsertDiscoverHistoryInput {
        UpsertDiscoverHistoryInput {
            owner_key: owner_key.to_string(),
            id: id.to_string(),
            query: query.to_string(),
            scope: "ai".to_string(),
            source: "all".to_string(),
            updated_at,
            paper_count: 12,
            core_paper_count: 10,
            has_graph: true,
            has_brief: false,
            cluster_labels: vec!["智能体架构".to_string()],
            snapshot_json: format!(r#"{{"query":"{query}","version":1}}"#),
        }
    }

    #[test]
    fn upserts_deduplicates_isolates_owners_and_prunes_lru() {
        let dir = TestDir::new();
        let store = Store::open_at(dir.path().to_path_buf()).unwrap();

        let first = store
            .upsert_discover_history(&sample_input("user-a", "h1", "agent harness", 1000))
            .unwrap();
        assert_eq!(first.len(), 1);
        assert!(!first[0].has_brief);

        let mut updated = sample_input("user-a", "h1", "agent harness", 2000);
        updated.has_brief = true;
        updated.snapshot_json = r#"{"query":"agent harness","version":1,"brief":"ready"}"#.into();
        let second = store.upsert_discover_history(&updated).unwrap();
        assert_eq!(second.len(), 1);
        assert!(second[0].has_brief);

        // User isolation
        store
            .upsert_discover_history(&sample_input("user-b", "hb", "protein design", 1500))
            .unwrap();
        assert_eq!(store.list_discover_history("user-a").unwrap().len(), 1);
        assert_eq!(store.list_discover_history("user-b").unwrap().len(), 1);

        // Snapshot retrieval
        let snap = store
            .get_discover_history_snapshot("user-a", "h1")
            .unwrap()
            .unwrap();
        assert!(snap.contains("ready"));
        assert!(store
            .get_discover_history_snapshot("user-b", "h1")
            .unwrap()
            .is_none());

        // LRU pruning past MAX_DISCOVER_HISTORY_PER_OWNER
        for idx in 1..=MAX_DISCOVER_HISTORY_PER_OWNER {
            let ts = 3000 + idx as i64;
            store
                .upsert_discover_history(&sample_input(
                    "user-a",
                    &format!("extra-{idx}"),
                    &format!("topic {idx}"),
                    ts,
                ))
                .unwrap();
        }
        let list = store.list_discover_history("user-a").unwrap();
        assert_eq!(list.len(), MAX_DISCOVER_HISTORY_PER_OWNER);
        assert!(store
            .get_discover_history_snapshot("user-a", "h1")
            .unwrap()
            .is_none());

        // Delete single and clear owner
        assert!(store.delete_discover_history("user-a", "extra-5").unwrap());
        assert_eq!(
            store.list_discover_history("user-a").unwrap().len(),
            MAX_DISCOVER_HISTORY_PER_OWNER - 1
        );
        assert_eq!(
            store.clear_discover_history("user-a").unwrap(),
            MAX_DISCOVER_HISTORY_PER_OWNER - 1
        );
        assert!(store.list_discover_history("user-a").unwrap().is_empty());
        assert_eq!(store.list_discover_history("user-b").unwrap().len(), 1);
    }

    #[test]
    fn rejects_empty_fields_and_oversized_snapshot() {
        let dir = TestDir::new();
        let store = Store::open_at(dir.path().to_path_buf()).unwrap();

        assert!(store
            .upsert_discover_history(&sample_input("local", "", "q", 1))
            .is_err());

        let mut huge = sample_input("local", "huge", "q", 1);
        huge.snapshot_json = "x".repeat(MAX_DISCOVER_SNAPSHOT_BYTES + 1);
        assert!(store.upsert_discover_history(&huge).is_err());
    }
}
