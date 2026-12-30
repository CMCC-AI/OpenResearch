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

pub(crate) const EVIDENCE_BASIS_FULLTEXT: &str = "fulltext";
pub(crate) const EVIDENCE_BASIS_ABSTRACT: &str = "abstract";

pub(crate) const PAPER_STATE_PENDING: &str = "pending";
pub(crate) const PAPER_STATE_FULLTEXT: &str = "fulltext";
pub(crate) const PAPER_STATE_ABSTRACT: &str = "abstract";
pub(crate) const PAPER_STATE_NO_FULLTEXT: &str = "no_fulltext";
pub(crate) const PAPER_STATE_FAILED: &str = "failed";

const RUN_SELECT_COLS: &str =
    "id, discover_history_id, query, columns_json, status, error, paper_count, created_at, updated_at, papers_json";

const RECORD_SELECT_COLS: &str = "id, run_id, paper_source, paper_id, paper_title, sample, indicator, value_raw, unit_raw, medium, method, technique, page, line_start, line_end, excerpt, verify_status, created_at, values_json, provenance, evidence_basis, package_id, source_id";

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
    #[serde(default)]
    pub papers_json: String,
}

#[derive(Debug, Clone)]
pub struct CreateExtractionRunInput {
    pub owner_key: String,
    pub id: String,
    pub discover_history_id: String,
    pub query: String,
    pub columns_json: String,
    pub papers_json: String,
    pub now: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExtractionPaperState {
    pub paper_id: String,
    pub status: String,
    pub basis: String,
    pub detail: String,
}

#[derive(Debug, Clone)]
pub struct PaperPackageCache {
    pub package_id: String,
    pub source_id: String,
    pub pdf_url: String,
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
    #[serde(default)]
    pub evidence_basis: String,
    #[serde(default)]
    pub package_id: String,
    #[serde(default)]
    pub source_id: String,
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
    pub evidence_basis: String,
    pub package_id: String,
    pub source_id: String,
}

fn map_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<ExtractionRun> {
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
        papers_json: row.get(9)?,
    })
}

fn map_record(row: &rusqlite::Row<'_>) -> rusqlite::Result<ExtractionRecord> {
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
        evidence_basis: row.get(20)?,
        package_id: row.get(21)?,
        source_id: row.get(22)?,
    })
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
    add_column_if_missing(
        conn,
        "extraction_records",
        "values_json",
        "values_json TEXT NOT NULL DEFAULT ''",
    )?;
    add_column_if_missing(
        conn,
        "extraction_records",
        "provenance",
        "provenance TEXT NOT NULL DEFAULT ''",
    )?;
    add_column_if_missing(
        conn,
        "extraction_runs",
        "papers_json",
        "papers_json TEXT NOT NULL DEFAULT '[]'",
    )?;
    add_column_if_missing(
        conn,
        "extraction_records",
        "evidence_basis",
        "evidence_basis TEXT NOT NULL DEFAULT 'fulltext'",
    )?;
    add_column_if_missing(
        conn,
        "extraction_records",
        "package_id",
        "package_id TEXT NOT NULL DEFAULT ''",
    )?;
    add_column_if_missing(
        conn,
        "extraction_records",
        "source_id",
        "source_id TEXT NOT NULL DEFAULT ''",
    )?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS extraction_sources (
            run_id       TEXT NOT NULL,
            paper_source TEXT NOT NULL,
            paper_id     TEXT NOT NULL,
            page         INTEGER NOT NULL,
            text_json    TEXT NOT NULL,
            PRIMARY KEY (run_id, paper_source, paper_id, page)
        );
        CREATE TABLE IF NOT EXISTS paper_package_cache (
            paper_key   TEXT PRIMARY KEY,
            package_id  TEXT NOT NULL DEFAULT '',
            source_id   TEXT NOT NULL DEFAULT '',
            pdf_url     TEXT NOT NULL DEFAULT '',
            sha256      TEXT NOT NULL DEFAULT '',
            updated_at  INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS paper_page_cache (
            package_id TEXT NOT NULL,
            page       INTEGER NOT NULL,
            lines_json TEXT NOT NULL,
            PRIMARY KEY (package_id, page)
        );
        CREATE TABLE IF NOT EXISTS extraction_paper_states (
            run_id   TEXT NOT NULL,
            paper_id TEXT NOT NULL,
            status   TEXT NOT NULL,
            basis    TEXT NOT NULL DEFAULT '',
            detail   TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (run_id, paper_id)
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
    let exists = || {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
            params![table, column],
            |row| row.get::<_, bool>(0),
        )
    };
    if !exists()? {
        if let Err(err) = conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {ddl}"), []) {
            // Another Store can finish this migration between the check and ALTER.
            // Only accept a duplicate when the column is now visible on this connection.
            if !err.to_string().contains("duplicate column name:") || !exists()? {
                return Err(err.into());
            }
        }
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
        return Err(anyhow!(
            "Extraction record must carry at least one non-empty value"
        ));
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
                "论文清单原文缓存",
                EXTRACTION_PROJECT_ID,
                crate::store::data_dir()
                    .join("materials")
                    .display()
                    .to_string(),
                now,
            ],
        )?;
        self.conn.execute(
            "UPDATE local_projects SET name = '论文清单原文缓存' WHERE id = ?1 AND name = '论文证据表'",
            params![EXTRACTION_PROJECT_ID],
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
        // 允许传 "[]" 表示开跑后由 AI 自动定列再回填。
        let cols_ok = serde_json::from_str::<Vec<serde_json::Value>>(&input.columns_json).is_ok();
        if !cols_ok {
            return Err(anyhow!("Extraction run columns must be a JSON array"));
        }
        validate_run_status(EXTRACTION_RUN_STATUS_PENDING)?;
        let owner = normalize_owner_key(Some(&input.owner_key));
        let papers_json = if input.papers_json.trim().is_empty() {
            "[]"
        } else {
            input.papers_json.trim()
        };
        self.conn.execute(
            "INSERT INTO extraction_runs (
                owner_key, id, discover_history_id, query, columns_json,
                status, error, paper_count, created_at, updated_at, papers_json
             )
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, '', 0, ?7, ?7, ?8)",
            params![
                owner,
                id,
                input.discover_history_id.trim(),
                query,
                input.columns_json,
                EXTRACTION_RUN_STATUS_PENDING,
                input.now,
                papers_json,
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
            papers_json: papers_json.to_string(),
        })
    }

    pub fn update_extraction_run_columns(
        &self,
        owner_key: &str,
        id: &str,
        columns_json: &str,
        now: i64,
    ) -> Result<bool> {
        serde_json::from_str::<Vec<serde_json::Value>>(columns_json)
            .map_err(|e| anyhow!("columns_json must be a JSON array: {e}"))?;
        let owner = normalize_owner_key(Some(owner_key));
        let changed = self.conn.execute(
            "UPDATE extraction_runs SET columns_json = ?3, updated_at = ?4 WHERE owner_key = ?1 AND id = ?2",
            params![owner, id.trim(), columns_json, now],
        )?;
        Ok(changed > 0)
    }

    pub(crate) fn update_extraction_papers(
        &self,
        owner: &str,
        run_id: &str,
        hits: &[crate::client::LitHit],
    ) -> Result<bool> {
        Ok(self.conn.execute(
            "UPDATE extraction_runs SET papers_json=?3,updated_at=?4 WHERE owner_key=?1 AND id=?2",
            params![
                normalize_owner_key(Some(owner)),
                run_id,
                serde_json::to_string(hits)?,
                super::now_ms()
            ],
        )? > 0)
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
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {RUN_SELECT_COLS} FROM extraction_runs WHERE owner_key = ?1 ORDER BY updated_at DESC, id ASC"
        ))?;
        let rows = stmt.query_map([owner], map_run)?;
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
                &format!("SELECT {RUN_SELECT_COLS} FROM extraction_runs WHERE owner_key = ?1 AND id = ?2"),
                params![owner, clean_id],
                map_run,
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
        let owned: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM extraction_runs WHERE owner_key=?1 AND id=?2)",
            params![owner, clean_id],
            |r| r.get(0),
        )?;
        if !owned {
            return Ok(false);
        }
        tx.execute(
            "DELETE FROM extraction_records WHERE owner_key = ?1 AND run_id = ?2",
            params![owner, clean_id],
        )?;
        let shared: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM extraction_runs WHERE owner_key<>?1 AND id=?2)",
            params![owner, clean_id],
            |r| r.get(0),
        )?;
        if !shared {
            tx.execute(
                "DELETE FROM extraction_sources WHERE run_id = ?1",
                params![clean_id],
            )?;
            tx.execute(
                "DELETE FROM extraction_paper_states WHERE run_id = ?1",
                params![clean_id],
            )?;
        }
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
                    values_json, provenance, evidence_basis, package_id, source_id
                 )
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
                         ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24)",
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
                    if record.evidence_basis.trim().is_empty() {
                        EVIDENCE_BASIS_FULLTEXT
                    } else {
                        record.evidence_basis.trim()
                    },
                    record.package_id.trim(),
                    record.source_id.trim(),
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
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {RECORD_SELECT_COLS} FROM extraction_records WHERE owner_key = ?1 AND run_id = ?2 ORDER BY paper_id ASC, page ASC, line_start ASC, id ASC"
        ))?;
        let rows = stmt.query_map(params![owner, run_id.trim()], map_record)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub fn get_extraction_record(
        &self,
        owner_key: &str,
        run_id: &str,
        record_id: &str,
    ) -> Result<Option<ExtractionRecord>> {
        let owner = normalize_owner_key(Some(owner_key));
        self.conn
            .query_row(
                &format!("SELECT {RECORD_SELECT_COLS} FROM extraction_records WHERE owner_key = ?1 AND run_id = ?2 AND id = ?3"),
                params![owner, run_id.trim(), record_id.trim()],
                map_record,
            )
            .optional()
            .map_err(Into::into)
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
            return Err(anyhow!(
                "extraction source requires run id, paper id and page"
            ));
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

    /// 已下载并封存的 PDF 材料包缓存（package_id 非空才算有完整材料包）。
    pub fn get_paper_package_cache(&self, paper_key: &str) -> Result<Option<PaperPackageCache>> {
        self.conn
            .query_row(
                "SELECT package_id, source_id, pdf_url FROM paper_package_cache WHERE paper_key = ?1 AND package_id != ''",
                params![paper_key.trim()],
                |row| {
                    Ok(PaperPackageCache {
                        package_id: row.get(0)?,
                        source_id: row.get(1)?,
                        pdf_url: row.get(2)?,
                    })
                },
            )
            .optional()
            .map_err(Into::into)
    }

    pub(crate) fn expire_paper_links(&self, cutoff: i64) -> Result<()> {
        self.conn.execute(
            "DELETE FROM paper_package_cache WHERE package_id='' AND updated_at<=?1",
            [cutoff],
        )?;
        Ok(())
    }

    /// 只缓存解析出的 PDF 直链（如 Unpaywall 查到的），不覆盖已有材料包映射。
    pub fn get_paper_pdf_url_cache(&self, paper_key: &str) -> Result<Option<String>> {
        self.conn
            .query_row(
                "SELECT pdf_url FROM paper_package_cache WHERE paper_key = ?1 AND pdf_url != ''",
                params![paper_key.trim()],
                |row| row.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    #[cfg(test)]
    pub fn upsert_paper_package_cache(
        &self,
        paper_key: &str,
        package_id: &str,
        source_id: &str,
        pdf_url: &str,
        sha256: &str,
        now: i64,
    ) -> Result<()> {
        self.conn.execute(
            "INSERT INTO paper_package_cache (paper_key, package_id, source_id, pdf_url, sha256, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(paper_key) DO UPDATE SET
                package_id = excluded.package_id,
                source_id = excluded.source_id,
                pdf_url = CASE WHEN excluded.pdf_url != '' THEN excluded.pdf_url ELSE paper_package_cache.pdf_url END,
                sha256 = excluded.sha256,
                updated_at = excluded.updated_at",
            params![paper_key.trim(), package_id.trim(), source_id.trim(), pdf_url.trim(), sha256.trim(), now],
        )?;
        Ok(())
    }

    pub fn upsert_paper_pdf_url_cache(
        &self,
        paper_key: &str,
        pdf_url: &str,
        now: i64,
    ) -> Result<()> {
        self.conn.execute(
            "INSERT INTO paper_package_cache (paper_key, package_id, source_id, pdf_url, sha256, updated_at)
             VALUES (?1, '', '', ?2, '', ?3)
             ON CONFLICT(paper_key) DO UPDATE SET pdf_url = excluded.pdf_url, updated_at = excluded.updated_at",
            params![paper_key.trim(), pdf_url.trim(), now],
        )?;
        Ok(())
    }

    /// 按材料包缓存单页行文本。None = 未缓存；Some(空数组) = 已确认文档结束页。
    pub fn get_paper_page_lines(&self, package_id: &str, page: i64) -> Result<Option<Vec<String>>> {
        self.conn
            .query_row(
                "SELECT lines_json FROM paper_page_cache WHERE package_id = ?1 AND page = ?2",
                params![package_id.trim(), page],
                |row| {
                    let raw: String = row.get(0)?;
                    Ok(serde_json::from_str::<Vec<String>>(&raw).unwrap_or_default())
                },
            )
            .optional()
            .map_err(Into::into)
    }

    #[cfg(test)]
    pub fn upsert_paper_page_lines(
        &self,
        package_id: &str,
        page: i64,
        lines: &[String],
    ) -> Result<()> {
        let raw = serde_json::to_string(lines)?;
        self.conn.execute(
            "INSERT INTO paper_page_cache (package_id, page, lines_json) VALUES (?1, ?2, ?3)
             ON CONFLICT(package_id, page) DO UPDATE SET lines_json = excluded.lines_json",
            params![package_id.trim(), page, raw],
        )?;
        Ok(())
    }

    pub fn init_extraction_paper_states(&self, run_id: &str, paper_ids: &[String]) -> Result<()> {
        let tx = self.begin_immediate()?;
        for pid in paper_ids {
            tx.execute(
                "INSERT OR IGNORE INTO extraction_paper_states (run_id, paper_id, status, basis, detail)
                 VALUES (?1, ?2, ?3, '', '')",
                params![run_id.trim(), pid.trim(), PAPER_STATE_PENDING],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn set_extraction_paper_state(
        &self,
        run_id: &str,
        paper_id: &str,
        status: &str,
        basis: &str,
        detail: &str,
    ) -> Result<()> {
        self.conn.execute(
            "INSERT INTO extraction_paper_states (run_id, paper_id, status, basis, detail)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(run_id, paper_id) DO UPDATE SET status = excluded.status, basis = excluded.basis, detail = excluded.detail",
            params![run_id.trim(), paper_id.trim(), status, basis, detail.trim()],
        )?;
        Ok(())
    }

    pub fn list_extraction_paper_states(&self, run_id: &str) -> Result<Vec<ExtractionPaperState>> {
        let mut stmt = self.conn.prepare(
            "SELECT paper_id, status, basis, detail FROM extraction_paper_states WHERE run_id = ?1 ORDER BY paper_id ASC",
        )?;
        let rows = stmt.query_map(params![run_id.trim()], |row| {
            Ok(ExtractionPaperState {
                paper_id: row.get(0)?,
                status: row.get(1)?,
                basis: row.get(2)?,
                detail: row.get(3)?,
            })
        })?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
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
            papers_json:
                r#"[{"id":"W123","source":"openalex","title":"Microplastics in surface water"}]"#
                    .to_string(),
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
            evidence_basis: EVIDENCE_BASIS_FULLTEXT.to_string(),
            package_id: "pkg-1".to_string(),
            source_id: "SRC-1".to_string(),
        }
    }

    #[tokio::test]
    async fn independent_xml_evidence_survives_without_fulltext_cache() {
        use crate::local::{
            extraction::{extract_paper_text, PageLines},
            paper_cache::Text,
        };
        let dir = TestDir::new();
        let store = Store::open_at(dir.path().to_path_buf()).unwrap();
        let mut input = run_input("reader", "xml-run", "浓度与方法");
        input.columns_json =
            r#"[{"key":"value","label":"浓度"},{"key":"method","label":"采样方法"}]"#.into();
        store.create_extraction_run(&input).unwrap();
        let hit = crate::local::extraction::parse_snapshot_hits(&format!(
            r#"{{"papers":{}}}"#,
            input.papers_json
        ))
        .unwrap()
        .remove(0);
        let document = Text {
            basis: "xml".into(),
            source_id: "PMC123:sha256:example".into(),
            package_id: String::new(),
            pages: [
                "Sampling with manta trawl.",
                "Measured 18 items/L.",
                "Uncited paragraph.",
            ]
            .iter()
            .enumerate()
            .map(|(i, s)| PageLines {
                page: i as i64 + 1,
                lines: vec![s.to_string()],
            })
            .collect(),
        };
        let complete = |prompt: String| async move {
            if prompt.starts_with("研究问题：") {
                Ok(r#"[{"values":{"method":"manta trawl"},"page":1}]"#.to_string())
            } else if prompt.starts_with("研究诉求：") {
                Ok(r#"[{"values":{"value":"18","unit":"items/L"},"page":2}]"#.to_string())
            } else {
                Ok("[]".to_string())
            }
        };
        let records = extract_paper_text(
            &store,
            "xml-run",
            &hit,
            &document,
            &input.query,
            &input.columns_json,
            &complete,
        )
        .await
        .unwrap();
        drop(document);
        assert_eq!(records.len(), 2);
        assert!(records
            .iter()
            .all(|r| r.evidence_basis == "xml" && r.verify_status == "verified"));
        store
            .insert_extraction_records("reader", "xml-run", &records, 2000)
            .unwrap();
        let source = |p| {
            store
                .get_extraction_source("xml-run", "openalex", "W123", p)
                .unwrap()
        };
        assert!(source(1).unwrap().contains("manta trawl"));
        assert!(source(2).unwrap().contains("18 items/L"));
        assert!(source(3).is_none());
        assert!(!store.delete_extraction_run("other", "xml-run").unwrap());
        assert!(source(1).is_some());
        assert!(store.delete_extraction_run("reader", "xml-run").unwrap());
        assert!(source(1).is_none());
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
        assert_eq!(project.name, "论文清单原文缓存");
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

    #[test]
    fn auto_derive_columns_and_paper_caches_work() {
        let dir = TestDir::new();
        let store = Store::open_at(dir.path().to_path_buf()).unwrap();
        store.ensure_extraction_project().unwrap();
        let mut input = run_input("local", "auto-1", "rsi 参数");
        input.columns_json = "[]".to_string();
        input.discover_history_id = String::new();
        store.create_extraction_run(&input).unwrap();
        assert!(store
            .update_extraction_run_columns(
                "local",
                "auto-1",
                r#"[{"key":"value","label":"周期"}]"#,
                2000
            )
            .unwrap());
        let run = store
            .get_extraction_run("local", "auto-1")
            .unwrap()
            .unwrap();
        assert!(run.columns_json.contains("周期"));
        assert!(run.papers_json.contains("W123"));

        store
            .upsert_paper_pdf_url_cache("doi:10.1/x", "https://example.org/a.pdf", 100)
            .unwrap();
        assert_eq!(
            store
                .get_paper_pdf_url_cache("doi:10.1/x")
                .unwrap()
                .as_deref(),
            Some("https://example.org/a.pdf")
        );
        assert!(store
            .get_paper_package_cache("doi:10.1/x")
            .unwrap()
            .is_none());
        store
            .upsert_paper_package_cache(
                "doi:10.1/x",
                "pkg-9",
                "SRC-2",
                "https://example.org/a.pdf",
                "ab",
                200,
            )
            .unwrap();
        let cached = store
            .get_paper_package_cache("doi:10.1/x")
            .unwrap()
            .unwrap();
        assert_eq!(cached.package_id, "pkg-9");
        assert_eq!(cached.pdf_url, "https://example.org/a.pdf");

        // 空页缓存用于标记文档结束：Some([]) 与 None 区分。
        assert!(store.get_paper_page_lines("pkg-9", 3).unwrap().is_none());
        store.upsert_paper_page_lines("pkg-9", 3, &[]).unwrap();
        assert_eq!(
            store.get_paper_page_lines("pkg-9", 3).unwrap(),
            Some(Vec::new())
        );

        store
            .init_extraction_paper_states("auto-1", &["W123".to_string(), "W456".to_string()])
            .unwrap();
        store
            .set_extraction_paper_state(
                "auto-1",
                "W123",
                PAPER_STATE_ABSTRACT,
                EVIDENCE_BASIS_ABSTRACT,
                "仅摘要",
            )
            .unwrap();
        let states = store.list_extraction_paper_states("auto-1").unwrap();
        assert_eq!(states.len(), 2);
        let abs = states.iter().find(|s| s.paper_id == "W123").unwrap();
        assert_eq!(abs.status, PAPER_STATE_ABSTRACT);
        assert_eq!(abs.basis, EVIDENCE_BASIS_ABSTRACT);

        // 记录带证据来源与包归属落库并可读回。
        let mut r = record("rec-a", "auto-1", "12", EXTRACTION_VERIFY_VERIFIED);
        r.evidence_basis = EVIDENCE_BASIS_ABSTRACT.to_string();
        r.page = 0;
        r.line_start = 0;
        r.line_end = 0;
        store
            .insert_extraction_records("local", "auto-1", &[r], 3000)
            .unwrap();
        let got = store.list_extraction_records("local", "auto-1").unwrap();
        assert_eq!(got[0].evidence_basis, EVIDENCE_BASIS_ABSTRACT);
        assert_eq!(got[0].package_id, "pkg-1");
        assert_eq!(got[0].source_id, "SRC-1");

        store.delete_extraction_run("local", "auto-1").unwrap();
        assert!(store
            .list_extraction_paper_states("auto-1")
            .unwrap()
            .is_empty());
    }
}
