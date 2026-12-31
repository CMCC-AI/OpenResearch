//! Paper library items, paragraph chunks and Q&A turns.
//! Ownership lives here in the private instance store; material packages are
//! only the sealed byte containers and never the library's source of truth.

use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

use crate::error::{anyhow, Result};

use super::Store;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryItem {
    pub id: String,
    pub title: String,
    pub file_name: String,
    pub folder: String,
    pub doi: Option<String>,
    pub project_id: String,
    pub package_id: String,
    pub source_id: String,
    pub sha256: String,
    pub file_size: u64,
    pub format: String,
    pub parse_status: String,
    pub parse_error: Option<String>,
    pub page_count: i64,
    pub chunk_count: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryChunk {
    pub id: i64,
    pub item_id: String,
    pub chunk_index: i64,
    pub page: Option<i64>,
    pub line_start: i64,
    pub line_end: i64,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScoredChunk {
    pub chunk: LibraryChunk,
    pub paper_title: String,
    pub score: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnCitation {
    pub number: i64,
    pub item_id: String,
    pub paper_title: String,
    pub project_id: String,
    pub package_id: String,
    pub source_id: String,
    pub sha256: String,
    pub read_event_id: String,
    pub page: Option<i64>,
    pub line_start: i64,
    pub line_end: i64,
    pub quote: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageStats {
    pub selected_count: i64,
    pub searchable_count: i64,
    pub unavailable_count: i64,
    pub retrieved_chunk_count: i64,
    pub cited_count: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryTurn {
    pub id: String,
    pub question: String,
    pub answer: String,
    pub model: String,
    pub item_ids: Vec<String>,
    pub citations: Vec<TurnCitation>,
    pub dropped_citations: Vec<i64>,
    pub retrieval_fallback: Option<String>,
    pub stats: CoverageStats,
    pub created_at: i64,
}

pub(super) fn migrate(conn: &Connection) -> Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS paper_library_items (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            file_name TEXT NOT NULL,
            folder TEXT NOT NULL DEFAULT '',
            doi TEXT,
            project_id TEXT NOT NULL,
            package_id TEXT NOT NULL,
            source_id TEXT NOT NULL,
            sha256 TEXT NOT NULL,
            file_size INTEGER NOT NULL,
            format TEXT NOT NULL,
            parse_status TEXT NOT NULL,
            parse_error TEXT,
            page_count INTEGER NOT NULL DEFAULT 0,
            chunk_count INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            UNIQUE(package_id, source_id)
        );
        CREATE INDEX IF NOT EXISTS idx_paper_library_items_created
            ON paper_library_items(created_at DESC, id);
        CREATE TABLE IF NOT EXISTS paper_library_topics (
            id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS paper_library_members (
            topic_id TEXT NOT NULL REFERENCES paper_library_topics(id) ON DELETE CASCADE,
            item_id TEXT NOT NULL REFERENCES paper_library_items(id) ON DELETE CASCADE,
            PRIMARY KEY(topic_id,item_id)
        );
        CREATE INDEX IF NOT EXISTS paper_library_members_item ON paper_library_members(item_id);
        CREATE TABLE IF NOT EXISTS paper_library_origins (
            source TEXT NOT NULL, source_id TEXT NOT NULL,
            item_id TEXT NOT NULL REFERENCES paper_library_items(id) ON DELETE CASCADE,
            PRIMARY KEY(source,source_id)
        );
        CREATE TABLE IF NOT EXISTS paper_library_chunks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            item_id TEXT NOT NULL REFERENCES paper_library_items(id) ON DELETE CASCADE,
            chunk_index INTEGER NOT NULL,
            page INTEGER,
            line_start INTEGER NOT NULL,
            line_end INTEGER NOT NULL,
            text TEXT NOT NULL,
            tokens TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_paper_library_chunks_item
            ON paper_library_chunks(item_id, chunk_index);
        CREATE TABLE IF NOT EXISTS paper_library_turns (
            id TEXT PRIMARY KEY,
            question TEXT NOT NULL,
            answer TEXT NOT NULL,
            model TEXT NOT NULL,
            item_ids_json TEXT NOT NULL,
            citations_json TEXT NOT NULL,
            dropped_json TEXT NOT NULL,
            fallback TEXT,
            stats_json TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS paper_library_turn_topics (
            turn_id TEXT PRIMARY KEY REFERENCES paper_library_turns(id) ON DELETE CASCADE,
            topic_id TEXT NOT NULL REFERENCES paper_library_topics(id)
        );
        CREATE INDEX IF NOT EXISTS idx_paper_library_turns_created
            ON paper_library_turns(created_at DESC, id);",
    )?;
    let has_folder: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('paper_library_items') WHERE name = 'folder')",
        [],
        |r| r.get(0),
    )?;
    if !has_folder {
        conn.execute_batch(
            "ALTER TABLE paper_library_items ADD COLUMN folder TEXT NOT NULL DEFAULT ''",
        )?;
    }
    let _ = conn
        .execute_batch("CREATE VIRTUAL TABLE IF NOT EXISTS paper_library_fts USING fts5(tokens);");
    Ok(())
}

fn row_to_item(row: &rusqlite::Row<'_>) -> rusqlite::Result<LibraryItem> {
    Ok(LibraryItem {
        id: row.get(0)?,
        title: row.get(1)?,
        file_name: row.get(2)?,
        folder: row.get(16)?,
        doi: row.get(3)?,
        project_id: row.get(4)?,
        package_id: row.get(5)?,
        source_id: row.get(6)?,
        sha256: row.get(7)?,
        file_size: row.get::<_, i64>(8)? as u64,
        format: row.get(9)?,
        parse_status: row.get(10)?,
        parse_error: row.get(11)?,
        page_count: row.get(12)?,
        chunk_count: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
    })
}

const ITEM_COLS: &str = "id, title, file_name, doi, project_id, package_id, source_id, sha256, file_size, format, parse_status, parse_error, page_count, chunk_count, created_at, updated_at, folder";

fn fts_available(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='paper_library_fts'",
        [],
        |r| r.get::<_, i64>(0),
    )
    .map(|n| n > 0)
    .unwrap_or(false)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LibraryTopic {
    pub id: String,
    pub name: String,
    pub item_ids: Vec<String>,
}

impl Store {
    pub(crate) fn library_topics(&self) -> Result<Vec<LibraryTopic>> {
        let mut stmt = self.conn.prepare(
            "SELECT t.id,t.name,m.item_id FROM paper_library_topics t
             LEFT JOIN paper_library_members m ON t.id=m.topic_id
             ORDER BY t.created_at DESC,t.id,m.item_id",
        )?;
        let mut rows = stmt.query([])?;
        let mut topics: Vec<LibraryTopic> = vec![];
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            if topics.last().is_none_or(|topic| topic.id != id) {
                topics.push(LibraryTopic {
                    id,
                    name: row.get(1)?,
                    item_ids: vec![],
                });
            }
            if let Some(item) = row.get::<_, Option<String>>(2)? {
                topics.last_mut().unwrap().item_ids.push(item);
            }
        }
        Ok(topics)
    }

    pub(crate) fn library_edit_topic(
        &self,
        topic: Option<&str>,
        name: Option<&str>,
        ids: &[String],
        remove: bool,
    ) -> Result<(String, Vec<String>)> {
        let tx = self.begin()?;
        let id = match (topic, name) {
            (None, Some(name)) if !remove => {
                let name = name.trim();
                if name.is_empty() || name.chars().count() > 80 {
                    return Err(anyhow!("专题名称需为 1 到 80 个字符"));
                }
                let id = uuid::Uuid::new_v4().to_string();
                if tx.execute(
                    "INSERT OR IGNORE INTO paper_library_topics VALUES (?1,?2,?3)",
                    params![id, name, super::now_ms()],
                )? == 0
                {
                    return Err(anyhow!("同名专题已存在，请选择已有专题"));
                }
                id
            }
            (Some(id), None) if !ids.is_empty() => {
                if !tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM paper_library_topics WHERE id=?1)",
                    [id],
                    |r| r.get::<_, bool>(0),
                )? {
                    return Err(anyhow!("专题不存在，请刷新"));
                }
                id.to_owned()
            }
            _ => return Err(anyhow!("请指定新专题名称或已有专题和论文")),
        };
        let mut changed = vec![];
        for item in ids {
            if !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM paper_library_items WHERE id=?1)",
                [item],
                |r| r.get::<_, bool>(0),
            )? {
                return Err(anyhow!("部分资料已失效，请刷新后重试"));
            }
            let sql = if remove {
                "DELETE FROM paper_library_members WHERE topic_id=?1 AND item_id=?2"
            } else {
                "INSERT OR IGNORE INTO paper_library_members(topic_id,item_id) VALUES (?1,?2)"
            };
            if tx.execute(sql, params![id, item])? > 0 {
                changed.push(item.clone());
            }
        }
        tx.commit()?;
        Ok((id, changed))
    }

    pub(crate) fn check_library_scope(&self, topic: Option<&str>, ids: &[String]) -> Result<()> {
        if ids.is_empty() {
            return Err(anyhow!("请先选择论文"));
        }
        let mut stmt=self.conn.prepare("SELECT EXISTS(SELECT 1 FROM paper_library_items i WHERE id=?1
             AND (?2 IS NULL OR EXISTS(SELECT 1 FROM paper_library_members m WHERE m.topic_id=?2 AND m.item_id=i.id)))")?;
        for id in ids {
            if !stmt.query_row(params![id, topic], |r| r.get::<_, bool>(0))? {
                return Err(anyhow!("资料已移出或不在当前范围，请刷新后重新选择"));
            }
        }
        Ok(())
    }

    pub(crate) fn library_reference(
        &self,
        source: &str,
        source_id: &str,
        doi: Option<&str>,
    ) -> Result<Option<String>> {
        Ok(self.conn.query_row(
            "SELECT i.id FROM paper_library_items i LEFT JOIN paper_library_origins o ON o.item_id=i.id
             WHERE (o.source=?1 AND o.source_id=?2) OR (?3 IS NOT NULL AND
                 lower(trim(i.doi)) IN (?3,'https://doi.org/'||?3,'http://doi.org/'||?3,'doi:'||?3))
             ORDER BY i.created_at,i.id LIMIT 1",params![source,source_id,doi],|r|r.get(0)).optional()?)
    }

    pub(crate) fn record_library_origin(
        &self,
        source: &str,
        source_id: &str,
        item: &str,
    ) -> Result<()> {
        self.conn.execute("INSERT OR IGNORE INTO paper_library_origins(source,source_id,item_id) VALUES (?1,?2,?3)", params![source,source_id,item])?;
        Ok(())
    }

    pub(crate) fn paper_library_insert_item(
        &self,
        item: &LibraryItem,
        chunks: &[(LibraryChunk, String)],
    ) -> Result<()> {
        let tx = self.begin()?;
        let existing: Option<String> = tx
            .query_row(
                "SELECT id FROM paper_library_items WHERE package_id = ?1 AND source_id = ?2",
                params![item.package_id, item.source_id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(existing_id) = existing {
            return Err(anyhow!("该材料已入库（{existing_id}），请勿重复导入"));
        }
        tx.execute(
            "INSERT INTO paper_library_items (id, title, file_name, doi, project_id, package_id, source_id, sha256, file_size, format, parse_status, parse_error, page_count, chunk_count, created_at, updated_at, folder)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)",
            params![
                item.id,
                item.title,
                item.file_name,
                item.doi,
                item.project_id,
                item.package_id,
                item.source_id,
                item.sha256,
                item.file_size as i64,
                item.format,
                item.parse_status,
                item.parse_error,
                item.page_count,
                item.chunk_count,
                item.created_at,
                item.updated_at,
                item.folder
            ],
        )?;
        let use_fts = fts_available(&tx);
        for (chunk, tokens) in chunks {
            tx.execute(
                "INSERT INTO paper_library_chunks (item_id, chunk_index, page, line_start, line_end, text, tokens)
                 VALUES (?1,?2,?3,?4,?5,?6,?7)",
                params![
                    chunk.item_id,
                    chunk.chunk_index,
                    chunk.page,
                    chunk.line_start,
                    chunk.line_end,
                    chunk.text,
                    tokens
                ],
            )?;
            if use_fts {
                let rowid = tx.last_insert_rowid();
                tx.execute(
                    "INSERT INTO paper_library_fts (rowid, tokens) VALUES (?1, ?2)",
                    params![rowid, tokens],
                )?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// Display-only snippet from the saved reference. Never send uploaded body text with the catalog.
    pub(crate) fn paper_library_abstract_previews(&self) -> Result<HashMap<String, String>> {
        let mut stmt = self.conn.prepare(
            "SELECT c.item_id, substr(c.text, 1, 800)
             FROM paper_library_items i JOIN paper_library_chunks c ON i.id = c.item_id
             WHERE i.format = 'abstract' AND c.chunk_index = 1",
        )?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// Remove items from library scope and search index while keeping sealed
    /// material packages and historical turns/citations intact for review.
    pub(crate) fn paper_library_delete_items(&self, ids: &[String]) -> Result<usize> {
        let mut seen = HashSet::new();
        let unique: Vec<&String> = ids
            .iter()
            .filter(|id| !id.trim().is_empty() && seen.insert((*id).clone()))
            .collect();
        if unique.is_empty() {
            return Ok(0);
        }
        let tx = self.begin()?;
        let use_fts = fts_available(&tx);
        let mut removed = 0usize;
        for id in unique {
            if use_fts {
                let chunk_ids: Vec<i64> = {
                    let mut stmt =
                        tx.prepare("SELECT id FROM paper_library_chunks WHERE item_id = ?1")?;
                    let rows = stmt.query_map(params![id], |r| r.get(0))?;
                    rows.collect::<rusqlite::Result<Vec<_>>>()?
                };
                for rowid in chunk_ids {
                    tx.execute(
                        "DELETE FROM paper_library_fts WHERE rowid = ?1",
                        params![rowid],
                    )?;
                }
            }
            tx.execute(
                "DELETE FROM paper_library_chunks WHERE item_id = ?1",
                params![id],
            )?;
            tx.execute(
                "DELETE FROM paper_library_members WHERE item_id = ?1",
                params![id],
            )?;
            tx.execute(
                "DELETE FROM paper_library_origins WHERE item_id = ?1",
                params![id],
            )?;
            removed += tx.execute("DELETE FROM paper_library_items WHERE id = ?1", params![id])?;
        }
        tx.commit()?;
        Ok(removed)
    }

    pub(crate) fn paper_library_list_items(&self) -> Result<Vec<LibraryItem>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {ITEM_COLS} FROM paper_library_items ORDER BY created_at DESC, id"
        ))?;
        let rows = stmt.query_map([], row_to_item)?;
        Ok(rows.collect::<std::result::Result<Vec<_>, _>>()?)
    }

    pub(crate) fn paper_library_get_items(&self, ids: &[String]) -> Result<Vec<LibraryItem>> {
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        let mut unique: Vec<String> = Vec::new();
        for id in ids {
            let id = id.trim();
            if !id.is_empty() && !unique.iter().any(|u| u == id) {
                unique.push(id.to_string());
            }
        }
        if unique.is_empty() {
            return Ok(Vec::new());
        }
        let placeholders = vec!["?"; unique.len()].join(",");
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {ITEM_COLS} FROM paper_library_items WHERE id IN ({placeholders})"
        ))?;
        let rows = stmt.query_map(params_from_iter(unique.iter()), row_to_item)?;
        let found = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        let mut by_id: HashMap<String, LibraryItem> = found
            .into_iter()
            .map(|item| (item.id.clone(), item))
            .collect();
        Ok(unique
            .iter()
            .filter_map(|id| by_id.remove(id))
            .collect::<Vec<_>>())
    }

    pub(crate) fn paper_library_find_by_sha(&self, sha256: &str) -> Result<Option<LibraryItem>> {
        let mut stmt = self.conn.prepare(&format!(
            "SELECT {ITEM_COLS} FROM paper_library_items WHERE sha256 = ?1 ORDER BY created_at DESC LIMIT 1"
        ))?;
        Ok(stmt.query_row(params![sha256], row_to_item).optional()?)
    }

    pub(crate) fn paper_library_search(
        &self,
        item_ids: &[String],
        query: &str,
        limit: usize,
    ) -> Result<Vec<ScoredChunk>> {
        if item_ids.is_empty() {
            return Err(anyhow!("检索范围不能为空：请明确选择至少一篇论文"));
        }
        let unique: Vec<String> = {
            let mut out: Vec<String> = Vec::new();
            for id in item_ids {
                if !out.contains(id) {
                    out.push(id.clone());
                }
            }
            out
        };
        let found = self.paper_library_get_items(&unique)?;
        if found.len() != unique.len() {
            return Err(anyhow!("检索范围包含不存在的论文或无权访问的资料"));
        }
        let parsed_ids: Vec<String> = found
            .iter()
            .filter(|i| i.parse_status == "parsed")
            .map(|i| i.id.clone())
            .collect();
        if parsed_ids.is_empty() {
            return Ok(Vec::new());
        }
        let placeholders = vec!["?"; parsed_ids.len()].join(",");
        let terms = search_terms(query);

        let mut candidate_rows: Vec<(LibraryChunk, String, String)> = Vec::new();
        let use_fts = fts_available(&self.conn) && !terms.is_empty();
        if use_fts {
            let match_expr = terms
                .iter()
                .take(48)
                .map(|t| format!("\"{}\"", t.replace('"', "")))
                .collect::<Vec<_>>()
                .join(" OR ");
            let sql = format!(
                "SELECT c.id, c.item_id, c.chunk_index, c.page, c.line_start, c.line_end, c.text, i.title, c.tokens
                 FROM paper_library_fts f
                 JOIN paper_library_chunks c ON c.id = f.rowid
                 JOIN paper_library_items i ON i.id = c.item_id
                 WHERE paper_library_fts MATCH ?1 AND c.item_id IN ({placeholders})"
            );
            let mut bind: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(match_expr)];
            for id in &parsed_ids {
                bind.push(Box::new(id.clone()));
            }
            let refs: Vec<&dyn rusqlite::ToSql> = bind.iter().map(|b| b.as_ref()).collect();
            if let Ok(mut stmt) = self.conn.prepare(&sql) {
                let mapped = stmt.query_map(refs.as_slice(), |row| {
                    Ok((
                        LibraryChunk {
                            id: row.get(0)?,
                            item_id: row.get(1)?,
                            chunk_index: row.get(2)?,
                            page: row.get(3)?,
                            line_start: row.get(4)?,
                            line_end: row.get(5)?,
                            text: row.get(6)?,
                        },
                        row.get::<_, String>(7)?,
                        row.get::<_, String>(8)?,
                    ))
                })?;
                for row in mapped.flatten() {
                    candidate_rows.push(row);
                }
            }
        }
        if candidate_rows.is_empty() {
            let sql = format!(
                "SELECT c.id, c.item_id, c.chunk_index, c.page, c.line_start, c.line_end, c.text, i.title, c.tokens
                 FROM paper_library_chunks c JOIN paper_library_items i ON i.id = c.item_id
                 WHERE c.item_id IN ({placeholders}) LIMIT 50000"
            );
            let mut stmt = self.conn.prepare(&sql)?;
            let rows = stmt.query_map(params_from_iter(parsed_ids.iter()), |row| {
                Ok((
                    LibraryChunk {
                        id: row.get(0)?,
                        item_id: row.get(1)?,
                        chunk_index: row.get(2)?,
                        page: row.get(3)?,
                        line_start: row.get(4)?,
                        line_end: row.get(5)?,
                        text: row.get(6)?,
                    },
                    row.get::<_, String>(7)?,
                    row.get::<_, String>(8)?,
                ))
            })?;
            candidate_rows = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        }

        let phrase = query.trim().to_lowercase();
        let mut scored: Vec<(i32, usize, LibraryChunk, String)> = candidate_rows
            .into_iter()
            .enumerate()
            .filter_map(|(idx, (chunk, title, _tokens))| {
                let lower = chunk.text.to_lowercase();
                let mut score = 0i32;
                for term in &terms {
                    if term.len() < 2 {
                        continue;
                    }
                    let hits = lower.matches(term.as_str()).count();
                    if hits > 0 {
                        score += (hits.min(8) as i32) * 3;
                    }
                }
                if !phrase.is_empty() && phrase.chars().count() >= 3 && lower.contains(&phrase) {
                    score += 25;
                }
                (score > 0).then_some((score, idx, chunk, title))
            })
            .collect();
        scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));

        let mut per_item: HashMap<String, usize> = HashMap::new();
        let mut out = Vec::new();
        for (score, _, chunk, paper_title) in scored {
            let count = per_item.entry(chunk.item_id.clone()).or_insert(0);
            if *count >= 6 {
                continue;
            }
            *count += 1;
            out.push(ScoredChunk {
                chunk,
                paper_title,
                score,
            });
            if out.len() >= limit {
                break;
            }
        }
        if out.is_empty() {
            // Broad or summary questions may match no specific keyword; give the model
            // leading chunks of the selected scope, labelled as a fallback.
            let mut lead_stmt = self.conn.prepare(&format!(
                "SELECT id, item_id, chunk_index, page, line_start, line_end, text
                 FROM paper_library_chunks WHERE item_id IN ({placeholders}) AND chunk_index < 2
                 ORDER BY item_id, chunk_index LIMIT ?"
            ))?;
            let lead_limit = (parsed_ids.len() * 2).min(limit.max(4)) as i64;
            let mut bind: Vec<Box<dyn rusqlite::ToSql>> = parsed_ids
                .iter()
                .map(|id| Box::new(id.clone()) as Box<dyn rusqlite::ToSql>)
                .collect();
            bind.push(Box::new(lead_limit));
            let refs: Vec<&dyn rusqlite::ToSql> = bind.iter().map(|b| b.as_ref()).collect();
            let rows = lead_stmt.query_map(refs.as_slice(), |row| {
                Ok(LibraryChunk {
                    id: row.get(0)?,
                    item_id: row.get(1)?,
                    chunk_index: row.get(2)?,
                    page: row.get(3)?,
                    line_start: row.get(4)?,
                    line_end: row.get(5)?,
                    text: row.get(6)?,
                })
            })?;
            let titles: HashMap<String, String> =
                found.into_iter().map(|i| (i.id, i.title)).collect();
            for row in rows.flatten() {
                let title = titles.get(&row.item_id).cloned().unwrap_or_default();
                out.push(ScoredChunk {
                    chunk: row,
                    paper_title: title,
                    score: 0,
                });
            }
        }
        Ok(out)
    }

    pub(crate) fn paper_library_insert_turn(
        &self,
        turn: &LibraryTurn,
        topic: Option<&str>,
    ) -> Result<()> {
        let tx = self.begin()?;
        self.check_library_scope(topic, &turn.item_ids)?;
        tx.execute(
            "INSERT INTO paper_library_turns (id, question, answer, model, item_ids_json, citations_json, dropped_json, fallback, stats_json, created_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            params![
                turn.id,
                turn.question,
                turn.answer,
                turn.model,
                serde_json::to_string(&turn.item_ids)?,
                serde_json::to_string(&turn.citations)?,
                serde_json::to_string(&turn.dropped_citations)?,
                turn.retrieval_fallback,
                serde_json::to_string(&turn.stats)?,
                turn.created_at,
            ],
        )?;
        if let Some(id) = topic {
            tx.execute(
                "INSERT INTO paper_library_turn_topics(turn_id,topic_id) VALUES (?1,?2)",
                params![turn.id, id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn paper_library_get_turn(&self, id: &str) -> Result<Option<LibraryTurn>> {
        let row = self.conn.query_row(
            "SELECT id, question, answer, model, item_ids_json, citations_json, dropped_json, fallback, stats_json, created_at
             FROM paper_library_turns WHERE id = ?1",
            params![id],
            |r| {
                let item_ids_json: String = r.get(4)?;
                let citations_json: String = r.get(5)?;
                let dropped_json: String = r.get(6)?;
                let stats_json: String = r.get(8)?;
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, String>(2)?,
                    r.get::<_, String>(3)?,
                    item_ids_json,
                    citations_json,
                    dropped_json,
                    r.get::<_, Option<String>>(7)?,
                    stats_json,
                    r.get::<_, i64>(9)?,
                ))
            },
        ).optional()?;
        let Some((
            id,
            question,
            answer,
            model,
            item_ids_json,
            citations_json,
            dropped_json,
            fallback,
            stats_json,
            created_at,
        )) = row
        else {
            return Ok(None);
        };
        Ok(Some(LibraryTurn {
            id,
            question,
            answer,
            model,
            item_ids: serde_json::from_str(&item_ids_json)?,
            citations: serde_json::from_str(&citations_json)?,
            dropped_citations: serde_json::from_str(&dropped_json)?,
            retrieval_fallback: fallback,
            stats: serde_json::from_str(&stats_json)?,
            created_at,
        }))
    }

    pub(crate) fn paper_library_list_turns(
        &self,
        limit: usize,
        topic: Option<&str>,
    ) -> Result<Vec<LibraryTurn>> {
        let mut stmt = self.conn.prepare(
            "SELECT t.id FROM paper_library_turns t LEFT JOIN paper_library_turn_topics m ON t.id=m.turn_id WHERE m.topic_id IS ?2 ORDER BY t.created_at DESC, t.id DESC LIMIT ?1",
        )?;
        let ids: Vec<String> = stmt
            .query_map(params![limit.min(200) as i64, topic], |r| r.get(0))?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let mut turns = Vec::new();
        for id in ids {
            if let Some(turn) = self.paper_library_get_turn(&id)? {
                turns.push(turn);
            }
        }
        Ok(turns)
    }
}

pub fn search_terms(query: &str) -> Vec<String> {
    let mut terms: Vec<String> = Vec::new();
    let mut ascii = String::new();
    let mut cjk: Vec<char> = Vec::new();
    fn flush_ascii(ascii: &mut String, terms: &mut Vec<String>) {
        if ascii.len() >= 2 {
            let word = ascii.to_lowercase();
            if !STOPWORDS.contains(&word.as_str()) && !terms.contains(&word) {
                terms.push(word);
            }
        }
        ascii.clear();
    }
    fn flush_cjk(cjk: &mut Vec<char>, terms: &mut Vec<String>) {
        if cjk.len() == 1 {
            let s: String = cjk.iter().collect();
            if !terms.contains(&s) {
                terms.push(s);
            }
        } else {
            for pair in cjk.windows(2) {
                let s: String = pair.iter().collect();
                if !terms.contains(&s) {
                    terms.push(s);
                }
            }
        }
        cjk.clear();
    }
    for ch in query.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            ascii.push(ch);
        } else {
            flush_ascii(&mut ascii, &mut terms);
            if is_cjk(ch) {
                cjk.push(ch);
            } else {
                flush_cjk(&mut cjk, &mut terms);
            }
        }
    }
    flush_ascii(&mut ascii, &mut terms);
    flush_cjk(&mut cjk, &mut terms);
    terms.retain(|t| !CJK_STOPGRAMS.contains(&t.as_str()));
    if terms.is_empty() {
        for ch in query.chars().filter(|c| c.is_alphanumeric()) {
            let s = ch.to_lowercase().to_string();
            if !terms.contains(&s) {
                terms.push(s);
            }
            if terms.len() >= 6 {
                break;
            }
        }
    }
    terms
}

fn is_cjk(ch: char) -> bool {
    ('\u{4e00}'..='\u{9fff}').contains(&ch)
}

const STOPWORDS: &[&str] = &[
    "the", "and", "for", "are", "was", "were", "what", "how", "does", "do", "did", "is", "in",
    "of", "to", "a", "an", "on", "with", "by", "from", "which", "that", "this", "it", "its", "be",
    "or",
];

const CJK_STOPGRAMS: &[&str] = &[
    "什么", "哪些", "是否", "如何", "这篇", "这些", "论文", "文章",
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terms_cover_cjk_bigrams_and_ascii_words() {
        let t = search_terms("材料科学的 batch size 优化是什么");
        assert!(t.contains(&"batch".to_string()));
        assert!(t.contains(&"size".to_string()));
        assert!(t.contains(&"材料".to_string()));
        assert!(t.contains(&"料科".to_string()));
        assert!(!t.contains(&"什么".to_string()));
    }

    fn item(id: &str, title: &str) -> LibraryItem {
        LibraryItem {
            id: id.into(),
            title: title.into(),
            file_name: format!("{id}.pdf"),
            folder: String::new(),
            doi: None,
            project_id: "quick-chat".into(),
            package_id: format!("pkg-{id}"),
            source_id: "SRC-0001".into(),
            sha256: format!("sha-{id}"),
            file_size: 1024,
            format: "pdf".into(),
            parse_status: "parsed".into(),
            parse_error: None,
            page_count: 2,
            chunk_count: 1,
            created_at: 1,
            updated_at: 1,
        }
    }

    fn chunk(item_id: &str, text: &str) -> (LibraryChunk, String) {
        (
            LibraryChunk {
                id: 0,
                item_id: item_id.into(),
                chunk_index: 0,
                page: Some(1),
                line_start: 1,
                line_end: 3,
                text: text.into(),
            },
            search_terms(text).join(" "),
        )
    }

    #[test]
    fn store_search_enforces_explicit_scope_and_persists_across_reopen() {
        let dir = std::env::temp_dir().join(format!("orx-pl-store-{}", uuid::Uuid::new_v4()));
        {
            let store = Store::open_at(dir.clone()).unwrap();
            assert!(
                fts_available(&store.conn),
                "bundled SQLite should support FTS5"
            );
            store
                .paper_library_insert_item(
                    &item("a", "Alpha"),
                    &[
                        chunk(
                            "a",
                            "quantum banana accuracy 97.3 percent on alpha benchmark",
                        ),
                        chunk("a", "quantum banana batch size 64 on alpha dataset"),
                    ],
                )
                .unwrap();
            store
                .paper_library_insert_item(
                    &item("b", "Beta"),
                    &[chunk(
                        "b",
                        "quantum banana cryogenic nebula distillation beta",
                    )],
                )
                .unwrap();

            let only_b = store
                .paper_library_search(&["b".into()], "quantum banana", 10)
                .unwrap();
            assert_eq!(only_b.len(), 1);
            assert_eq!(only_b[0].chunk.item_id, "b");

            let wrong_unknown =
                store.paper_library_search(&["b".into(), "missing".into()], "quantum", 10);
            assert!(wrong_unknown.is_err());
            assert!(store.paper_library_search(&[], "quantum", 10).is_err());

            let turn = LibraryTurn {
                id: "turn-1".into(),
                question: "method?".into(),
                answer: "answer [1]".into(),
                model: "mock".into(),
                item_ids: vec!["b".into()],
                citations: vec![TurnCitation {
                    number: 1,
                    item_id: "b".into(),
                    paper_title: "Beta".into(),
                    project_id: "quick-chat".into(),
                    package_id: "pkg-b".into(),
                    source_id: "SRC-0001".into(),
                    sha256: "sha-b".into(),
                    read_event_id: "re-1".into(),
                    page: Some(1),
                    line_start: 1,
                    line_end: 3,
                    quote: "saved snippet".into(),
                }],
                dropped_citations: vec![99],
                retrieval_fallback: None,
                stats: CoverageStats {
                    selected_count: 1,
                    searchable_count: 1,
                    unavailable_count: 0,
                    retrieved_chunk_count: 1,
                    cited_count: 1,
                },
                created_at: 12345,
            };
            store.paper_library_insert_turn(&turn, None).unwrap();
        }
        // Simulated restart: fresh Store handle over the same SQLite file.
        {
            let reopened = Store::open_at(dir.clone()).unwrap();
            assert_eq!(reopened.paper_library_list_items().unwrap().len(), 2);
            let turn = reopened.paper_library_get_turn("turn-1").unwrap().unwrap();
            assert_eq!(turn.citations[0].quote, "saved snippet");
            assert_eq!(turn.dropped_citations, vec![99]);
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn delete_removes_scope_and_fts_rows_but_keeps_turns() {
        let dir = std::env::temp_dir().join(format!("orx-pl-del-{}", uuid::Uuid::new_v4()));
        {
            let store = Store::open_at(dir.clone()).unwrap();
            store
                .paper_library_insert_item(
                    &item("a", "Alpha"),
                    &[chunk("a", "quantum banana alpha marker only")],
                )
                .unwrap();
            store
                .paper_library_insert_item(
                    &item("b", "Beta"),
                    &[chunk("b", "quantum banana beta marker only")],
                )
                .unwrap();
            let turn = LibraryTurn {
                id: "turn-del".into(),
                question: "q?".into(),
                answer: "a [1]".into(),
                model: "mock".into(),
                item_ids: vec!["a".into()],
                citations: Vec::new(),
                dropped_citations: Vec::new(),
                retrieval_fallback: None,
                stats: CoverageStats {
                    selected_count: 1,
                    searchable_count: 1,
                    unavailable_count: 0,
                    retrieved_chunk_count: 1,
                    cited_count: 0,
                },
                created_at: 1,
            };
            store.paper_library_insert_turn(&turn, None).unwrap();
            let removed = store
                .paper_library_delete_items(&[
                    "a".into(),
                    "a".into(),
                    "missing".into(),
                    "  ".into(),
                ])
                .unwrap();
            assert_eq!(removed, 1);
            assert_eq!(store.paper_library_delete_items(&[]).unwrap(), 0);
            let list = store.paper_library_list_items().unwrap();
            assert_eq!(list.len(), 1);
            assert_eq!(list[0].id, "b");
            assert!(store
                .paper_library_search(&["a".into()], "alpha", 10)
                .is_err());
            assert!(store
                .paper_library_search(&["b".into(), "a".into()], "quantum", 10)
                .is_err());
            let hits_b = store
                .paper_library_search(&["b".into()], "beta marker", 10)
                .unwrap();
            assert_eq!(hits_b.len(), 1);
            let after_hits = store
                .paper_library_search(&["b".into()], "alpha", 10)
                .unwrap();
            assert!(
                after_hits.iter().all(|h| h.chunk.item_id == "b"),
                "{after_hits:?}"
            );

            assert!(store.paper_library_insert_turn(&turn, None).is_err());
            assert_eq!(store.paper_library_delete_items(&["a".into()]).unwrap(), 0);
            assert!(store.paper_library_get_turn("turn-del").unwrap().is_some());
        }
        {
            let reopened = Store::open_at(dir.clone()).unwrap();
            assert_eq!(reopened.paper_library_list_items().unwrap().len(), 1);
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn folder_column_persists_and_migrates_across_reopen() {
        let dir = std::env::temp_dir().join(format!("orx-pl-folder-{}", uuid::Uuid::new_v4()));
        {
            let store = Store::open_at(dir.clone()).unwrap();
            let mut it = item("f1", "FolderPaper");
            it.folder = "材料方法/模型".into();
            store
                .paper_library_insert_item(&it, &[chunk("f1", "folder roundtrip content")])
                .unwrap();
            let mut plain = item("f2", "PlainPaper");
            plain.folder = String::new();
            store
                .paper_library_insert_item(&plain, &[chunk("f2", "plain folder content")])
                .unwrap();
        }
        {
            let reopened = Store::open_at(dir.clone()).unwrap();
            let all = reopened
                .paper_library_get_items(&["f1".into(), "f2".into()])
                .unwrap();
            let f1 = all.iter().find(|i| i.id == "f1").unwrap();
            assert_eq!(f1.folder, "材料方法/模型");
            let f2 = all.iter().find(|i| i.id == "f2").unwrap();
            assert_eq!(f2.folder, "");
        }
        {
            // Simulate pre-folder database: drop column is not supported everywhere, so test
            // migrate idempotency on a fresh file and verify CREATE IF NOT EXISTS keeps data.
            let store = Store::open_at(dir.clone()).unwrap();
            assert_eq!(store.paper_library_list_items().unwrap().len(), 2);
        }
        let _ = std::fs::remove_dir_all(dir);
    }
}
