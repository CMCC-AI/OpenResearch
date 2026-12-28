use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use super::discover_history::normalize_owner_key;
use super::Store;
use crate::error::{anyhow, Result};

pub(crate) const EXTRACTION_RUN_STATUS_PENDING: &str = "pending";
pub(crate) const EXTRACTION_RUN_STATUS_RUNNING: &str = "running";
pub(crate) const EXTRACTION_RUN_STATUS_DONE: &str = "done";
pub(crate) const EXTRACTION_RUN_STATUS_FAILED: &str = "failed";
const EXTRACTION_RUN_STATUSES: [&str; 4] = [
    EXTRACTION_RUN_STATUS_PENDING,
    EXTRACTION_RUN_STATUS_RUNNING,
    EXTRACTION_RUN_STATUS_DONE,
    EXTRACTION_RUN_STATUS_FAILED,
];

pub(crate) const EXTRACTION_VERIFY_VERIFIED: &str = "verified";
pub(crate) const EXTRACTION_VERIFY_UNVERIFIED: &str = "unverified";
const EXTRACTION_VERIFY_STATUSES: [&str; 2] =
    [EXTRACTION_VERIFY_VERIFIED, EXTRACTION_VERIFY_UNVERIFIED];

const MAX_QUERY_CHARS: usize = 1024;
const MAX_EXCERPT_CHARS: usize = 8192;

/// 抽取材料包与阅读回执共用的系统项目 id。阅读回执表对 project_id 有
/// 指向 local_projects 的外键，所以这里必须是真实存在的项目行，
/// `ensure_extraction_project` 负责幂等补齐。
pub const EXTRACTION_PROJECT_ID: &str = "extraction";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtractionRun {
    pub id: String,
    pub discover_history_id: String,
    pub query: String,
    pub columns_json: String,
    pub status: String,
    pub error: String,
    pub paper_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct CreateExtractionRunInput {
    pub owner_key: String,
    pub id: String,
    pub discover_history_id: String,
    pub query: String,
    pub columns_json: String,
    pub now: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtractionRecord {
    pub id: String,
    pub run_id: String,
    pub paper_source: String,
    pub paper_id: String,
    pub paper_title: String,
    pub sample: String,
    pub indicator: String,
    pub value_raw: String,
    pub unit_raw: String,
    pub medium: String,
    pub method: String,
    pub technique: String,
    pub page: i64,
    pub line_start: i64,
    pub line_end: i64,
    pub excerpt: String,
    pub verify_status: String,
    pub values_json: String,
    pub provenance: String,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct NewExtractionRecord {
    pub id: String,
    pub run_id: String,
    pub paper_source: String,
    pub paper_id: String,
    pub paper_title: String,
    pub sample: String,
    pub indicator: String,
    pub value_raw: String,
    pub unit_raw: String,
    pub medium: String,
    pub method: String,
    pub technique: String,
    pub page: i64,
    pub line_start: i64,
    pub line_end: i64,
    pub excerpt: String,
    pub verify_status: String,
    pub values_json: String,
    pub provenance: String,
}

pub(super) fn migrate(conn: &rusqlite::Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS extraction_runs (
            owner_key           TEXT NOT NULL,
            id                  TEXT NOT NULL,
            discover_history_id TEXT NOT NULL DEFAULT '',
            query               TEXT NOT NULL,
            columns_json        TEXT NOT NULL,
            status              TEXT NOT NULL,
            error               TEXT NOT NULL DEFAULT '',
            paper_count         INTEGER NOT NULL DEFAULT 0,
            created_at          INTEGER NOT NULL,
            updated_at          INTEGER NOT NULL,
            PRIMARY KEY (owner_key, id)
        );
        CREATE INDEX IF NOT EXISTS idx_extraction_runs_owner_updated
            ON extraction_runs(owner_key, updated_at DESC);
        CREATE TABLE IF NOT EXISTS extraction_records (
            owner_key    TEXT NOT NULL,
            id           TEXT NOT NULL,
            run_id       TEXT NOT NULL,
            paper_source TEXT NOT NULL,
            paper_id     TEXT NOT NULL,
            paper_title  TEXT NOT NULL,
            sample       TEXT NOT NULL DEFAULT '',
            indicator    TEXT NOT NULL DEFAULT '',
            value_raw    TEXT NOT NULL,
            unit_raw     TEXT NOT NULL DEFAULT '',
            medium       TEXT NOT NULL DEFAULT '',
            method       TEXT NOT NULL DEFAULT '',
            technique    TEXT NOT NULL DEFAULT '',
            page         INTEGER NOT NULL,
            line_start   INTEGER NOT NULL,
            line_end     INTEGER NOT NULL,
            excerpt      TEXT NOT NULL,
            verify_status TEXT NOT NULL,
            created_at   INTEGER NOT NULL,
            PRIMARY KEY (owner_key, id)
        );
        CREATE INDEX IF NOT EXISTS idx_extraction_records_run
            ON extraction_records(owner_key, run_id);",
    )?;
    // 泛化列与归属判定（2026-12 重做）：老库补列，新表留抽取时的页文本供「看原文」。
    add_column_if_missing(conn, "extraction_records", "values_json", "values_json TEXT NOT NULL DEFAULT ''")?;
    add_column_if_missing(conn, "extraction_records", "provenance", "provenance TEXT NOT NULL DEFAULT ''")?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS extraction_sources (
            run_id       TEXT NOT NULL,
            paper_source TEXT NOT NULL,
            paper_id     TEXT NOT NULL,
            page         INTEGER NOT NULL,
            text_json    TEXT NOT NULL,
            PRIMARY KEY (run_id, paper_source, paper_id, page)
        );",
    )?;
    Ok(())
}

fn add_column_if_missing(
    conn: &rusqlite::Connection,
    table: &str,
    column: &str,
    ddl: &str,
) -> Result<()> {
    let count: i64 = conn.query_row(
        "SELECT COUNT(*) FROM pragma_table_info(?1) WHERE name = ?2",
        params![table, column],
        |row| row.get(0),
    )?;
    if count == 0 {
        conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {ddl}"), [])?;
    }
    Ok(())
}

fn validate_run_status(status: &str) -> Result<()> {
    if EXTRACTION_RUN_STATUSES.contains(&status) {
        return Ok(());
    }
    Err(anyhow!(
        "Unknown extraction run status '{status}'; expected one of {EXTRACTION_RUN_STATUSES:?}"
    ))
}

fn validate_verify_status(status: &str) -> Result<()> {
    if EXTRACTION_VERIFY_STATUSES.contains(&status) {
        return Ok(());
    }
    Err(anyhow!(
        "Unknown extraction verify status '{status}'; expected one of {EXTRACTION_VERIFY_STATUSES:?}"
    ))
}

fn validate_record(record: &NewExtractionRecord) -> Result<()> {
    if record.id.trim().is_empty() || record.run_id.trim().is_empty() {
        return Err(anyhow!("Extraction record id and run id must not be empty"));
    }
    if record.paper_id.trim().is_empty() {
        return Err(anyhow!("Extraction record paper id must not be empty"));
    }
    // 泛化列时代 value 可能不在固定列里：只要整行有任何非空内容即可。
    let has_any_value = !record.value_raw.trim().is_empty()
        || serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&record.values_json)
            .map(|values| {
                values
                    .values()
                    .any(|v| v.as_str().map(str::trim).is_some_and(|s| !s.is_empty()))
            })
            .unwrap_or(false);
    if !has_any_value {
        return Err(anyhow!("Extraction record must carry at least one non-empty value"));
    }
    if record.excerpt.chars().count() > MAX_EXCERPT_CHARS {
        return Err(anyhow!(
            "Extraction record excerpt exceeds {MAX_EXCERPT_CHARS} characters"
        ));
    }
    validate_verify_status(&record.verify_status)
}

impl Store {
    /// 阅读回执表对 project_id 有外键，抽取材料包必须挂在真实项目行下；
    /// 幂等创建，已存在时什么都不做。
    pub fn ensure_extraction_project(&self) -> Result<()> {
        if self.get_local_project(EXTRACTION_PROJECT_ID)?.is_some() {
            return Ok(());
        }
        let now = super::now_ms();
        self.conn.execute(
            "INSERT OR IGNORE INTO local_projects (
                id, name, slug, github_owner, github_repo,
                github_sync_enabled, baseline_branch, repo_path,
                created_at, updated_at
             )
             VALUES (?1, ?2, ?3, '', '', 0, 'main', ?4, ?5, ?5)",
            params![
                EXTRACTION_PROJECT_ID,
                "论文证据表",
                EXTRACTION_PROJECT_ID,
                crate::store::data_dir()
                    .join("materials")
                    .display()
                    .to_string(),
                now,
            ],
        )?;
        Ok(())
    }

    pub fn create_extraction_run(&self, input: &CreateExtractionRunInput) -> Result<ExtractionRun> {
        let id = input.id.trim();
        let query = input.query.trim();
        if id.is_empty() {
            return Err(anyhow!("Extraction run id must not be empty"));
        }
        if query.is_empty() {
            return Err(anyhow!("Extraction run query must not be empty"));
        }
        if query.chars().count() > MAX_QUERY_CHARS {
            return Err(anyhow!(
                "Extraction run query exceeds {MAX_QUERY_CHARS} characters"
            ));
        }
        if input.columns_json.trim().is_empty() {
            return Err(anyhow!("Extraction run columns must not be empty"));
        }
        validate_run_status(EXTRACTION_RUN_STATUS_PENDING)?;
        let owner = normalize_owner_key(Some(&input.owner_key));
        self.conn.execute(
            "INSERT INTO extraction_runs (
                owner_key, id, discover_history_id, query, columns_json,
                status, error, paper_count, created_at, updated_at
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, '', 0, ?7, ?7)",
            params![
                owner,
                id,
                input.discover_history_id.trim(),
                query,
                input.columns_json,
                EXTRACTION_RUN_STATUS_PENDING,
                input.now,
            ],
        )?;
        Ok(ExtractionRun {
            id: id.to_string(),
            discover_history_id: input.discover_history_id.trim().to_string(),
            query: query.to_string(),
            columns_json: input.columns_json.clone(),
            status: EXTRACTION_RUN_STATUS_PENDING.to_string(),
            error: String::new(),
            paper_count: 0,
            created_at: input.now,
            updated_at: input.now,
        })
    }

    pub fn update_extraction_run_status(
        &self,
        owner_key: &str,
        id: &str,
        status: &str,
        error: &str,
        paper_count: i64,
        now: i64,
    ) -> Result<bool> {
        validate_run_status(status)?;
        let owner = normalize_owner_key(Some(owner_key));
        let changed = self.conn.execute(
            "UPDATE extraction_runs
             SET status = ?3, error = ?4, paper_count = ?5, updated_at = ?6
             WHERE owner_key = ?1 AND id = ?2",
            params![owner, id.trim(), status, error.trim(), paper_count, now],
        )?;
        Ok(changed > 0)
    }

    pub fn list_extraction_runs(&self, owner_key: &str) -> Result<Vec<ExtractionRun>> {
        let owner = normalize_owner_key(Some(owner_key));
        let mut stmt = self.conn.prepare(
            "SELECT id, discover_history_id, query, columns_json, status, error,
                    paper_count, created_at, updated_at
             FROM extraction_runs
             WHERE owner_key = ?1
             ORDER BY updated_at DESC, id ASC",
        )?;
        let rows = stmt.query_map([owner], |row| {
            Ok(ExtractionRun {
                id: row.get(0)?,
                discover_history_id: row.get(1)?,
                query: row.get(2)?,
                columns_json: row.get(3)?,
                status: row.get(4)?,
                error: row.get(5)?,
                paper_count: row.get(6)?,
                created_at: row.get(7)?,
                updated_at: row.get(8)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn get_extraction_run(&self, owner_key: &str, id: &str) -> Result<Option<ExtractionRun>> {
        let owner = normalize_owner_key(Some(owner_key));
        let clean_id = id.trim();
        if clean_id.is_empty() {
            return Ok(None);
        }
        self.conn
            .query_row(
                "SELECT id, discover_history_id, query, columns_json, status, error,
                        paper_count, created_at, updated_at
                 FROM extraction_runs
                 WHERE owner_key = ?1 AND id = ?2",
                params![owner, clean_id],
                |row| {
                    Ok(ExtractionRun {
                        id: row.get(0)?,
                        discover_history_id: row.get(1)?,
                        query: row.get(2)?,
                        columns_json: row.get(3)?,
                        status: row.get(4)?,
                        error: row.get(5)?,
                        paper_count: row.get(6)?,
                        created_at: row.get(7)?,
                        updated_at: row.get(8)?,
                    })
                },
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn delete_extraction_run(&self, owner_key: &str, id: &str) -> Result<bool> {
        let owner = normalize_owner_key(Some(owner_key));
        let clean_id = id.trim();
        if clean_id.is_empty() {
            return Ok(false);
        }
        let tx = self.begin_immediate()?;
        tx.execute(
            "DELETE FROM extraction_records WHERE owner_key = ?1 AND run_id = ?2",
            params![owner, clean_id],
        )?;
        tx.execute(
            "DELETE FROM extraction_sources WHERE run_id = ?1",
            params![clean_id],
        )?;
        let changed = tx.execute(
            "DELETE FROM extraction_runs WHERE owner_key = ?1 AND id = ?2",
            params![owner, clean_id],
        )?;
        tx.commit()?;
        Ok(changed > 0)
    }

    pub fn insert_extraction_records(
        &self,
        owner_key: &str,
        run_id: &str,
        records: &[NewExtractionRecord],
        now: i64,
    ) -> Result<usize> {
        let owner = normalize_owner_key(Some(owner_key));
        let clean_run = run_id.trim();
        if clean_run.is_empty() {
            return Err(anyhow!("Extraction run id must not be empty"));
        }
        for record in records {
            validate_record(record)?;
            if record.run_id != clean_run {
                return Err(anyhow!(
                    "Extraction record run id '{}' does not match batch run id '{clean_run}'",
                    record.run_id
                ));
            }
        }
        let exists: bool = self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM extraction_runs WHERE owner_key = ?1 AND id = ?2)",
            params![owner, clean_run],
            |row| row.get(0),
        )?;
        if !exists {
            return Err(anyhow!("Extraction run '{clean_run}' does not exist"));
        }
        let tx = self.begin_immediate()?;
        for record in records {
            tx.execute(
                "INSERT INTO extraction_records (
                    owner_key, id, run_id, paper_source, paper_id, paper_title,
                    sample, indicator, value_raw, unit_raw, medium, method, technique,
                    page, line_start, line_end, excerpt, verify_status, created_at,
                    values_json, provenance
                 )
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                         ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)",
                params![
                    owner,
                    record.id.trim(),
                    clean_run,
                    record.paper_source.trim(),
                    record.paper_id.trim(),
                    record.paper_title.trim(),
                    record.sample.trim(),
                    record.indicator.trim(),
                    record.value_raw.trim(),
                    record.unit_raw.trim(),
                    record.medium.trim(),
                    record.method.trim(),
                    record.technique.trim(),
                    record.page,
                    record.line_start,
                    record.line_end,
                    record.excerpt,
                    record.verify_status,
                    now,
                    record.values_json,
                    record.provenance.trim(),
                ],
            )?;
        }
        tx.commit()?;
        Ok(records.len())
    }

    pub fn list_extraction_records(
        &self,
        owner_key: &str,
        run_id: &str,
    ) -> Result<Vec<ExtractionRecord>> {
        let owner = normalize_owner_key(Some(owner_key));
        let mut stmt = self.conn.prepare(
            "SELECT id, run_id, paper_source, paper_id, paper_title,
                    sample, indicator, value_raw, unit_raw, medium, method, technique,
                    page, line_start, line_end, excerpt, verify_status, created_at,
                    values_json, provenance
             FROM extraction_records
             WHERE owner_key = ?1 AND run_id = ?2
             ORDER BY paper_id ASC, page ASC, line_start ASC, id ASC",
        )?;
        let rows = stmt.query_map(params![owner, run_id.trim()], |row| {
            Ok(ExtractionRecord {
                id: row.get(0)?,
                run_id: row.get(1)?,
                paper_source: row.get(2)?,
                paper_id: row.get(3)?,
                paper_title: row.get(4)?,
                sample: row.get(5)?,
                indicator: row.get(6)?,
                value_raw: row.get(7)?,
                unit_raw: row.get(8)?,
                medium: row.get(9)?,
                method: row.get(10)?,
                technique: row.get(11)?,
                page: row.get(12)?,
                line_start: row.get(13)?,
                line_end: row.get(14)?,
                excerpt: row.get(15)?,
                verify_status: row.get(16)?,
                created_at: row.get(17)?,
                values_json: row.get(18)?,
                provenance: row.get(19)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn get_extraction_record(
        &self,
        owner_key: &str,
        run_id: &str,
        record_id: &str,
    ) -> Result<Option<ExtractionRecord>> {
        let owner = normalize_owner_key(Some(owner_key));
        let mut stmt = self.conn.prepare(
            "SELECT id, run_id, paper_source, paper_id, paper_title,
                    sample, indicator, value_raw, unit_raw, medium, method, technique,
                    page, line_start, line_end, excerpt, verify_status, created_at,
                    values_json, provenance
             FROM extraction_records
             WHERE owner_key = ?1 AND run_id = ?2 AND id = ?3",
        )?;
        let row = stmt
            .query_row(params![owner, run_id.trim(), record_id.trim()], |row| {
                Ok(ExtractionRecord {
                    id: row.get(0)?,
                    run_id: row.get(1)?,
                    paper_source: row.get(2)?,
                    paper_id: row.get(3)?,
                    paper_title: row.get(4)?,
                    sample: row.get(5)?,
                    indicator: row.get(6)?,
                    value_raw: row.get(7)?,
                    unit_raw: row.get(8)?,
                    medium: row.get(9)?,
                    method: row.get(10)?,
                    technique: row.get(11)?,
                    page: row.get(12)?,
                    line_start: row.get(13)?,
                    line_end: row.get(14)?,
                    excerpt: row.get(15)?,
                    verify_status: row.get(16)?,
                    created_at: row.get(17)?,
                    values_json: row.get(18)?,
                    provenance: row.get(19)?,
                })
            })
            .optional()?;
        Ok(row)
    }

    /// 留存抽取时读到的页文本（按页的行数组 JSON），供「看原文」整页呈现。
    pub fn upsert_extraction_source(
        &self,
        run_id: &str,
        paper_source: &str,
        paper_id: &str,
        page: i64,
        text_json: &str,
    ) -> Result<()> {
        let clean_run = run_id.trim();
        if clean_run.is_empty() || paper_id.trim().is_empty() || page <= 0 {
            return Err(anyhow!("extraction source requires run id, paper id and page"));
        }
        self.conn.execute(
            "INSERT INTO extraction_sources (run_id, paper_source, paper_id, page, text_json)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT (run_id, paper_source, paper_id, page) DO UPDATE SET text_json = excluded.text_json",
            params![clean_run, paper_source.trim(), paper_id.trim(), page, text_json],
        )?;
        Ok(())
    }

    pub fn get_extraction_source(
        &self,
        run_id: &str,
        paper_source: &str,
        paper_id: &str,
        page: i64,
    ) -> Result<Option<String>> {
        if page <= 0 {
            return Ok(None);
        }
        self.conn
            .query_row(
                "SELECT text_json FROM extraction_sources
                 WHERE run_id = ?1 AND paper_source = ?2 AND paper_id = ?3 AND page = ?4",
                params![run_id.trim(), paper_source, paper_id, page],
                |row| row.get(0),
            )
            .optional()
            .map_err(Into::into)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestDir(std::path::PathBuf);
    impl TestDir {
        fn new() -> Self {
            let path =
                std::env::temp_dir().join(format!("orx-extractions-test-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn path(&self) -> &std::path::Path {
            &self.0
        }
    }
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn run_input(owner_key: &str, id: &str, query: &str) -> CreateExtractionRunInput {
        CreateExtractionRunInput {
            owner_key: owner_key.to_string(),
            id: id.to_string(),
            discover_history_id: "snap-1".to_string(),
            query: query.to_string(),
            columns_json: r#"[{"key":"value","label":"浓度"}]"#.to_string(),
            now: 1000,
        }
    }

    fn record(id: &str, run_id: &str, value: &str, verify: &str) -> NewExtractionRecord {
        NewExtractionRecord {
            id: id.to_string(),
            run_id: run_id.to_string(),
            paper_source: "openalex".to_string(),
            paper_id: "W123".to_string(),
            paper_title: "Microplastics in surface water".to_string(),
            sample: "S-3".to_string(),
            indicator: "微塑料浓度".to_string(),
            value_raw: value.to_string(),
            unit_raw: "MPs/L".to_string(),
            medium: "地表水".to_string(),
            method: String::new(),
            technique: String::new(),
            page: 2,
            line_start: 89,
            line_end: 89,
            excerpt: "S-3 Moon Light Swimming Pool 31°2′18″N 6".to_string(),
            verify_status: verify.to_string(),
            values_json: r#"{"sample":"S-3","value":"12","unit":"MPs/L"}"#.to_string(),
            provenance: "own".to_string(),
        }
    }

    #[test]
    fn ensure_extraction_project_is_idempotent() {
        let dir = TestDir::new();
        let store = Store::open_at(dir.path().to_path_buf()).unwrap();
        assert!(store
            .get_local_project(EXTRACTION_PROJECT_ID)
            .unwrap()
            .is_none());
        store.ensure_extraction_project().unwrap();
        let project = store
            .get_local_project(EXTRACTION_PROJECT_ID)
            .unwrap()
            .unwrap();
        assert_eq!(project.name, "论文证据表");
        store.ensure_extraction_project().unwrap();
        assert_eq!(
            store
                .list_local_projects()
                .unwrap()
                .iter()
                .filter(|p| p.id == EXTRACTION_PROJECT_ID)
                .count(),
            1
        );
    }

    #[test]
    fn run_lifecycle_and_owner_isolation() {
        let dir = TestDir::new();
        let store = Store::open_at(dir.path().to_path_buf()).unwrap();

        let created = store
            .create_extraction_run(&run_input("user-a", "r1", "微塑料浓度"))
            .unwrap();
        assert_eq!(created.status, EXTRACTION_RUN_STATUS_PENDING);
        assert_eq!(created.paper_count, 0);
        assert!(created.error.is_empty());

        // Unknown status is rejected.
        assert!(store
            .update_extraction_run_status("user-a", "r1", "bogus", "", 0, 2000)
            .is_err());

        assert!(store
            .update_extraction_run_status("user-a", "r1", EXTRACTION_RUN_STATUS_DONE, "", 20, 2000,)
            .unwrap());
        let loaded = store.get_extraction_run("user-a", "r1").unwrap().unwrap();
        assert_eq!(loaded.status, EXTRACTION_RUN_STATUS_DONE);
        assert_eq!(loaded.paper_count, 20);
        assert_eq!(loaded.created_at, 1000);
        assert_eq!(loaded.updated_at, 2000);

        store
            .create_extraction_run(&run_input("user-b", "r1", "other query"))
            .unwrap();
        assert_eq!(store.list_extraction_runs("user-a").unwrap().len(), 1);
        assert_eq!(store.list_extraction_runs("user-b").unwrap().len(), 1);
        assert!(store
            .get_extraction_run("user-a", "missing")
            .unwrap()
            .is_none());
    }

    #[test]
    fn records_insert_list_and_cascade_delete() {
        let dir = TestDir::new();
        let store = Store::open_at(dir.path().to_path_buf()).unwrap();
        store
            .create_extraction_run(&run_input("user-a", "r1", "微塑料浓度"))
            .unwrap();

        let inserted = store
            .insert_extraction_records(
                "user-a",
                "r1",
                &[
                    record("rec-1", "r1", "6", EXTRACTION_VERIFY_VERIFIED),
                    record("rec-2", "r1", "60", EXTRACTION_VERIFY_UNVERIFIED),
                ],
                3000,
            )
            .unwrap();
        assert_eq!(inserted, 2);

        let records = store.list_extraction_records("user-a", "r1").unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].value_raw, "6");
        assert_eq!(records[1].verify_status, EXTRACTION_VERIFY_UNVERIFIED);
        assert_eq!(records[0].page, 2);
        assert_eq!(records[0].line_start, 89);

        // Another owner's run id must not see user-a's records.
        assert!(store
            .list_extraction_records("user-b", "r1")
            .unwrap()
            .is_empty());

        // Delete cascades to records.
        assert!(store.delete_extraction_run("user-a", "r1").unwrap());
        assert!(store.get_extraction_run("user-a", "r1").unwrap().is_none());
        assert!(store
            .list_extraction_records("user-a", "r1")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn rejects_invalid_records_and_missing_run() {
        let dir = TestDir::new();
        let store = Store::open_at(dir.path().to_path_buf()).unwrap();
        store
            .create_extraction_run(&run_input("local", "r1", "微塑料浓度"))
            .unwrap();

        // Batch for a run that does not exist.
        assert!(store
            .insert_extraction_records("local", "nope", &[record("x", "nope", "1", "verified")], 1)
            .is_err());

        // Record pointing at a different run than the batch.
        let mut wrong_run = record("x", "other", "1", "verified");
        assert!(store
            .insert_extraction_records("local", "r1", &[wrong_run.clone()], 1)
            .is_err());

        // Empty value rejected：value 与泛化列值全空才算空行。
        wrong_run.run_id = "r1".to_string();
        wrong_run.value_raw = "  ".to_string();
        wrong_run.values_json = "{}".to_string();
        assert!(store
            .insert_extraction_records("local", "r1", &[wrong_run], 1)
            .is_err());

        // Unknown verify status rejected.
        let mut bad_status = record("x", "r1", "1", "maybe");
        bad_status.id = "rec-x".to_string();
        assert!(store
            .insert_extraction_records("local", "r1", &[bad_status], 1)
            .is_err());

        // Oversized excerpt rejected.
        let mut huge = record("y", "r1", "1", "verified");
        huge.excerpt = "x".repeat(MAX_EXCERPT_CHARS + 1);
        assert!(store
            .insert_extraction_records("local", "r1", &[huge], 1)
            .is_err());

        // Validation failures must not leave partial rows behind.
        assert!(store
            .list_extraction_records("local", "r1")
            .unwrap()
            .is_empty());
    }

    #[test]
    fn rejects_empty_run_fields() {
        let dir = TestDir::new();
        let store = Store::open_at(dir.path().to_path_buf()).unwrap();
        assert!(store
            .create_extraction_run(&run_input("local", "", "q"))
            .is_err());
        assert!(store
            .create_extraction_run(&run_input("local", "r1", "  "))
            .is_err());
        let mut no_columns = run_input("local", "r1", "q");
        no_columns.columns_json = " ".to_string();
        assert!(store.create_extraction_run(&no_columns).is_err());
    }
}
