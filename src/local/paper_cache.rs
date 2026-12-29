//! Rebuildable public paper text only. Never opens the materials or research databases.
//! Every read returns owned pages, so eviction cannot invalidate an in-flight extraction.
use super::extraction::PageLines;
use crate::error::{anyhow, bail, Result};
use crate::store::now_ms;
use flate2::{read::ZlibDecoder, write::ZlibEncoder, Compression};
use rusqlite::{params, Connection, OptionalExtension};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::time::Duration;

const DAY: i64 = 86_400_000;
const MAX_TEXT: u64 = 32 * 1024 * 1024;
const MIB: i64 = 1024 * 1024;

#[derive(Debug, serde::Serialize, serde::Deserialize)]
pub(crate) struct Text {
    pub pages: Vec<PageLines>,
    // xml uses a paragraph ordinal instead of a physical page.
    pub basis: String,
    pub source_id: String,
    pub package_id: String,
}

pub(crate) fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn capacity() -> i64 {
    std::env::var("MOBILESCI_PAPER_CACHE_MIB")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|n| (0..=65536).contains(n))
        .unwrap_or(256)
        * MIB
}

fn open() -> Result<Connection> {
    let db = Connection::open(crate::store::data_dir().join("paper-cache-v1.db"))?;
    init(&db)?;
    Ok(db)
}

fn init(db: &Connection) -> Result<()> {
    db.busy_timeout(Duration::from_secs(5))?;
    db.execute_batch("PRAGMA auto_vacuum=FULL;
        CREATE TABLE IF NOT EXISTS bodies(digest TEXT PRIMARY KEY, data BLOB NOT NULL);
        CREATE TABLE IF NOT EXISTS papers(k TEXT PRIMARY KEY, digest TEXT, error TEXT, touched INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS paper_lru ON papers(touched);
        CREATE INDEX IF NOT EXISTS paper_digest ON papers(digest);")?;
    Ok(())
}

fn usage(db: &Connection) -> Result<i64> {
    Ok(db.query_row(
        "SELECT (SELECT coalesce(sum(length(data)),0) FROM bodies) +
        (SELECT coalesce(sum(128+length(k)+coalesce(length(error),0)),0) FROM papers)",
        [],
        |r| r.get(0),
    )?)
}

// Pins are scoped to the running task. Process exit cannot leave a stale lease.
static ACTIVE: std::sync::Mutex<std::collections::BTreeMap<String, usize>> =
    std::sync::Mutex::new(std::collections::BTreeMap::new());

pub(crate) struct Pin(String);
impl Pin {
    pub fn acquire(key: &str) -> Self {
        let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        *active.entry(key.into()).or_default() += 1;
        Self(key.into())
    }
}
impl Drop for Pin {
    fn drop(&mut self) {
        let mut active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = active.get_mut(&self.0) {
            *n -= 1;
            if *n == 0 {
                active.remove(&self.0);
            }
        }
    }
}

fn prune(db: &Connection, now: i64, cap: i64) -> Result<()> {
    let active = ACTIVE.lock().unwrap_or_else(|e| e.into_inner());
    db.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS pinned(k TEXT PRIMARY KEY); DELETE FROM pinned;",
    )?;
    for key in active.keys() {
        db.execute("INSERT INTO pinned VALUES(?1)", [key])?;
    }
    db.execute(
        "DELETE FROM papers WHERE (touched<=?1 OR (error IS NOT NULL AND touched<=?2))
            AND k NOT IN (SELECT k FROM pinned)",
        params![now - 30 * DAY, now - DAY],
    )?;
    let orphan="DELETE FROM bodies WHERE NOT EXISTS(SELECT 1 FROM papers WHERE papers.digest=bodies.digest)";
    db.execute(orphan, [])?;
    let mut used = usage(db)?;
    if used > cap {
        // Account for a shared body only at the last alias in eviction order.
        let mut stmt=db.prepare("SELECT k,128+length(k)+coalesce(length(error),0)+
            CASE WHEN row_number() OVER (PARTITION BY digest ORDER BY touched DESC,k DESC)=1
            AND NOT EXISTS(SELECT 1 FROM papers a JOIN pinned USING(k) WHERE a.digest=p.digest) THEN coalesce((SELECT length(data) FROM bodies WHERE bodies.digest=p.digest),0) ELSE 0 END
            FROM papers p WHERE k NOT IN (SELECT k FROM pinned) ORDER BY touched,k")?;
        let mut victims = Vec::new();
        let mut rows = stmt.query([])?;
        while used > cap * 4 / 5 {
            let Some(row) = rows.next()? else { break };
            victims.push(row.get::<_, String>(0)?);
            used -= row.get::<_, i64>(1)?;
        }
        drop(rows);
        for k in victims {
            db.execute("DELETE FROM papers WHERE k=?1", [k])?;
        }
        db.execute(orphan, [])?;
    }
    Ok(())
}

pub(crate) fn maintain() -> Result<()> {
    let mut db = open()?;
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    prune(&tx, now_ms(), capacity())?;
    tx.commit()?;
    Ok(())
}

pub(crate) fn stats() -> Result<serde_json::Value> {
    let db = open()?;
    Ok(
        serde_json::json!({"bytes":usage(&db)?,"limitBytes":capacity(),
        "documents":db.query_row("SELECT count(*) FROM bodies",[],|r|r.get::<_,i64>(0))?}),
    )
}

pub(crate) fn ready(key: &str) -> bool {
    capacity() > 0
        && open().ok().is_some_and(|db| {
            db.query_row(
        "SELECT EXISTS(SELECT 1 FROM papers JOIN bodies USING(digest) WHERE k=?1 AND touched>?2)",
        params![key,now_ms()-30*DAY],|r|r.get::<_,bool>(0)).unwrap_or(false)
        })
}

pub(crate) fn get(key: &str) -> Option<Result<Text, String>> {
    if capacity() == 0 {
        return None;
    }
    lookup(&open().ok()?, key, now_ms()).ok().flatten()
}

fn lookup(db: &Connection, key: &str, now: i64) -> Result<Option<Result<Text, String>>> {
    let row=db.query_row("SELECT error,touched,data,p.digest FROM papers p LEFT JOIN bodies USING(digest) WHERE k=?1",
        [key],|r| Ok((r.get::<_,Option<String>>(0)?,r.get::<_,i64>(1)?,r.get::<_,Option<Vec<u8>>>(2)?,r.get::<_,Option<String>>(3)?))).optional()?;
    let Some((err, touched, data, digest)) = row else {
        return Ok(None);
    };
    if let Some(err) = err {
        return Ok((touched > now - DAY).then_some(Err(err)));
    }
    if touched <= now - 30 * DAY {
        return Ok(None);
    }
    let Some(data) = data else { return Ok(None) };
    let mut bytes = Vec::new();
    ZlibDecoder::new(data.as_slice())
        .take(MAX_TEXT + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_TEXT || Some(hash(&bytes)) != digest {
        return Ok(None);
    }
    let text = serde_json::from_slice(&bytes)?;
    db.execute(
        "UPDATE papers SET touched=?2 WHERE k=?1 AND digest=?3",
        params![key, now, digest],
    )?;
    Ok(Some(Ok(text)))
}

pub(crate) fn put(key: &str, result: &Result<Text, String>) -> Result<()> {
    let cap = capacity();
    if cap == 0 {
        return Ok(());
    }
    save(&mut open()?, key, result, now_ms(), cap)
}

fn save(
    db: &mut Connection,
    key: &str,
    result: &Result<Text, String>,
    now: i64,
    cap: i64,
) -> Result<()> {
    let payload = match result {
        Ok(text) => {
            let bytes = serde_json::to_vec(text)?;
            if bytes.len() as u64 > MAX_TEXT {
                return Ok(());
            }
            let mut enc = ZlibEncoder::new(Vec::new(), Compression::fast());
            enc.write_all(&bytes)?;
            let compressed = enc.finish()?;
            if compressed.len() as i64 + 128 + key.len() as i64 > cap {
                return Ok(());
            }
            Some((hash(&bytes), compressed))
        }
        Err(_) => None,
    };
    let tx = db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    if let Some((digest, data)) = &payload {
        tx.execute(
            "INSERT OR REPLACE INTO bodies VALUES(?1,?2)",
            params![digest, data],
        )?;
    }
    tx.execute(
        "INSERT OR REPLACE INTO papers VALUES(?1,?2,?3,?4)",
        params![
            key,
            payload.as_ref().map(|p| &p.0),
            result.as_ref().err(),
            now
        ],
    )?;
    prune(&tx, now, cap)?;
    tx.commit()?;
    Ok(())
}

// No temporary file, even on cancellation. Limit both decoded output and child lifetime.
pub(crate) async fn pdf(bytes: Vec<u8>) -> Result<Text> {
    use std::process::Stdio;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    if !bytes.starts_with(b"%PDF-") {
        bail!("响应不是 PDF")
    }
    let source_id = format!("pdf:sha256:{}", hash(&bytes));
    let mut child = tokio::process::Command::new("pdftotext")
        .args(["-layout", "-enc", "UTF-8", "-", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| anyhow!("无法启动 pdftotext"))?;
    let mut input = child
        .stdin
        .take()
        .ok_or_else(|| anyhow!("PDF 输入不可用"))?;
    let output = child
        .stdout
        .take()
        .ok_or_else(|| anyhow!("PDF 输出不可用"))?;
    let mut data = Vec::new();
    tokio::time::timeout(Duration::from_secs(45), async {
        tokio::try_join!(
            async move {
                input.write_all(&bytes).await?;
                input.shutdown().await
            },
            async {
                output
                    .take(MAX_TEXT + 1)
                    .read_to_end(&mut data)
                    .await
                    .map(|_| ())
            }
        )?;
        if data.len() as u64 > MAX_TEXT {
            bail!("PDF 正文过大")
        }
        if !child.wait().await?.success() {
            bail!("PDF 解析失败")
        }
        Ok::<_, crate::error::Error>(())
    })
    .await
    .map_err(|_| anyhow!("PDF 解析超时"))??;
    let text = String::from_utf8(data)?;
    let pages: Vec<_> = text
        .split('\x0c')
        .enumerate()
        .filter(|(_, p)| !p.trim().is_empty())
        .map(|(i, p)| PageLines {
            page: i as i64 + 1,
            lines: p.lines().map(str::to_owned).collect(),
        })
        .collect();
    if pages.is_empty() {
        bail!("PDF 无可读文字，可能需要 OCR")
    }
    Ok(Text {
        pages,
        basis: "fulltext".into(),
        source_id,
        package_id: String::new(),
    })
}

pub(crate) async fn europe_pmc(doi: &str) -> Result<Text> {
    let base = crate::config::europepmc_api_url();
    let doi = doi.trim();
    if !doi.starts_with("10.") || !doi.contains('/') || doi.contains(['"', '\n', '\r']) {
        bail!("invalid DOI")
    }
    let response = crate::client::http()
        .get(format!("{base}/search"))
        .query(&[
            ("query", format!("DOI:\"{doi}\"")),
            ("format", "json".to_string()),
        ])
        .send()
        .await?
        .error_for_status()?;
    let metadata: serde_json::Value =
        serde_json::from_slice(&crate::client::capped_body(response, 1024 * 1024, &base).await?)?;
    let id = metadata["resultList"]["result"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| {
            r["isOpenAccess"] == "Y"
                && r["doi"]
                    .as_str()
                    .is_some_and(|s| s.eq_ignore_ascii_case(doi))
        })
        .filter_map(|r| r["pmcid"].as_str())
        .find(|id| {
            id.strip_prefix("PMC")
                .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        })
        .ok_or_else(|| anyhow!("no OA article"))?;
    let res = crate::client::http()
        .get(format!("{base}/{id}/fullTextXML"))
        .send()
        .await?
        .error_for_status()?;
    let bytes = crate::client::capped_body(res, 12 * MIB as u64, &base).await?;
    jats(&bytes, doi, id)
}

fn jats(bytes: &[u8], doi: &str, id: &str) -> Result<Text> {
    let xml = std::str::from_utf8(bytes)?;
    // JATS may include an external DOCTYPE. Do not load external entities.
    let doc = roxmltree::Document::parse_with_options(
        xml,
        roxmltree::ParsingOptions {
            allow_dtd: true,
            nodes_limit: 350_000,
            ..Default::default()
        },
    )?;
    let article = doc.root_element();
    if !article.has_tag_name("article")
        || !article
            .children()
            .filter(|n| n.has_tag_name("front"))
            .flat_map(|n| n.descendants())
            .any(|n| {
                n.has_tag_name("article-id")
                    && n.attribute("pub-id-type") == Some("doi")
                    && n.text().is_some_and(|t| t.trim().eq_ignore_ascii_case(doi))
            })
    {
        bail!("article identity mismatch")
    }
    let body = article
        .children()
        .find(|n| n.has_tag_name("body"))
        .ok_or_else(|| anyhow!("missing body"))?;
    let mut pages = Vec::new();
    for node in body
        .descendants()
        .filter(|n| n.has_tag_name("p") || n.has_tag_name("tr"))
    {
        if node
            .ancestors()
            .skip(1)
            .any(|n| n.has_tag_name("p") || n.has_tag_name("tr") || n.has_tag_name("ref-list"))
        {
            continue;
        }
        let inline = |n: roxmltree::Node<'_, '_>| {
            n.descendants()
                .filter(|n| n.is_text())
                .filter_map(|n| n.text())
                .collect::<String>()
        };
        let text = if node.has_tag_name("tr") {
            node.children()
                .filter(|n| n.has_tag_name("td") || n.has_tag_name("th"))
                .map(inline)
                .collect::<Vec<_>>()
                .join(" | ")
        } else {
            inline(node)
        };
        let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
        if !text.is_empty() {
            pages.push(PageLines {
                page: pages.len() as i64 + 1,
                lines: vec![text],
            });
        }
    }
    if pages.is_empty() {
        bail!("empty body")
    }
    Ok(Text {
        pages,
        basis: "xml".into(),
        source_id: format!("{id}:sha256:{}", hash(bytes)),
        package_id: String::new(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample(s: &str) -> Result<Text, String> {
        Ok(Text {
            pages: vec![PageLines {
                page: 1,
                lines: vec![s.into()],
            }],
            basis: "xml".into(),
            source_id: s.into(),
            package_id: String::new(),
        })
    }

    #[test]
    fn cache_refresh_dedup_expiry_and_failure_backoff() {
        let mut db = Connection::open_in_memory().unwrap();
        init(&db).unwrap();
        save(&mut db, "a", &sample("甲"), 0, MIB).unwrap();
        save(&mut db, "b", &sample("甲"), 0, MIB).unwrap();
        assert_eq!(
            db.query_row("select count(*) from bodies", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        let owned = lookup(&db, "a", 29 * DAY).unwrap().unwrap().unwrap();
        prune(&db, 31 * DAY, MIB).unwrap();
        assert!(lookup(&db, "b", 31 * DAY).unwrap().is_none());
        assert!(lookup(&db, "a", 31 * DAY).unwrap().is_some());
        save(&mut db, "c", &Err("403".into()), 31 * DAY, MIB).unwrap();
        assert!(lookup(&db, "c", 32 * DAY - 1).unwrap().unwrap().is_err());
        assert!(lookup(&db, "c", 32 * DAY).unwrap().is_none());
        prune(&db, 61 * DAY, MIB).unwrap();
        assert_eq!(usage(&db).unwrap(), 0);
        assert_eq!(owned.pages[0].lines[0], "甲");
    }

    #[test]
    fn lru_keeps_recent_reads() {
        let mut db = Connection::open_in_memory().unwrap();
        init(&db).unwrap();
        for i in 0..10 {
            save(&mut db, &i.to_string(), &sample(&i.to_string()), i, MIB).unwrap();
        }
        lookup(&db, "0", 11).unwrap();
        let cap = usage(&db).unwrap() - 1;
        prune(&db, 12, cap).unwrap();
        assert!(usage(&db).unwrap() <= cap * 4 / 5);
        assert!(lookup(&db, "0", 13).unwrap().is_some());
        assert!(lookup(&db, "1", 13).unwrap().is_none());
    }

    #[test]
    fn pin_protects_running_task_until_last_reader_finishes() {
        let mut db = Connection::open_in_memory().unwrap();
        init(&db).unwrap();
        let first = Pin::acquire("running");
        let second = Pin::acquire("running");
        save(&mut db, "running", &sample("protected"), 0, MIB).unwrap();
        drop(first);
        prune(&db, 32 * DAY, 0).unwrap();
        assert!(usage(&db).unwrap() > 0);
        drop(second);
        prune(&db, 32 * DAY, 0).unwrap();
        assert_eq!(usage(&db).unwrap(), 0);
    }

    #[test]
    fn only_matching_body_with_inline_markup() {
        let xml=br#"<article><front><article-id pub-id-type="doi">10.1/A</article-id><abstract><p>skip</p></abstract></front><body><sec><p>Using <italic>net</italic> mesh.</p><p>12 mg/L</p></sec></body><back><p>ignore</p></back></article>"#;
        let t = jats(xml, "10.1/a", "PMC1").unwrap();
        assert_eq!(t.pages.len(), 2);
        assert_eq!(t.pages[0].lines[0], "Using net mesh.");
        assert!(jats(xml, "10.1/b", "PMC2").is_err());
        assert!(jats(b"<html/>", "10.1/a", "PMC1").is_err());
    }

    #[tokio::test]
    async fn rejects_non_pdf() {
        assert!(pdf(b"<html>login</html>".to_vec()).await.is_err());
    }
}
