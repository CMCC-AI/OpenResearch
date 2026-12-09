use std::collections::HashMap;

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::Store;
use crate::error::{anyhow, Result};

pub(crate) const MAX_PROJECT_RADAR_CHANNELS: usize = 32;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredRadarFeed {
    pub channel_key: String,
    pub kind: String,
    pub label: String,
    pub query: String,
    pub scope: String,
    pub papers_json: String,
    pub sources_json: String,
    pub fetched_at: i64,
    pub last_error: Option<String>,
}

pub(super) fn migrate(conn: &rusqlite::Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS paper_radar_feeds (
            channel_key   TEXT PRIMARY KEY,
            kind          TEXT NOT NULL,
            label         TEXT NOT NULL,
            query         TEXT NOT NULL,
            scope         TEXT NOT NULL,
            papers_json   TEXT NOT NULL,
            sources_json  TEXT NOT NULL DEFAULT '[]',
            fetched_at    INTEGER NOT NULL,
            last_error    TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_paper_radar_feeds_kind_fetched
            ON paper_radar_feeds(kind, fetched_at DESC);",
    )?;
    Ok(())
}

impl Store {
    pub fn get_radar_feed(&self, channel_key: &str) -> Result<Option<StoredRadarFeed>> {
        let key = channel_key.trim();
        if key.is_empty() {
            return Ok(None);
        }
        Ok(self
            .conn
            .query_row(
                "SELECT channel_key, kind, label, query, scope, papers_json, sources_json,
                        fetched_at, last_error
                 FROM paper_radar_feeds
                 WHERE channel_key = ?1",
                params![key],
                |row| {
                    Ok(StoredRadarFeed {
                        channel_key: row.get(0)?,
                        kind: row.get(1)?,
                        label: row.get(2)?,
                        query: row.get(3)?,
                        scope: row.get(4)?,
                        papers_json: row.get(5)?,
                        sources_json: row.get(6)?,
                        fetched_at: row.get(7)?,
                        last_error: row.get(8)?,
                    })
                },
            )
            .optional()?)
    }

    pub fn get_radar_feeds(
        &self,
        channel_keys: &[String],
    ) -> Result<HashMap<String, StoredRadarFeed>> {
        let mut out = HashMap::new();
        for key in channel_keys {
            let trimmed = key.trim();
            if trimmed.is_empty() || out.contains_key(trimmed) {
                continue;
            }
            if let Some(feed) = self.get_radar_feed(trimmed)? {
                out.insert(feed.channel_key.clone(), feed);
            }
        }
        Ok(out)
    }

    pub fn upsert_radar_feed(&self, feed: &StoredRadarFeed) -> Result<()> {
        let channel_key = feed.channel_key.trim();
        let kind = feed.kind.trim();
        if channel_key.is_empty() || kind.is_empty() {
            return Err(anyhow!("Radar feed channel_key and kind must not be empty"));
        }

        let tx = self.begin_immediate()?;
        tx.execute(
            "INSERT INTO paper_radar_feeds (
                channel_key, kind, label, query, scope, papers_json, sources_json,
                fetched_at, last_error
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(channel_key) DO UPDATE SET
                kind = excluded.kind,
                label = excluded.label,
                query = excluded.query,
                scope = excluded.scope,
                papers_json = excluded.papers_json,
                sources_json = excluded.sources_json,
                fetched_at = excluded.fetched_at,
                last_error = excluded.last_error",
            params![
                channel_key,
                kind,
                feed.label.trim(),
                feed.query.trim(),
                feed.scope.trim(),
                feed.papers_json,
                feed.sources_json,
                feed.fetched_at,
                feed.last_error,
            ],
        )?;

        if kind == "project" {
            tx.execute(
                "DELETE FROM paper_radar_feeds
                 WHERE kind = 'project'
                   AND channel_key NOT IN (
                       SELECT channel_key FROM paper_radar_feeds
                       WHERE kind = 'project'
                       ORDER BY fetched_at DESC, channel_key ASC
                       LIMIT ?1
                   )",
                params![MAX_PROJECT_RADAR_CHANNELS as i64],
            )?;
        }

        tx.commit()?;
        Ok(())
    }

    pub fn update_radar_feed_error(&self, channel_key: &str, error: Option<&str>) -> Result<()> {
        let key = channel_key.trim();
        if key.is_empty() {
            return Ok(());
        }
        self.conn.execute(
            "UPDATE paper_radar_feeds SET last_error = ?2 WHERE channel_key = ?1",
            params![key, error],
        )?;
        Ok(())
    }

    pub fn list_radar_feed_timestamps(&self) -> Result<HashMap<String, i64>> {
        let mut stmt = self.conn.prepare(
            "SELECT channel_key, fetched_at
             FROM paper_radar_feeds
             WHERE papers_json != '[]'",
        )?;
        let rows = stmt.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })?;
        let mut out = HashMap::new();
        for row in rows {
            let (k, ts) = row?;
            out.insert(k, ts);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    struct TestDir(PathBuf);
    impl TestDir {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("orx-radar-store-test-{}", uuid::Uuid::new_v4()));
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

    fn sample_feed(channel_key: &str, kind: &str, fetched_at: i64) -> StoredRadarFeed {
        StoredRadarFeed {
            channel_key: channel_key.to_string(),
            kind: kind.to_string(),
            label: format!("Label {channel_key}"),
            query: "agent harness".to_string(),
            scope: "ai".to_string(),
            papers_json: r#"[{"source":"alphaxiv","id":"2601.00001","title":"Paper"}]"#.to_string(),
            sources_json: r#"["alphaxiv"]"#.to_string(),
            fetched_at,
            last_error: None,
        }
    }

    #[test]
    fn upserts_reads_preserves_papers_on_error_and_prunes_projects_only() {
        let dir = TestDir::new();
        let store = Store::open_at(dir.path().to_path_buf()).unwrap();

        let disc = sample_feed("discipline:ai-agent", "discipline", 1000);
        store.upsert_radar_feed(&disc).unwrap();

        let empty_disc = StoredRadarFeed {
            channel_key: "discipline:empty".to_string(),
            kind: "discipline".to_string(),
            label: "Empty".to_string(),
            query: "empty".to_string(),
            scope: "ai".to_string(),
            papers_json: "[]".to_string(),
            sources_json: "[]".to_string(),
            fetched_at: 1000,
            last_error: Some("offline".to_string()),
        };
        store.upsert_radar_feed(&empty_disc).unwrap();

        // Update error without touching papers_json or fetched_at
        store
            .update_radar_feed_error("discipline:ai-agent", Some("upstream timeout"))
            .unwrap();
        let loaded = store
            .get_radar_feed("discipline:ai-agent")
            .unwrap()
            .unwrap();
        assert_eq!(loaded.fetched_at, 1000);
        assert!(loaded.papers_json.contains("2601.00001"));
        assert_eq!(loaded.last_error.as_deref(), Some("upstream timeout"));

        // list_radar_feed_timestamps excludes empty '[]'
        let ts_map = store.list_radar_feed_timestamps().unwrap();
        assert_eq!(ts_map.get("discipline:ai-agent"), Some(&1000));
        assert!(!ts_map.contains_key("discipline:empty"));

        // Batch read
        let batch = store
            .get_radar_feeds(&[
                "discipline:ai-agent".to_string(),
                "missing".to_string(),
                "discipline:ai-agent".to_string(),
            ])
            .unwrap();
        assert_eq!(batch.len(), 1);
        assert!(batch.contains_key("discipline:ai-agent"));

        // Project LRU pruning does not delete discipline rows
        for idx in 0..=(MAX_PROJECT_RADAR_CHANNELS + 3) {
            let mut p = sample_feed(
                &format!("project:ai:proj-{idx:02}"),
                "project",
                2000 + idx as i64,
            );
            p.label = format!("Project {idx}");
            store.upsert_radar_feed(&p).unwrap();
        }
        assert!(store
            .get_radar_feed("discipline:ai-agent")
            .unwrap()
            .is_some());
        assert!(store
            .get_radar_feed("project:ai:proj-00")
            .unwrap()
            .is_none());
        assert!(store
            .get_radar_feed(&format!(
                "project:ai:proj-{:02}",
                MAX_PROJECT_RADAR_CHANNELS + 3
            ))
            .unwrap()
            .is_some());
    }
}
