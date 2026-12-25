//! 论文证据表的取料管道：从发现快照解析出论文名单，按开放获取地址
//! 下载 PDF，封进材料包，后续抽取按页读并回执证据坐标。

use std::future::Future;
use std::path::Path;

use crate::client::{fetch_pdf_from_url, paper_pdf_url, LitHit};
use crate::error::Result;
use crate::local::materials::{self, Package};
use crate::store::extractions::EXTRACTION_PROJECT_ID;

const PAPER_FILE_PATH: &str = "paper.pdf";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IngestedPaper {
    pub source: String,
    pub paper_id: String,
    pub title: String,
    pub package_id: String,
    /// 材料包内文件条目 id（读取 API 按条目 id 寻址，不是文件名）。
    pub source_id: String,
    pub file_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IngestFailure {
    pub source: String,
    pub paper_id: String,
    pub title: String,
    pub error: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IngestOutcome {
    pub ingested: Vec<IngestedPaper>,
    pub failures: Vec<IngestFailure>,
    pub skipped_no_pdf: Vec<(String, String)>,
}

/// 抽取材料包挂在固定的系统项目下。必须是 local_projects 里的真实行：
/// 阅读回执表对 project_id 有外键，伪命名空间会让按页读全部失败。
pub(crate) fn material_project() -> &'static str {
    EXTRACTION_PROJECT_ID
}

/// 优先 arXiv（直链稳定），其次 open-access 地址。oa 链接不猜后缀——
/// 真实开放获取地址很多不带 .pdf（/article/download/... 这种），落地页
/// 由下载时的 content-type 检查拦，返回明确错误。
pub(crate) fn resolve_pdf_url(hit: &LitHit) -> Option<String> {
    if let Some(arxiv) = hit.arxiv_id.as_deref().map(str::trim) {
        if !arxiv.is_empty() {
            return Some(paper_pdf_url(arxiv));
        }
    }
    hit.oa_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
        .map(str::to_string)
}

/// 下载好的 PDF 封进材料包（原件 + sha256 + 按页待读），返回包身份；
/// 封存失败时清掉半成品包，不留孤儿。
pub(crate) fn ingest_pdf_bytes_at(
    root: &Path,
    _run_id: &str,
    source: &str,
    paper_id: &str,
    title: &str,
    bytes: &[u8],
) -> Result<IngestedPaper> {
    let project = material_project();
    let package: Package = materials::create_at(root, &project)?;
    let ingested = (|| -> Result<IngestedPaper> {
        materials::upload_at(root, &package.id, &project, PAPER_FILE_PATH, bytes)?;
        let sealed = materials::finalize_at(root, &package.id, &project)?;
        let entry = sealed
            .files
            .iter()
            .find(|file| file.path == PAPER_FILE_PATH)
            .ok_or_else(|| crate::error::anyhow!("sealed package has no paper entry"))?;
        Ok(IngestedPaper {
            source: source.trim().to_string(),
            paper_id: paper_id.trim().to_string(),
            title: title.trim().to_string(),
            package_id: package.id.clone(),
            source_id: entry.id.clone(),
            file_path: PAPER_FILE_PATH.to_string(),
        })
    })();
    if ingested.is_err() {
        let _ = materials::discard_at(root, &package.id);
    }
    ingested
}

pub(crate) async fn ingest_snapshot_papers_at<F, Fut>(
    root: &Path,
    run_id: &str,
    hits: &[LitHit],
    fetch: F,
) -> IngestOutcome
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<Vec<u8>>>,
{
    let mut outcome = IngestOutcome::default();
    for hit in hits {
        let Some(url) = resolve_pdf_url(hit) else {
            outcome
                .skipped_no_pdf
                .push((hit.source.clone(), hit.id.clone()));
            continue;
        };
        let bytes = match fetch(url).await {
            Ok(bytes) => bytes,
            Err(error) => {
                outcome.failures.push(IngestFailure {
                    source: hit.source.clone(),
                    paper_id: hit.id.clone(),
                    title: hit.title.clone(),
                    error: error.to_string(),
                });
                continue;
            }
        };
        match ingest_pdf_bytes_at(root, run_id, &hit.source, &hit.id, &hit.title, &bytes) {
            Ok(paper) => outcome.ingested.push(paper),
            Err(error) => outcome.failures.push(IngestFailure {
                source: hit.source.clone(),
                paper_id: hit.id.clone(),
                title: hit.title.clone(),
                error: error.to_string(),
            }),
        }
    }
    outcome
}

pub async fn ingest_snapshot_papers_online(run_id: &str, hits: &[LitHit]) -> IngestOutcome {
    ingest_snapshot_papers_at(&materials::root(), run_id, hits, |url: String| async move {
        fetch_pdf_from_url(&url).await
    })
    .await
}

/// 从发现快照 JSON 里取论文列表；快照是前端自由结构，只认 `papers` 键。
pub(crate) fn parse_snapshot_hits(snapshot_json: &str) -> Result<Vec<LitHit>> {
    let value: serde_json::Value = serde_json::from_str(snapshot_json)?;
    let papers = value
        .get("papers")
        .cloned()
        .unwrap_or(serde_json::Value::Array(vec![]));
    Ok(serde_json::from_value(papers)?)
}

// ---------- 抽取执行器：按页读 → 提示词 → LLM → JSON → 逐字回验 ----------

const MAX_EXTRACT_PAGES: u32 = 64;
const MAX_EXTRACT_CHARS_PER_PAGE: usize = 48 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
pub(crate) struct ColumnDef {
    pub key: String,
    pub label: String,
}

pub(crate) fn parse_columns(columns_json: &str) -> Result<Vec<ColumnDef>> {
    let defs: Vec<ColumnDef> = serde_json::from_str(columns_json)?;
    if defs.is_empty() {
        return Err(crate::error::anyhow!("columns must not be empty"));
    }
    for def in &defs {
        if def.key.trim().is_empty() || def.label.trim().is_empty() {
            return Err(crate::error::anyhow!(
                "column key and label must not be empty"
            ));
        }
    }
    Ok(defs)
}

#[derive(Debug, Clone)]
pub(crate) struct PageLines {
    pub page: i64,
    pub lines: Vec<String>,
}

/// 校验前的文本归一化：小写 + M0 实测出的花符号折叠（各类横杠、分秒符、
/// 弯引号、微号）+ 空白压缩。不加新依赖，覆盖论文文本够用。
pub(crate) fn normalize_for_verify(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = true;
    for ch in text.chars().flat_map(char::to_lowercase) {
        let mapped = match ch {
            '\u{2010}' | '\u{2011}' | '\u{2012}' | '\u{2013}' | '\u{2014}' | '\u{2015}'
            | '\u{2212}' => '-',
            '\u{2032}' | '\u{2018}' | '\u{2019}' => '\'',
            '\u{2033}' | '\u{201c}' | '\u{201d}' => '"',
            '\u{00b5}' => '\u{03bc}',
            c if c.is_whitespace() => ' ',
            c => c,
        };
        if mapped == ' ' {
            if pending_space {
                continue;
            }
            pending_space = true;
        } else {
            pending_space = false;
        }
        out.push(mapped);
    }
    out.trim_end().to_string()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LocatedValue {
    pub page: i64,
    pub line: i64,
    pub excerpt: String,
}

/// 逐字回验：数值归一化后必须以「前后都不是数字/小数点」的词边界出现；
/// 给了采样点就先盯含采样点的那几行（AI 的行号不可信，页码仅作优先
/// 提示）；单位（给了的话）须在该页文本出现（单位常写在表头另一行）。
/// 已知残余风险：同行坐标数字可能与数值撞形（73°51′ 里的 51），靠
/// M6 人工核对兜底，列级锚定留给将来的表格结构解析。
pub(crate) fn verify_value(
    pages: &[PageLines],
    preferred_page: Option<i64>,
    sample: &str,
    value: &str,
    unit: &str,
) -> Option<LocatedValue> {
    let needle = normalize_for_verify(value);
    if needle.is_empty() {
        return None;
    }
    let normalized_sample = normalize_for_verify(sample);
    let normalized_unit = normalize_for_verify(unit);
    let mut order: Vec<&PageLines> = Vec::with_capacity(pages.len());
    if let Some(p) = preferred_page {
        order.extend(pages.iter().filter(|page| page.page == p));
    }
    order.extend(
        pages
            .iter()
            .filter(|page| Some(page.page) != preferred_page),
    );
    for page in order {
        let unit_ok = normalized_unit.is_empty()
            || page
                .lines
                .iter()
                .any(|line| normalize_for_verify(line).contains(&normalized_unit));
        if !unit_ok {
            continue;
        }
        let sample_hits: Vec<usize> = if normalized_sample.is_empty() {
            Vec::new()
        } else {
            page.lines
                .iter()
                .enumerate()
                .filter(|(_, line)| {
                    value_occurs_with_boundaries(&normalize_for_verify(line), &normalized_sample)
                })
                .map(|(index, _)| index)
                .collect()
        };
        let candidate_indexes: Vec<usize> = if sample_hits.is_empty() {
            (0..page.lines.len()).collect()
        } else {
            sample_hits
        };
        for index in candidate_indexes {
            let line = &page.lines[index];
            if value_occurs_with_boundaries(&normalize_for_verify(line), &needle) {
                return Some(LocatedValue {
                    page: page.page,
                    line: index as i64 + 1,
                    excerpt: line.clone(),
                });
            }
        }
    }
    None
}

fn value_occurs_with_boundaries(line: &str, needle: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = line[start..].find(needle) {
        let at = start + pos;
        let before_ok = line[..at]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_ascii_digit() && c != '.');
        let after = at + needle.len();
        let after_ok = line[after..]
            .chars()
            .next()
            .is_none_or(|c| !c.is_ascii_digit() && c != '.');
        if before_ok && after_ok {
            return true;
        }
        start = at + 1;
    }
    false
}

#[derive(Debug, Clone, serde::Deserialize)]
pub(crate) struct LlmRow {
    #[serde(default)]
    pub sample: String,
    #[serde(default)]
    pub values: std::collections::HashMap<String, serde_json::Value>,
    #[serde(default)]
    pub page: Option<i64>,
}

fn value_to_string(value: &serde_json::Value) -> String {
    match value {
        serde_json::Value::String(text) => text.trim().to_string(),
        serde_json::Value::Number(number) => number.to_string(),
        serde_json::Value::Bool(flag) => flag.to_string(),
        _ => String::new(),
    }
}

/// LLM 输出里抠 JSON 数组：支持纯净数组、被文字/代码围栏包住两种情况。
pub(crate) fn parse_llm_rows(text: &str) -> Result<Vec<LlmRow>> {
    let trimmed = text.trim();
    let body = if trimmed.starts_with('[') {
        trimmed
    } else {
        let start = trimmed
            .find('[')
            .ok_or_else(|| crate::error::anyhow!("LLM output has no JSON array"))?;
        let end = trimmed
            .rfind(']')
            .ok_or_else(|| crate::error::anyhow!("LLM output has no JSON array"))?;
        &trimmed[start..=end]
    };
    Ok(serde_json::from_str(body)?)
}

pub(crate) fn build_extraction_prompt(
    query: &str,
    columns: &[ColumnDef],
    pages: &[PageLines],
) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "研究诉求：{query}\n\n要抽取的字段（key=含义）：\n"
    ));
    for def in columns {
        out.push_str(&format!("- {}={}\n", def.key, def.label));
    }
    out.push_str(
        "\n规则：\n\
        1. 只输出 JSON 数组，不要输出任何其他文字。\n\
        2. 每个对象形如 {\"sample\": \"...\", \"values\": {\"<key>\": \"<原文值>\", ...}, \"page\": <页码>}。\n\
        3. 数值逐字照抄原文（区间、≥、单位照抄），不确定的字段填空字符串。\n\
        4. page 填观测所在页码；论文文本按页给出行号。\n\
        5. 内容不足就抽出多少给多少，禁止编造。\n\n论文文本：\n",
    );
    for page in pages {
        let text = page
            .lines
            .iter()
            .enumerate()
            .map(|(index, line)| format!("{}: {}", index + 1, line))
            .collect::<Vec<_>>()
            .join("\n");
        let cut: String = if text.chars().count() > MAX_EXTRACT_CHARS_PER_PAGE {
            let head: String = text.chars().take(MAX_EXTRACT_CHARS_PER_PAGE).collect();
            format!("{head}\n…[本页其余内容已截断]")
        } else {
            text
        };
        out.push_str(&format!("=== 第{}页 ===\n{}\n", page.page, cut));
    }
    out
}

/// LLM 行 → 观测记录：逐字回验过的带原文行号和摘录，验不过的打标留人看。
pub(crate) fn rows_to_records(
    pages: &[PageLines],
    rows: &[LlmRow],
    run_id: &str,
    paper: &IngestedPaper,
    query: &str,
) -> Vec<crate::store::extractions::NewExtractionRecord> {
    use crate::store::extractions::{
        NewExtractionRecord, EXTRACTION_VERIFY_UNVERIFIED, EXTRACTION_VERIFY_VERIFIED,
    };
    rows.iter()
        .map(|row| {
            let get = |key: &str| row.values.get(key).map(value_to_string).unwrap_or_default();
            let value = get("value");
            let unit = get("unit");
            let located = verify_value(pages, row.page, &row.sample, &value, &unit);
            let (page, line, excerpt, status) = match &located {
                Some(loc) => (
                    loc.page,
                    loc.line,
                    loc.excerpt.clone(),
                    EXTRACTION_VERIFY_VERIFIED,
                ),
                None => (
                    row.page.unwrap_or(0),
                    0,
                    String::new(),
                    EXTRACTION_VERIFY_UNVERIFIED,
                ),
            };
            NewExtractionRecord {
                id: uuid::Uuid::new_v4().to_string(),
                run_id: run_id.to_string(),
                paper_source: paper.source.clone(),
                paper_id: paper.paper_id.clone(),
                paper_title: paper.title.clone(),
                sample: row.sample.clone(),
                indicator: query.chars().take(128).collect(),
                value_raw: value,
                unit_raw: unit,
                medium: get("medium"),
                method: get("method"),
                technique: get("technique"),
                page,
                line_start: line,
                line_end: line,
                excerpt,
                verify_status: status.to_string(),
            }
        })
        .collect()
}

/// 按页读材料包 PDF（每次读取留回执，可审计），页码从 1 递增直到空页。
pub(crate) async fn load_package_pages(
    store: &crate::store::Store,
    package_id: &str,
    project: &str,
    source: &str,
) -> Result<Vec<PageLines>> {
    use crate::store::material_reads::ReadContext;
    let context = ReadContext {
        project_id: project.to_string(),
        package_id: package_id.to_string(),
        session_id: None,
        study_id: None,
        task_id: None,
        task_session_id: None,
        plan_version: None,
        in_plan_inputs: None,
    };
    let mut pages = Vec::new();
    for page_no in 1..=MAX_EXTRACT_PAGES {
        let mut lines = Vec::new();
        let mut offset = 1usize;
        loop {
            // 页码超界时 pdftotext 直接报错（"Wrong page range"）而不是返空，
            // 所以第 1 页之后任何读取错误都视为文档已翻完；第 1 页出错才是真故障。
            let value = match materials::read_recorded(
                store,
                context.clone(),
                materials::ReadRequest {
                    package: package_id.to_string(),
                    source: source.to_string(),
                    offset,
                    limit: 1000,
                    page: Some(page_no),
                },
            )
            .await
            {
                Ok(value) => value,
                Err(_) if page_no > 1 && offset == 1 => break,
                Err(error) => return Err(error),
            };
            let content = value
                .get("content")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("");
            let line_count = value
                .get("lineCount")
                .and_then(serde_json::Value::as_u64)
                .unwrap_or(0);
            let next = value
                .get("nextOffset")
                .and_then(serde_json::Value::as_u64)
                .map(|n| n as usize);
            if line_count == 0 {
                break;
            }
            for raw in content.lines() {
                lines.push(strip_line_number(raw));
            }
            match next {
                Some(n) if n > offset => offset = n,
                _ => break,
            }
        }
        if lines.is_empty() {
            break;
        }
        pages.push(PageLines {
            page: page_no as i64,
            lines,
        });
    }
    Ok(pages)
}

/// 读取输出每行带 `N: ` 前缀，剥掉行号保留原文（行号已按位置重建）。
fn strip_line_number(raw: &str) -> String {
    if let Some(pos) = raw.find(": ") {
        if !raw[..pos].is_empty() && raw[..pos].chars().all(|c| c.is_ascii_digit()) {
            return raw[pos + 2..].to_string();
        }
    }
    raw.to_string()
}

pub(crate) async fn extract_package<F, Fut>(
    store: &crate::store::Store,
    run_id: &str,
    paper: &IngestedPaper,
    query: &str,
    columns_json: &str,
    complete: F,
) -> Result<Vec<crate::store::extractions::NewExtractionRecord>>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<String>>,
{
    let columns = parse_columns(columns_json)?;
    let pages = load_package_pages(
        store,
        &paper.package_id,
        material_project(),
        &paper.source_id,
    )
    .await?;
    if pages.is_empty() {
        return Err(crate::error::anyhow!(
            "paper has no readable pages: {}",
            paper.paper_id
        ));
    }
    let prompt = build_extraction_prompt(query, &columns, &pages);
    let text = complete(prompt).await?;
    let rows = parse_llm_rows(&text)?;
    Ok(rows_to_records(&pages, &rows, run_id, paper, query))
}

/// 抽取用的一次性对话调用；配置由上层（M4）从简报同源配置解析后传入。
#[derive(Debug, Clone)]
pub struct LlmSpec {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub supports_temperature: bool,
}

pub async fn chat_complete(spec: &LlmSpec, prompt: &str) -> Result<String> {
    use std::time::Duration;
    let endpoint = format!("{}/chat/completions", spec.base_url.trim_end_matches('/'));
    let mut payload = serde_json::Map::new();
    payload.insert("model".into(), serde_json::json!(spec.model));
    payload.insert(
        "messages".into(),
        serde_json::json!([
            {"role": "system", "content": "你是严谨的文献数据抽取器，只按原文输出结构化数据。"},
            {"role": "user", "content": prompt},
        ]),
    );
    payload.insert("max_tokens".into(), serde_json::json!(8192));
    if spec.supports_temperature {
        payload.insert("temperature".into(), serde_json::json!(0.0));
    }
    let mut request = crate::client::http()
        .post(&endpoint)
        .timeout(Duration::from_secs(180))
        .json(&payload);
    if !spec.api_key.trim().is_empty() {
        request = request.bearer_auth(spec.api_key.trim());
    }
    let response = request.send().await?;
    if !response.status().is_success() {
        return Err(crate::error::anyhow!(
            "LLM request failed (HTTP {})",
            response.status()
        ));
    }
    let value: serde_json::Value = response.json().await?;
    value
        .pointer("/choices/0/message/content")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| crate::error::anyhow!("LLM response has no choices.0.message.content"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hit(source: &str, id: &str, arxiv: Option<&str>, oa: Option<&str>) -> LitHit {
        LitHit {
            source: source.to_string(),
            id: id.to_string(),
            title: format!("paper {id}"),
            abstract_: String::new(),
            publication_date: None,
            votes: None,
            citations: None,
            snippets: vec![],
            doi: None,
            arxiv_id: arxiv.map(str::to_string),
            tldr: None,
            github_repo: None,
            project_url: None,
            oa_url: oa.map(str::to_string),
            authors: vec![],
            venue: None,
            topics: vec![],
            openalex_id: None,
            references: vec![],
            also_in: vec![],
            relevance_score: None,
            low_relevance: None,
        }
    }

    fn temp_root() -> std::path::PathBuf {
        let path =
            std::env::temp_dir().join(format!("orx-extraction-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    fn minimal_pdf_bytes() -> Vec<u8> {
        b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n".to_vec()
    }

    #[test]
    fn resolve_pdf_url_prefers_arxiv_then_any_oa_link() {
        let arxiv = hit("openalex", "W1", Some("2401.12345"), None);
        assert_eq!(
            resolve_pdf_url(&arxiv).unwrap(),
            "https://export.arxiv.org/pdf/2401.12345"
        );

        // arXiv 缺省时回落到 oa 地址，不带 .pdf 后缀的真实下载地址也要。
        let oa = hit(
            "openalex",
            "W2",
            None,
            Some("https://jccec.online/article/download/46/53"),
        );
        assert_eq!(
            resolve_pdf_url(&oa).unwrap(),
            "https://jccec.online/article/download/46/53"
        );
        let oa_query = hit(
            "mdpi",
            "W3",
            None,
            Some("https://mdpi.com/1/2/pdf?version=9"),
        );
        assert_eq!(
            resolve_pdf_url(&oa_query).unwrap(),
            "https://mdpi.com/1/2/pdf?version=9"
        );

        // arXiv 为空串时同样回落。
        let empty_arxiv = hit("openalex", "W4", Some("  "), Some("https://a.org/p"));
        assert_eq!(resolve_pdf_url(&empty_arxiv).unwrap(), "https://a.org/p");

        // oa 只有空白或两边都缺 → 放弃这篇。
        let blank = hit("openalex", "W5", None, Some("  "));
        assert!(resolve_pdf_url(&blank).is_none());
        let none = hit("dblp", "W6", None, None);
        assert!(resolve_pdf_url(&none).is_none());
    }

    #[test]
    fn ingested_pdf_lands_as_finalized_material() {
        let root = temp_root();
        let ingested = ingest_pdf_bytes_at(
            &root,
            "run-1",
            "openalex",
            "W123",
            "Microplastics in surface water",
            &minimal_pdf_bytes(),
        )
        .unwrap();
        assert_eq!(ingested.file_path, "paper.pdf");
        assert!(!ingested.package_id.is_empty());

        let package = materials::read_at(&root, &ingested.package_id, &material_project()).unwrap();
        assert!(package.ready);
        assert_eq!(package.files.len(), 1);
        assert_eq!(package.files[0].format, "pdf");
        assert_eq!(package.files[0].status, "on-demand");

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[tokio::test]
    async fn orchestration_collects_success_failure_and_skip() {
        let root = temp_root();
        let hits = vec![
            hit("openalex", "W-ok", None, Some("https://a.org/ok.pdf")),
            hit("openalex", "W-bad", None, Some("https://a.org/bad.pdf")),
            hit("dblp", "W-skip", None, None),
        ];
        let outcome = ingest_snapshot_papers_at(&root, "run-2", &hits, |url: String| async move {
            if url.contains("bad") {
                Err(crate::error::anyhow!("boom"))
            } else {
                Ok(minimal_pdf_bytes())
            }
        })
        .await;
        assert_eq!(outcome.ingested.len(), 1);
        assert_eq!(outcome.ingested[0].paper_id, "W-ok");
        assert_eq!(outcome.failures.len(), 1);
        assert_eq!(outcome.failures[0].paper_id, "W-bad");
        assert!(outcome.failures[0].error.contains("boom"));
        assert_eq!(
            outcome.skipped_no_pdf,
            vec![("dblp".to_string(), "W-skip".to_string())]
        );

        // 成功的论文确实落包在传入的（测试）根下。
        let pkg = outcome.ingested[0].package_id.clone();
        assert!(
            materials::read_at(&root, &pkg, &material_project())
                .unwrap()
                .ready
        );

        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn parse_snapshot_hits_reads_papers_key() {
        let hits = vec![hit("openalex", "W1", Some("2401.1"), None)];
        let snapshot = serde_json::json!({
            "version": 1,
            "input": "microplastics",
            "papers": hits,
        });
        let parsed = parse_snapshot_hits(&serde_json::to_string(&snapshot).unwrap()).unwrap();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].arxiv_id.as_deref(), Some("2401.1"));

        // 缺 papers 键 → 空列表，不报错。
        let empty = parse_snapshot_hits(r#"{"version":1}"#).unwrap();
        assert!(empty.is_empty());
        // 坏 JSON → 报错。
        assert!(parse_snapshot_hits("not json").is_err());
    }

    // M0 实测论文（Pattoki 微塑料）第 2 页表格的真实行，校验逻辑对着真数据跑。
    fn probe_pages() -> Vec<PageLines> {
        vec![PageLines {
            page: 2,
            lines: vec![
                "     Sample Sampling location and source                     Coordinates              MPs/L".to_string(),
                "     S-4      Al-Noor City null water, NH-5                  31°2′3″N, 73°50′57″E 0".to_string(),
                "     S-6      Kashif Chowk running canal water               31°0′48″N, 73°51′44″E 10".to_string(),
                "     S-7      Purani Mandi filtration plant                  31°1′0″N, 73°51′4″E      0".to_string(),
                "     S-9      UVAS Pattoki standing surface water            31°3′41″N, 73°51′57″E 12".to_string(),
                "     S-10     Chak 34 Mundaiki standing swamp water          31°3′28″N, 73°51′9″E 15".to_string(),
            ],
        }]
    }

    #[test]
    fn normalize_folds_dashes_primes_and_micro() {
        assert_eq!(normalize_for_verify("1.2–8.3"), "1.2-8.3");
        assert_eq!(normalize_for_verify("31°1′15″N"), "31°1'15\"n");
        assert_eq!(normalize_for_verify("6 µm and  6μm"), "6 μm and 6μm");
        assert_eq!(normalize_for_verify("MPs/L"), "mps/l");
    }

    #[test]
    fn verify_value_against_real_table_rows() {
        let pages = probe_pages();

        // 正确值：采样点锚定到正确行。
        let hit = verify_value(&pages, Some(2), "S-6", "10", "MPs/L").unwrap();
        assert_eq!((hit.page, hit.line), (2, 3));
        assert!(hit.excerpt.contains("Kashif Chowk"));

        // 幻觉值：编造的 60 被拦截。
        assert!(verify_value(&pages, Some(2), "S-6", "60", "MPs/L").is_none());

        // 单位不对（页内没有该单位）→ 整页跳过。
        assert!(verify_value(&pages, Some(2), "S-6", "10", "items/L").is_none());

        // 不填单位 → 不做单位检查。
        assert!(verify_value(&pages, Some(2), "S-6", "10", "").is_some());

        // AI 报错了页码也能回落到其他页找到。
        assert!(verify_value(&pages, Some(9), "S-6", "10", "MPs/L").is_some());

        // S-10 的值 15 锚到 S-10 行，而不是 S-6 行里撞形的 10。
        let hit = verify_value(&pages, Some(2), "S-10", "15", "MPs/L").unwrap();
        assert_eq!(hit.line, 6);
    }

    #[test]
    fn value_boundaries_reject_substring_hits() {
        let pages = probe_pages();
        // "10" 不能被 "S-10" 或坐标里的数字冒充：采样点不匹配的页内行不候选。
        // S-4 行只有 0，S-6 行才是 10。
        let hit = verify_value(&pages, Some(2), "S-6", "10", "").unwrap();
        assert!(hit.excerpt.contains("S-6"));
        // 采样点瞎编时退化为全页找，仍要求词边界："0" 能匹配 S-4 行尾。
        let hit = verify_value(&pages, Some(2), "", "0", "").unwrap();
        assert!(hit.excerpt.contains("S-4"));
    }

    #[test]
    fn parse_llm_rows_handles_fenced_and_plain_output() {
        let plain = r#"[{"sample":"S-6","values":{"value":"10","unit":"MPs/L"},"page":2}]"#;
        assert_eq!(parse_llm_rows(plain).unwrap().len(), 1);

        let fenced = "```json\n[{\"sample\":\"S-6\",\"values\":{\"value\":10},\"page\":2}]\n```";
        let rows = parse_llm_rows(fenced).unwrap();
        assert_eq!(rows[0].values["value"], serde_json::json!(10));

        assert!(parse_llm_rows("没有数组").is_err());
        assert!(parse_llm_rows("[{broken}]").is_err());
    }

    #[test]
    fn rows_to_records_marks_unverified_without_location() {
        use crate::store::extractions::{EXTRACTION_VERIFY_UNVERIFIED, EXTRACTION_VERIFY_VERIFIED};
        let pages = probe_pages();
        let paper = IngestedPaper {
            source: "openalex".into(),
            paper_id: "W123".into(),
            title: "probe".into(),
            package_id: "pkg".into(),
            source_id: "SRC-1".into(),
            file_path: "paper.pdf".into(),
        };
        let rows = vec![
            LlmRow {
                sample: "S-6".into(),
                values: serde_json::from_str(
                    r#"{"value":"10","unit":"MPs/L","medium":"running canal water"}"#,
                )
                .unwrap(),
                page: Some(2),
            },
            LlmRow {
                sample: "S-6".into(),
                values: serde_json::from_str(r#"{"value":"60","unit":"MPs/L"}"#).unwrap(),
                page: Some(2),
            },
        ];
        let records = rows_to_records(&pages, &rows, "run-1", &paper, "微塑料浓度");
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].verify_status, EXTRACTION_VERIFY_VERIFIED);
        assert_eq!(records[0].line_start, 3);
        assert!(records[0].excerpt.contains("Kashif"));
        assert_eq!(records[0].medium, "running canal water");
        assert_eq!(records[1].verify_status, EXTRACTION_VERIFY_UNVERIFIED);
        assert_eq!(records[1].line_start, 0);
        assert!(records[1].excerpt.is_empty());
    }

    #[test]
    fn parse_columns_validates_shape() {
        let ok = parse_columns(r#"[{"key":"value","label":"浓度"},{"key":"unit","label":"单位"}]"#)
            .unwrap();
        assert_eq!(ok.len(), 2);
        assert!(parse_columns("[]").is_err());
        assert!(parse_columns(r#"[{"key":"","label":"x"}]"#).is_err());
        assert!(parse_columns("not json").is_err());
    }

    #[test]
    fn prompt_contains_query_columns_and_page_markers() {
        let columns = parse_columns(r#"[{"key":"value","label":"浓度"}]"#).unwrap();
        let pages = probe_pages();
        let prompt = build_extraction_prompt("微塑料浓度", &columns, &pages);
        assert!(prompt.contains("研究诉求：微塑料浓度"));
        assert!(prompt.contains("value=浓度"));
        assert!(prompt.contains("=== 第2页 ==="));
        assert!(prompt.contains("1: "));
        assert!(prompt.contains("只输出 JSON 数组"));
    }
}
