//! 论文正文优先使用可回收的开放文本缓存，历史材料包只读兼容。
mod discovery;
pub(crate) use discovery::import_html;
mod measurement;
mod methods;
use super::paper_cache::{self, Text};
use std::future::Future;
#[cfg(test)]
use std::path::Path;

use crate::client::{fetch_openalex_work, fetch_unpaywall_work, paper_pdf_url, LitHit};
use crate::error::Result;
use crate::local::materials;
#[cfg(test)]
use crate::local::materials::Package;
use crate::store::extractions::{
    EVIDENCE_BASIS_ABSTRACT, EVIDENCE_BASIS_FULLTEXT, EXTRACTION_PROJECT_ID,
};

#[cfg(test)]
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

#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IngestFailure {
    pub source: String,
    pub paper_id: String,
    pub title: String,
    pub error: String,
}

#[cfg(test)]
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
#[cfg(test)]
pub(crate) fn ingest_pdf_bytes_at(
    root: &Path,
    _run_id: &str,
    source: &str,
    paper_id: &str,
    title: &str,
    bytes: &[u8],
) -> Result<IngestedPaper> {
    let project = material_project();
    let package: Package = materials::create_at(root, project)?;
    let ingested = (|| -> Result<IngestedPaper> {
        materials::upload_at(root, &package.id, project, PAPER_FILE_PATH, bytes)?;
        let sealed = materials::finalize_at(root, &package.id, project)?;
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

#[cfg(test)]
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

/// 跨任务稳定的论文缓存 key：arXiv 优先，其次 DOI，最后来源 id。
pub(crate) fn paper_cache_key(hit: &LitHit) -> String {
    if let Some(arxiv) = hit
        .arxiv_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return format!("arxiv:{arxiv}");
    }
    if let Some(doi) = hit.doi.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return format!("doi:{}", doi.to_lowercase());
    }
    format!("id:{}", hit.id.trim())
}

/// 用现有 Unpaywall 客户端查严格 PDF 直链（优先 url_for_pdf，不直接拿落地页当 PDF）。
pub(crate) async fn lookup_unpaywall_pdf_url(doi: &str) -> Option<String> {
    let work = fetch_unpaywall_work(doi.trim()).await.ok().flatten()?;
    let loc = work.best_oa_location?;
    let clean = |opt: &Option<String>| {
        opt.as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    clean(&loc.url_for_pdf).or_else(|| {
        let landing = clean(&loc.url_for_landing_page);
        let plain = clean(&loc.url);
        if plain.is_some() && plain != landing {
            plain
        } else {
            None
        }
    })
}

/// 把底层下载报错翻成短中文原因，供论文清单状态列展示（不再把英文 URL 堆进 error 横幅）。
pub(crate) fn short_download_error(raw: &str) -> String {
    let lower = raw.to_lowercase();
    if lower.contains("403") || lower.contains("forbidden") {
        "出版方拒绝免费下载（403）".to_string()
    } else if lower.contains("404") || lower.contains("not found") {
        "原文链接不存在（404）".to_string()
    } else if lower.contains("timeout") || lower.contains("timed out") {
        "下载超时".to_string()
    } else if lower.contains("content-type")
        || lower.contains("non-pdf")
        || lower.contains("not a pdf")
        || lower.contains("did not return a pdf")
    {
        "链接返回网页而非 PDF".to_string()
    } else if lower.contains("error sending request") || lower.contains("connect") {
        "网络连接失败".to_string()
    } else {
        format!("下载失败（{}）", raw.chars().take(40).collect::<String>())
    }
}

fn missing_work_id(hit: &LitHit) -> Option<&str> {
    if hit.doi.as_deref().is_some_and(|s| !s.trim().is_empty()) {
        return None;
    }
    let id = hit
        .openalex_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(hit.id.trim());
    let id = id.strip_prefix("https://openalex.org/").unwrap_or(id);
    let digits = id.strip_prefix('W')?;
    (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())).then_some(id)
}

fn apply_dois(hits: &mut [LitHit], found: &std::collections::HashMap<String, String>) -> usize {
    let mut n = 0;
    for hit in hits {
        if let Some(doi) = missing_work_id(hit).and_then(|id| found.get(id)) {
            if doi.starts_with("10.")
                && doi
                    .split_once('/')
                    .is_some_and(|(_, suffix)| !suffix.is_empty())
                && !doi.contains(char::is_whitespace)
            {
                hit.doi = Some(doi.clone());
                n += 1;
            }
        }
    }
    n
}

/// Resolve by exact work ID before checking the negative cache. Preserve order, identity and scope.
pub(crate) async fn enrich_dois(hits: &mut [LitHit]) -> usize {
    let ids: Vec<_> = hits
        .iter()
        .filter_map(missing_work_id)
        .map(str::to_string)
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    let mut found = std::collections::HashMap::new();
    for batch in ids.chunks(25) {
        for _ in 0..2 {
            if let Ok(Ok(map)) = tokio::time::timeout(
                std::time::Duration::from_secs(12),
                crate::client::openalex_dois(batch),
            )
            .await
            {
                found.extend(map);
                if batch.iter().all(|id| found.contains_key(id)) {
                    break;
                }
            }
        }
    }
    apply_dois(hits, &found)
}

fn openalex_lookup_key(hit: &LitHit) -> Option<String> {
    if let Some(id) = hit
        .openalex_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Some(id.to_string());
    }
    if let Some(doi) = hit.doi.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        return Some(doi.to_string());
    }
    let raw = hit.id.trim();
    if let Some(rest) = raw.strip_prefix('W') {
        if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()) {
            return Some(raw.to_string());
        }
    }
    None
}

async fn lookup_openalex_locations(hit: &LitHit) -> Vec<String> {
    let Some(key) = openalex_lookup_key(hit) else {
        return Vec::new();
    };
    match tokio::time::timeout(std::time::Duration::from_secs(8), fetch_openalex_work(&key)).await {
        Ok(Ok(Some(work))) => work.fulltext_locations(),
        _ => Vec::new(),
    }
}

/// 同一篇的并发请求合并。限制同时下载与解析数，避免多份大型 PDF 占用内存。
pub(crate) async fn prepare_paper_fulltext(
    store: &crate::store::Store,
    hit: &LitHit,
    refresh: bool,
) -> Result<(Text, paper_cache::Pin), String> {
    static LOCKS: [tokio::sync::Mutex<()>; 128] =
        [const { tokio::sync::Mutex::const_new(()) }; 128];
    static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(3);
    use std::hash::{Hash, Hasher};
    let key = paper_cache_key(hit);
    let mut h = std::hash::DefaultHasher::new();
    key.hash(&mut h);
    let _lock = LOCKS[h.finish() as usize % LOCKS.len()].lock().await;
    let pin = paper_cache::Pin::acquire(&key);
    let failure_key = discovery::failure_key(&key, hit);
    if !refresh {
        if let Some(Ok(text)) = paper_cache::get(&key) {
            return Ok((text, pin));
        }
        if let Some(Err(reason)) = paper_cache::get(&failure_key) {
            return Err(reason);
        }
    }
    let _slot = SLOTS
        .acquire()
        .await
        .map_err(|_| "正文任务已关闭".to_string())?;
    let result = retrieve_text(store, hit, &key, refresh).await;
    if let Err(e) = paper_cache::put(if result.is_ok() { &key } else { &failure_key }, &result) {
        eprintln!("[paper-cache] {e}");
    }
    result.map(|text| (text, pin))
}

async fn retrieve_text(
    store: &crate::store::Store,
    hit: &LitHit,
    key: &str,
    refresh: bool,
) -> Result<Text, String> {
    use std::time::Duration;
    if !refresh {
        if let Ok(Some(cached)) = store.get_paper_package_cache(key) {
            if let Ok(pages) = load_package_pages(
                store,
                &cached.package_id,
                material_project(),
                &cached.source_id,
            )
            .await
            {
                if !pages.is_empty() {
                    return Ok(Text {
                        pages,
                        source_id: cached.source_id,
                        package_id: cached.package_id,
                        basis: EVIDENCE_BASIS_FULLTEXT.into(),
                    });
                }
            }
        }
    }
    if let Some(doi) = hit
        .doi
        .as_deref()
        .filter(|_| hit.arxiv_id.as_deref().unwrap_or("").is_empty())
    {
        // Give structured text a head start. A slow XML service must not block a
        // working PDF link, or be abandoned just because a publisher returned 403.
        let xml = tokio::time::timeout(Duration::from_secs(45), paper_cache::europe_pmc(doi));
        tokio::pin!(xml);
        if let Ok(result) = tokio::time::timeout(Duration::from_secs(5), &mut xml).await {
            if let Ok(Ok(text)) = result {
                return Ok(text);
            }
            return discovery::retrieve(store, hit, key, refresh).await;
        }
        let pdf = discovery::retrieve(store, hit, key, refresh);
        tokio::pin!(pdf);
        return tokio::select! {
            result=&mut xml=>match result{Ok(Ok(text))=>Ok(text),_=>pdf.await},
            result=&mut pdf=>match result{
                Ok(text)=>Ok(text),
                Err(reason)=>match xml.await{Ok(Ok(text))=>Ok(text),_=>Err(reason)}
            }
        };
    }
    discovery::retrieve(store, hit, key, refresh).await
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

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub(crate) struct ColumnDef {
    pub key: String,
    pub label: String,
    #[serde(default)]
    pub desc: String,
}

pub(crate) fn parse_columns(columns_json: &str) -> Result<Vec<ColumnDef>> {
    let defs: Vec<ColumnDef> = serde_json::from_str(columns_json)?;
    if defs.is_empty() {
        return Err(crate::error::anyhow!("columns must not be empty"));
    }
    if defs.len() > 16 {
        return Err(crate::error::anyhow!("too many columns (max 16)"));
    }
    let mut seen = std::collections::HashSet::new();
    for def in &defs {
        if def.key.trim().is_empty() || def.label.trim().is_empty() {
            return Err(crate::error::anyhow!(
                "column key and label must not be empty"
            ));
        }
        if def.key.chars().count() > 64 || def.label.chars().count() > 64 {
            return Err(crate::error::anyhow!("column key/label too long"));
        }
        if !seen.insert(def.key.trim().to_string()) {
            return Err(crate::error::anyhow!("duplicate column key '{}'", def.key));
        }
    }
    Ok(defs)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub(crate) struct PageLines {
    pub page: i64,
    pub lines: Vec<String>,
}

/// 页内段落：按空行切分的文本块。抽取与回验都以段为单位（细化到段落级证据），
/// 行区间供原文弹层按段高亮。
#[derive(Debug, Clone)]
pub(crate) struct Paragraph {
    /// 页内段号，从 1 开始。
    pub index: i64,
    /// 该段占据的页内行区间（1 起始，含端点）。
    pub start_line: i64,
    pub end_line: i64,
    pub text: String,
}

fn make_paragraph(lines: &[String], start: usize, end: usize, index: i64) -> Paragraph {
    let text = lines[start..=end]
        .iter()
        .map(|line| line.trim())
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    Paragraph {
        index,
        start_line: start as i64 + 1,
        end_line: end as i64 + 1,
        text,
    }
}

impl PageLines {
    pub(crate) fn paragraphs(&self) -> Vec<Paragraph> {
        let mut out: Vec<Paragraph> = Vec::new();
        let mut start: Option<usize> = None;
        for (index, line) in self.lines.iter().enumerate() {
            let blank = line.trim().is_empty();
            // -layout 排版里表格列间隙是大段空格：这样的行单独成段（行级证据），
            // 散文块仍按空行切段（段落级证据）。
            let table_row = !blank && is_table_row(line);
            if blank || table_row {
                if let Some(begin) = start.take() {
                    push_paragraph(&mut out, &self.lines, begin, index.saturating_sub(1));
                }
            }
            if table_row {
                push_paragraph(&mut out, &self.lines, index, index);
            } else if !blank && start.is_none() {
                start = Some(index);
            }
        }
        if let Some(begin) = start.take() {
            let end = self.lines.len().saturating_sub(1);
            push_paragraph(&mut out, &self.lines, begin, end);
        }
        out
    }
}

fn push_paragraph(out: &mut Vec<Paragraph>, lines: &[String], start: usize, end: usize) {
    if start > end || end >= lines.len() {
        return;
    }
    out.push(make_paragraph(lines, start, end, out.len() as i64 + 1));
}

/// 含 4+ 连续空格的行视为表格行（列间隙），单独成段保住行级定位精度。
fn is_table_row(line: &str) -> bool {
    line.trim().contains("    ")
}

/// 校验前的文本归一化：小写 + M0 实测出的花符号折叠（各类横杠、分秒符、
/// 弯引号、微号、上标数字、千分位逗号）+ 空白压缩。不加新依赖，覆盖论文
/// 文本够用；两侧（页文本与待验值）走同一归一化。
pub(crate) fn normalize_for_verify(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut pending_space = true;
    let mut prev_digit = false;
    for ch in text.chars().flat_map(char::to_lowercase) {
        // 千分位逗号（数字之间的 ','）直接丢掉；论文里普通逗号后必跟空格，
        // 词边界检查不受影响，待验数值归一化后也不含逗号。
        if ch == ',' && prev_digit {
            continue;
        }
        let mapped = match ch {
            '\u{2010}' | '\u{2011}' | '\u{2012}' | '\u{2013}' | '\u{2014}' | '\u{2015}'
            | '\u{2212}' | '⁻' => '-',
            '\u{2032}' | '\u{2018}' | '\u{2019}' => '\'',
            '\u{2033}' | '\u{201c}' | '\u{201d}' => '"',
            '\u{00b5}' => '\u{03bc}',
            '\u{00b9}' => '1',
            '\u{00b2}' => '2',
            '\u{00b3}' => '3',
            '\u{2070}' => '0',
            '\u{2074}' => '4',
            '\u{2075}' => '5',
            '\u{2076}' => '6',
            '\u{2077}' => '7',
            '\u{2078}' => '8',
            '\u{2079}' => '9',
            c if c.is_whitespace() => ' ',
            c => c,
        };
        prev_digit = mapped.is_ascii_digit();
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
    let out = out.trim_end().to_string();
    // ± 与横杠两侧的空格排版不稳定（「3 ± 5」/「3±5」、「0 – 0.7」/「0-0.7」），压实再比对。
    out.replace(" ± ", "±")
        .replace("± ", "±")
        .replace(" ±", "±")
        .replace(" - ", "-")
        .replace("- ", "-")
        .replace(" -", "-")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LocatedValue {
    pub page: i64,
    pub line: i64,
    pub line_end: i64,
    pub excerpt: String,
}

/// 数值和单位必须由同一处证据支持。无单位的描述列按原文短语定位。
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
        if !normalized_unit.is_empty() {
            if let Some(loc) =
                measurement::locate(page, &needle, &normalized_unit, &normalized_sample)
            {
                return Some(loc);
            }
            continue;
        }
        let paragraphs = page.paragraphs();
        // 采样点锚定：优先盯含采样点的段；哪段都不含再退全部段。
        let mut candidates: Vec<&Paragraph> = paragraphs.iter().collect();
        if !normalized_sample.is_empty() {
            let anchored: Vec<&Paragraph> = paragraphs
                .iter()
                .filter(|para| {
                    value_occurs_with_boundaries(
                        &normalize_for_verify(&para.text),
                        &normalized_sample,
                    )
                })
                .collect();
            if !anchored.is_empty() {
                candidates = anchored;
            }
        }
        for para in candidates {
            if value_occurs_with_boundaries(&normalize_for_verify(&para.text), &needle) {
                return Some(LocatedValue {
                    page: page.page,
                    line: para.start_line,
                    line_end: para.end_line,
                    excerpt: para.text.clone(),
                });
            }
        }
        // 表格单元格被排版折行时数值会横跨两行：整页流动文本再试。
        if let Some(loc) = verify_in_flowed_page(page, &needle, &normalized_sample, 1) {
            return Some(loc);
        }
        // 采样点约束把整页都排除了（站名与数值在排版上分居两个列块）时，
        // 无单位的描述列按短语定位。
        if !normalized_sample.is_empty() {
            if let Some(loc) = verify_in_flowed_page(page, &needle, "", 3) {
                return Some(loc);
            }
        }
    }
    None
}

/// 整页流动文本回验：整页先做一次归一化（折行空格与跨行 ±/横杠压实一并处理），
/// 命中位置用逐行偏移反推行号；命中若给了采样点，要求采样点出现在命中行
/// 前后 sample_radius 行内（保持归属约束）。
fn verify_in_flowed_page(
    page: &PageLines,
    needle: &str,
    sample: &str,
    sample_radius: usize,
) -> Option<LocatedValue> {
    let flowed = normalize_for_verify(&page.lines.join("\n"));
    let mut offsets: Vec<usize> = Vec::with_capacity(page.lines.len());
    let mut from = 0usize;
    for line in &page.lines {
        let individual = normalize_for_verify(line);
        let at = flowed[from..]
            .find(individual.as_str())
            .map(|pos| from + pos)
            .unwrap_or(from);
        offsets.push(at);
        from = at + individual.len();
    }
    let mut start = 0;
    while let Some(pos) = flowed[start..].find(needle) {
        let at = start + pos;
        let after = at + needle.len();
        if !boundary_ok_at(&flowed, at, needle.len()) {
            start = at + flowed[at..].chars().next().map_or(1, char::len_utf8);
            continue;
        }
        let line_index = offsets.partition_point(|&off| off <= at).saturating_sub(1);
        if !sample.is_empty() {
            let from = line_index.saturating_sub(sample_radius);
            let to = (line_index + sample_radius).min(page.lines.len().saturating_sub(1));
            let window = page.lines[from..=to].join(" ");
            if !value_occurs_with_boundaries(&normalize_for_verify(&window), sample) {
                start = at + flowed[at..].chars().next().map_or(1, char::len_utf8);
                continue;
            }
        }
        let end_index = offsets
            .partition_point(|&off| off < after)
            .saturating_sub(1)
            .min(page.lines.len().saturating_sub(1));
        let excerpt = if end_index > line_index {
            page.lines[line_index..=end_index].join("  ")
        } else {
            page.lines[line_index].clone()
        };
        return Some(LocatedValue {
            page: page.page,
            line: line_index as i64 + 1,
            line_end: end_index as i64 + 1,
            excerpt,
        });
    }
    None
}

/// 命中位置 `at..at+len` 是否满足词边界：前后不能是数字，也不能是数字与小数点之间的
/// 小数点；句末句号（如 `ratio of 1.83.`）后面是空白或句尾，允许命中。
fn boundary_ok_at(line: &str, at: usize, len: usize) -> bool {
    let before_ok = match line[..at].chars().next_back() {
        None => true,
        Some(c) if c.is_ascii_digit() => false,
        Some('.') => line[..at - 1]
            .chars()
            .next_back()
            .is_none_or(|prev| !prev.is_ascii_digit()),
        Some(_) => true,
    };
    let after = at + len;
    let mut after_iter = line[after..].chars();
    let after_ok = match after_iter.next() {
        None => true,
        Some(c) if c.is_ascii_digit() => false,
        Some('.') => after_iter.next().is_none_or(|next| !next.is_ascii_digit()),
        Some(_) => true,
    };
    before_ok && after_ok
}

fn value_occurs_with_boundaries(line: &str, needle: &str) -> bool {
    let mut start = 0;
    while let Some(pos) = line[start..].find(needle) {
        let at = start + pos;
        if boundary_ok_at(line, at, needle.len()) {
            return true;
        }
        start = at + line[at..].chars().next().map_or(1, char::len_utf8);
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
    #[serde(default)]
    pub para: Option<i64>,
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

/// 段落块：以原文块为召回与展示的基本单位（带页码与行区间）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ChunkRef {
    pub page: i64,
    pub start_line: i64,
    pub end_line: i64,
    pub text: String,
}

const RECALL_CHAR_THRESHOLD: usize = 40 * 1024;
const RECALL_CHUNK_THRESHOLD: usize = 80;
const RECALL_MAX_PROMPT_CHARS: usize = 64 * 1024;
const RECALL_PER_COLUMN: usize = 10;
const RECALL_FOR_QUERY: usize = 12;

fn keywords_for(text: &str) -> Vec<String> {
    // 中英跨语召回：中文列名/问题在英文论文原文里直接字面无命中，先补常见英文同义词。
    const SYNONYMS: [(&str, &[&str]); 18] = [
        ("浓度", &["concentration", "concentrations", "abundance"]),
        ("丰度", &["abundance", "concentration"]),
        ("含量", &["content", "concentration", "level"]),
        ("单位", &["items", "particles", "unit", "mg"]),
        ("采样", &["sampling", "sampled", "sample", "trawl", "sites"]),
        ("样品", &["sample", "samples"]),
        ("样本", &["sample", "samples", "n="]),
        (
            "方法",
            &["method", "sampling", "mesh", "filtration", "pump"],
        ),
        (
            "检测",
            &[
                "detection",
                "analysis",
                "ftir",
                "raman",
                "microscope",
                "identification",
            ],
        ),
        (
            "技术",
            &["technique", "analysis", "spectroscopy", "ftir", "raman"],
        ),
        ("数值", &["mean", "averaged", "average", "range", "value"]),
        ("指标", &["indicator", "index", "rate", "ratio", "metric"]),
        ("参数", &["parameter", "parameters", "setting"]),
        ("周期", &["period", "window", "days", "lookback"]),
        ("收益", &["return", "returns", "profit", "sharpe"]),
        ("夏普", &["sharpe"]),
        ("准确", &["accuracy", "precision", "performance"]),
        ("国家", &["country", "countries", "region"]),
    ];
    let mut out: Vec<String> = Vec::new();
    for (zh, words) in SYNONYMS {
        if text.contains(zh) {
            for w in words {
                let ws = w.to_string();
                if !out.contains(&ws) {
                    out.push(ws);
                }
            }
        }
    }
    let mut cleaned = text.to_string();
    for phrase in [
        "原文",
        "照抄",
        "只写",
        "不要带",
        "写在",
        "保留",
        "不换算",
        "不取平均",
        "不自行概括",
        "不推断",
        "必须写明",
        "给抽取模型",
        "一句话说明",
        "如：",
        "例如",
        "不要输出",
        "数值本身",
    ] {
        cleaned = cleaned.replace(phrase, " ");
    }
    let lower = cleaned.to_lowercase();
    const STOPWORDS: [&str; 24] = [
        "the", "and", "for", "with", "from", "that", "this", "only", "each", "are", "was", "were",
        "not", "all", "per", "more", "than", "into", "such", "they", "their", "where", "which",
        "when",
    ];
    for w in lower.split(|c: char| !c.is_ascii_alphanumeric()) {
        if w.len() >= 3 && !STOPWORDS.contains(&w) && !out.iter().any(|x| x == w) {
            out.push(w.to_string());
        }
    }
    let mut run = String::new();
    let flush = |run: &mut String, out: &mut Vec<String>| {
        let chars: Vec<char> = run.chars().collect();
        if chars.len() == 2 {
            let s: String = chars.iter().collect();
            if !out.contains(&s) {
                out.push(s);
            }
        } else if chars.len() >= 3 {
            for pair in chars.windows(2) {
                let s: String = pair.iter().collect();
                if !out.contains(&s) {
                    out.push(s);
                }
            }
            if chars.len() <= 4 {
                let whole: String = chars.iter().collect();
                if !out.contains(&whole) {
                    out.push(whole);
                }
            }
        }
        run.clear();
    };
    for ch in cleaned.chars() {
        if ('\u{4e00}'..='\u{9fff}').contains(&ch) {
            run.push(ch);
        } else {
            flush(&mut run, &mut out);
        }
    }
    flush(&mut run, &mut out);
    out.truncate(48);
    out
}

fn is_bibliography_like(raw: &str, norm: &str) -> bool {
    norm.contains("doi.org/10.")
        || raw.matches("et al").count() >= 2
        || raw.matches("https://").count() >= 3
        || (raw.matches('[').count() >= 4 && raw.chars().any(|c| c.is_ascii_digit()))
}

fn is_numeric_column(col: &ColumnDef) -> bool {
    col.key == "value"
        || col.label.contains("数值")
        || col.label.contains("浓度")
        || col.label.contains("指标")
        || col.label.contains("率")
        || col.label.contains("参数")
        || col.label.contains("均值")
        || col.label.contains("样本")
}

fn column_recall_score(chunk: &ChunkRef, norm: &str, kws: &[String], numeric: bool) -> i32 {
    if kws.is_empty() {
        return 0;
    }
    let mut score: i32 = kws.iter().filter(|k| norm.contains(k.as_str())).count() as i32 * 2;
    if score == 0 {
        return 0;
    }
    if numeric {
        if chunk.text.chars().any(|c| c.is_ascii_digit()) {
            score += 3;
        }
        let lower = chunk.text.to_lowercase();
        if [
            "%",
            "/",
            "±",
            "mg",
            "m3",
            "m³",
            "items",
            "particles",
            "fold",
            "sd",
        ]
        .iter()
        .any(|u| lower.contains(u))
        {
            score += 2;
        }
    }
    if is_bibliography_like(&chunk.text, norm) {
        score /= 4;
    }
    score
}

fn format_chunks(chunks: &[ChunkRef]) -> String {
    chunks
        .iter()
        .map(|c| {
            format!(
                "【第{}页·第{}-{}行】{}",
                c.page, c.start_line, c.end_line, c.text
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// 按列问题召回相关段落块：对短论文保留全部块；长文/多表论文按每列关键词
/// 分别召回 Top-N 块取并集，避免把无关站点信息表等成批塞给模型凑数。
pub(crate) fn recall_chunks(
    pages: &[PageLines],
    query: &str,
    columns: &[ColumnDef],
) -> Vec<ChunkRef> {
    let all: Vec<ChunkRef> = pages
        .iter()
        .flat_map(|page| {
            page.paragraphs().into_iter().map(|p| ChunkRef {
                page: page.page,
                start_line: p.start_line,
                end_line: p.end_line,
                text: p.text,
            })
        })
        .filter(|c| !c.text.trim().is_empty())
        .collect();
    if all.is_empty() {
        return all;
    }
    let total_chars: usize = all.iter().map(|c| c.text.chars().count() + 24).sum();
    if total_chars <= RECALL_CHAR_THRESHOLD && all.len() <= RECALL_CHUNK_THRESHOLD {
        return all;
    }

    let norms: Vec<String> = all.iter().map(|c| normalize_for_verify(&c.text)).collect();
    let query_kws = keywords_for(query);
    let col_kws: Vec<(Vec<String>, bool)> = columns
        .iter()
        .map(|col| {
            let kws = keywords_for(&format!("{} {}", col.label, col.desc));
            (kws, is_numeric_column(col))
        })
        .collect();

    let mut picked = std::collections::BTreeSet::new();
    for (kws, numeric) in &col_kws {
        let mut scored: Vec<(i32, usize)> = all
            .iter()
            .enumerate()
            .map(|(i, c)| (column_recall_score(c, &norms[i], kws, *numeric), i))
            .filter(|(s, _)| *s > 0)
            .collect();
        scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        for (_, i) in scored.into_iter().take(RECALL_PER_COLUMN) {
            picked.insert(i);
        }
    }
    if !query_kws.is_empty() {
        let mut q_scored: Vec<(i32, usize)> = norms
            .iter()
            .enumerate()
            .map(|(i, n)| {
                let hit = query_kws.iter().filter(|k| n.contains(k.as_str())).count() as i32;
                (hit, i)
            })
            .filter(|(s, _)| *s > 0)
            .collect();
        q_scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
        for (_, i) in q_scored.into_iter().take(RECALL_FOR_QUERY) {
            picked.insert(i);
        }
    }

    let mut chosen: Vec<ChunkRef> = picked.into_iter().map(|i| all[i].clone()).collect();
    if chosen.is_empty() {
        chosen = all
            .iter()
            .filter(|c| !is_bibliography_like(&c.text, &normalize_for_verify(&c.text)))
            .take(24)
            .cloned()
            .collect();
    }

    let mut out = Vec::new();
    let mut used = 0usize;
    for c in chosen {
        let cost = c.text.chars().count() + 24;
        if used + cost > RECALL_MAX_PROMPT_CHARS && !out.is_empty() {
            continue;
        }
        used += cost;
        out.push(c);
    }
    out
}

pub(crate) fn build_extraction_prompt(
    query: &str,
    columns: &[ColumnDef],
    chunks: &[ChunkRef],
) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "研究诉求：{query}\n\n要抽取的字段（key=含义）：\n"
    ));
    for def in columns {
        if def.desc.trim().is_empty() {
            out.push_str(&format!("- {}={}\n", def.key, def.label));
        } else {
            out.push_str(&format!(
                "- {}={}（{}）\n",
                def.key,
                def.label,
                def.desc.trim()
            ));
        }
    }
    out.push_str(
        "\n规则：\n\
        1. 只输出 JSON 数组，不要输出任何其他文字；整篇没找到符合要求的观测就返回 []。\n\
        2. 每个对象形如 {\"sample\": \"...\", \"values\": {\"<key>\": \"<原文值>\", ...}, \"page\": <页码>}；sample 是该条观测的对象/样品，没有就留空字符串。\n\
        3. 方法、技术、地点等描述列逐列独立抽取，逐字复制原文短语，每条单独成行，无需数值。只抽与研究诉求直接相关的本文观测或实验/调查结果：引言和讨论里引述其他研究的数字不要抽。\n\
        4. 严禁把站点经纬度/编号信息表、作者信息、基金号、图表刻度或参考文献里的数字当成指标观测值。\n\
        5. 仅对数值观测：数值与对应单位必须在同一段原文里同时出现；value 只写数值本身（不带单位），unit 只写单位符号。找不到同段单位就不要硬猜，宁可不返回该行。\n\
        6. value 必须有数字，未检出或低于检测限等纯文字不填入数值列。数值逐字照抄原文（区间、≥、±误差完整照抄，不能以 ± 结尾，不得拿邻句单位），不换算、不推测；page 照抄证据块标记里的页码（如【第6页·第5-17行】填 6）。\n\n论文候选段落块（按关键词从全文挑出，非全文）：\n",
    );
    out.push_str(&format_chunks(chunks));
    out.push('\n');
    out
}

/// 抽取后、落库前的行：定位与逐字回验结果随原始行一起走，供归属判定和落库复用。
pub(crate) struct LocatedRow<'a> {
    pub row: &'a LlmRow,
    pub page: i64,
    pub line: i64,
    pub line_end: i64,
    pub excerpt: String,
    pub verified: bool,
}

/// 逐字回验的锚定值：优先 value 列；没有（用户自定义列名）就用最长的其他
/// 单元格兜底。模型常把单位粘在数值尾巴上（「3825 ± 388.9 items/m3」），
/// 剥掉尾巴上的单位再拿去逐字回验，单位与数值一起定位。
fn anchor_value(row: &LlmRow) -> (String, String) {
    let value = row
        .values
        .get("value")
        .map(value_to_string)
        .unwrap_or_default();
    let unit = row
        .values
        .get("unit")
        .map(value_to_string)
        .unwrap_or_default();
    if value.is_empty() {
        let fallback = row
            .values
            .iter()
            .filter(|(key, _)| key.as_str() != "sample")
            .map(|(_, v)| value_to_string(v))
            .filter(|s| !s.is_empty())
            .max_by_key(|s| s.chars().count())
            .unwrap_or_default();
        return (fallback, unit);
    }
    if unit.is_empty() {
        return (value, unit);
    }
    let stripped = value
        .trim_end()
        .strip_suffix(unit.trim())
        .map(str::trim_end)
        .unwrap_or(value.trim_end())
        .to_string();
    // 剥完剩下数值本体；全剥光（value 本身就是单位）就不剥。
    if stripped.is_empty() {
        (value, unit)
    } else {
        (stripped, unit)
    }
}

pub(crate) fn locate_rows<'a>(pages: &[PageLines], rows: &'a [LlmRow]) -> Vec<LocatedRow<'a>> {
    rows.iter()
        .map(|row| {
            let (value, unit) = anchor_value(row);
            match verify_value(pages, row.page, &row.sample, &value, &unit) {
                Some(loc) => LocatedRow {
                    row,
                    page: loc.page,
                    line: loc.line,
                    line_end: loc.line_end,
                    excerpt: loc.excerpt,
                    verified: true,
                },
                None => LocatedRow {
                    row,
                    page: row.page.unwrap_or(0),
                    line: 0,
                    line_end: 0,
                    excerpt: String::new(),
                    verified: false,
                },
            }
        })
        .collect()
}

/// LLM 行 → 观测记录：泛化列值整体存 values_json；五个老格子仍从固定 key
/// 填充，保证旧数据可读；归属由二次判定填入，验不过的带行号打标留人看。
pub(crate) fn rows_to_records(
    run_id: &str,
    paper: &IngestedPaper,
    query: &str,
    located: &[LocatedRow],
    provenance: &[String],
    basis: &str,
) -> Vec<crate::store::extractions::NewExtractionRecord> {
    use crate::store::extractions::{
        NewExtractionRecord, EXTRACTION_VERIFY_UNVERIFIED, EXTRACTION_VERIFY_VERIFIED,
    };
    located
        .iter()
        .enumerate()
        .map(|(index, item)| {
            let row = item.row;
            let get = |key: &str| row.values.get(key).map(value_to_string).unwrap_or_default();
            let mut values = serde_json::Map::new();
            for (key, value) in &row.values {
                let text = value_to_string(value);
                if !text.is_empty() {
                    values.insert(key.clone(), serde_json::json!(text));
                }
            }
            if !row.sample.trim().is_empty() && !values.contains_key("sample") {
                values.insert("sample".to_string(), serde_json::json!(row.sample.trim()));
            }
            NewExtractionRecord {
                id: uuid::Uuid::new_v4().to_string(),
                run_id: run_id.to_string(),
                paper_source: paper.source.clone(),
                paper_id: paper.paper_id.clone(),
                paper_title: paper.title.clone(),
                sample: row.sample.clone(),
                indicator: query.chars().take(128).collect(),
                value_raw: get("value"),
                unit_raw: get("unit"),
                medium: get("medium"),
                method: get("method"),
                technique: get("technique"),
                page: item.page,
                line_start: item.line,
                line_end: item.line_end,
                excerpt: evidence_window(&item.excerpt, &anchor_value(row).0, 8000),
                verify_status: if item.verified {
                    EXTRACTION_VERIFY_VERIFIED.to_string()
                } else {
                    EXTRACTION_VERIFY_UNVERIFIED.to_string()
                },
                values_json: serde_json::Value::Object(values).to_string(),
                provenance: provenance
                    .get(index)
                    .cloned()
                    .unwrap_or_else(|| PROVENANCE_UNKNOWN.to_string()),
                evidence_basis: basis.to_string(),
                package_id: paper.package_id.clone(),
                source_id: paper.source_id.clone(),
            }
        })
        .collect()
}

// ---------- 归属判定：抽出的数值是本文自己的，还是引述他人研究 ----------

pub(crate) const PROVENANCE_OWN: &str = "own";
pub(crate) const PROVENANCE_CITED: &str = "cited";
pub(crate) const PROVENANCE_UNKNOWN: &str = "unknown";

fn evidence_window(text: &str, value: &str, max_chars: usize) -> String {
    let chars: Vec<char> = text.chars().collect();
    if chars.len() <= max_chars {
        return text.to_string();
    }
    let lower = text.to_lowercase();
    let needle = value.trim().to_lowercase();
    let center_char = lower
        .find(&needle)
        .filter(|idx| !needle.is_empty() && lower.is_char_boundary(*idx))
        .map(|byte_idx| lower[..byte_idx].chars().count())
        .unwrap_or(0);
    let half = max_chars / 2;
    let start = center_char.saturating_sub(half);
    let end = (start + max_chars).min(chars.len());
    let start = end.saturating_sub(max_chars);
    let slice: String = chars[start..end].iter().collect();
    if start > 0 {
        format!("…{slice}…")
    } else {
        slice
    }
}

fn build_provenance_prompt(paper_title: &str, items: &[(usize, String)]) -> String {
    let mut out = String::new();
    out.push_str(&format!(
        "论文：《{paper_title}》。下面是从这篇论文抽出的若干条数值记录，每条附所在页码、行号和该行原文。请逐条判断该数值的归属：\n\
         - own：这篇论文自己的采样/实验/调查得到的观测数据\n\
         - cited：这篇论文在引述或对比其他研究的数据\n\
         - unknown：判断不了\n\n\
         只输出 JSON 数组，形如 [{{\"i\": 0, \"p\": \"own\"}}, ...]，序号 i 与下面列的序号一致，不要输出其他文字。\n\n记录：\n"
    ));
    for (i, ctx) in items {
        out.push_str(&format!("{i}. {ctx}\n"));
    }
    out
}

fn parse_provenance(text: &str, count: usize) -> Vec<String> {
    let mut result = vec![PROVENANCE_UNKNOWN.to_string(); count];
    let trimmed = text.trim();
    let body = if trimmed.starts_with('[') {
        trimmed.to_string()
    } else {
        let (Some(start), Some(end)) = (trimmed.find('['), trimmed.rfind(']')) else {
            return result;
        };
        if end <= start {
            return result;
        }
        trimmed[start..=end].to_string()
    };
    let Ok(items) = serde_json::from_str::<Vec<serde_json::Value>>(&body) else {
        return result;
    };
    for item in items {
        let Some(index) = item.get("i").and_then(serde_json::Value::as_u64) else {
            continue;
        };
        let Ok(index) = usize::try_from(index) else {
            continue;
        };
        if index >= count {
            continue;
        }
        result[index] = match item.get("p").and_then(serde_json::Value::as_str) {
            Some(PROVENANCE_OWN) => PROVENANCE_OWN.to_string(),
            Some(PROVENANCE_CITED) => PROVENANCE_CITED.to_string(),
            _ => PROVENANCE_UNKNOWN.to_string(),
        };
    }
    result
}

async fn classify_provenance<F, Fut>(
    complete: &F,
    paper_title: &str,
    located: &[LocatedRow<'_>],
) -> Result<Vec<String>>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<String>>,
{
    if located.is_empty() {
        return Ok(Vec::new());
    }
    let items: Vec<(usize, String)> = located
        .iter()
        .enumerate()
        .map(|(i, item)| {
            let row = item.row;
            let (value, unit) = anchor_value(row);
            // 证据就用回验定位到的段落原文。
            let evidence = item.excerpt.clone();
            let where_label = if item.page > 0 {
                format!("第{}页", item.page)
            } else {
                "摘要".to_string()
            };
            let ctx = format!(
                "样品={} | 数值={} {} | {} | 原文：{}",
                row.sample.trim(),
                value,
                unit,
                where_label,
                evidence_window(&evidence, &value, 600)
            );
            (i, ctx)
        })
        .collect();
    let prompt = build_provenance_prompt(paper_title, &items);
    let text = complete(prompt).await?;
    Ok(parse_provenance(&text, located.len()))
}

// ---------- 大白话拆列：一句话 → 抽取字段 ----------

pub(crate) fn build_derive_prompt(request: &str, context: Option<&str>) -> String {
    let context_block = match context.map(str::trim).filter(|s| !s.is_empty()) {
        Some(ctx) => format!(
            "\n这批论文的标题示例（帮你判断这批论文的真实领域与常见指标，不要照抄标题）：\n{}\n",
            ctx.chars().take(3000).collect::<String>()
        ),
        None => String::new(),
    };
    format!(
        "用户想从一批学术论文里整理出一张对比清单，抽取目标原话是：\n\"{request}\"\n{context_block}\n\
         请结合这批论文的主题，拆出 3–8 个适合逐篇论文比较抽取的字段，每个字段输出：\n\
         - key：英文小写单词（可带下划线），给系统用。若拆出主数值列则其 key 用 value、对应单位列 key 用 unit；非数值主题按含义命名 key\n\
         - label：列名，简短中文（2–8 字），直接作为清单表头\n\
         - desc：给抽取模型的一句话说明，写清这一列要照抄什么；数值列写明「只写数值本身（区间、±误差照抄，不要带单位，单位写在单位列）」，单位列写明「只写单位符号，不要带数值」\n\n\
         规则：列要贴合这批论文的研究主题和用户问题，不要硬套无关的通用模板列；字段之间不重叠；数值和单位拆成两列。\n\
         只输出 JSON 数组，形如 [{{\"key\": \"value\", \"label\": \"浓度数值\", \"desc\": \"……\"}}]，不要输出其他文字。"
    )
}

pub(crate) fn parse_derived_columns(text: &str) -> Result<Vec<ColumnDef>> {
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
    #[derive(serde::Deserialize)]
    struct RawColumn {
        #[serde(default)]
        key: String,
        label: String,
        #[serde(default)]
        desc: String,
    }
    let raws: Vec<RawColumn> = serde_json::from_str(body)?;
    if raws.is_empty() || raws.len() > 12 {
        return Err(crate::error::anyhow!(
            "derived column count {} out of range 1..=12",
            raws.len()
        ));
    }
    let mut columns = Vec::with_capacity(raws.len());
    for (index, raw) in raws.into_iter().enumerate() {
        let label = raw.label.trim();
        if label.is_empty() {
            return Err(crate::error::anyhow!(
                "derived column label must not be empty"
            ));
        }
        let key = if raw.key.trim().is_empty() {
            format!("c{}", index + 1)
        } else {
            raw.key.trim().chars().take(64).collect()
        };
        columns.push(ColumnDef {
            key,
            label: label.to_string(),
            desc: raw.desc.trim().chars().take(256).collect(),
        });
    }
    let mut seen = std::collections::HashSet::new();
    for column in &columns {
        if !seen.insert(column.key.clone()) {
            return Err(crate::error::anyhow!(
                "duplicate derived column key '{}'",
                column.key
            ));
        }
    }
    Ok(columns)
}

// 描述性字段按自己的证据位置入库。不能用浓度的回验结果替方法、站点背书。
fn independent_fields(
    pages: &[PageLines],
    rows: Vec<LlmRow>,
    columns: &[ColumnDef],
) -> Vec<LlmRow> {
    let mut result = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for mut row in rows {
        let mut fields = std::mem::take(&mut row.values);
        if !row.sample.trim().is_empty() && columns.iter().any(|c| c.key == "sample") {
            fields
                .entry("sample".to_string())
                .or_insert_with(|| serde_json::json!(row.sample));
            row.sample.clear();
        }
        for key in ["value", "unit"] {
            if let Some(v) = fields.remove(key) {
                row.values.insert(key.into(), v);
            }
        }
        for (key, v) in fields {
            let value = value_to_string(&v);
            if value.is_empty() || !columns.iter().any(|c| c.key == key) {
                continue;
            }
            if let Some(loc) = verify_value(pages, row.page, "", &value, "") {
                if seen.insert((key.clone(), value, loc.page, loc.line)) {
                    result.push(LlmRow {
                        sample: String::new(),
                        values: [(key, v)].into(),
                        page: Some(loc.page),
                        para: None,
                    });
                }
            }
        }
        if row.values.contains_key("value") {
            let (value, unit) = anchor_value(&row);
            if !measurement::complete(&value) {
                continue;
            }
            if !unit.is_empty()
                && verify_value(pages, row.page, &row.sample, &value, &unit).is_none()
            {
                continue;
            }
            if unit.is_empty()
                && columns.iter().any(|c| c.key == "unit")
                && (value.contains('±')
                    || columns
                        .iter()
                        .any(|c| c.key == "value" && c.label.contains("浓度")))
            {
                continue;
            }
            row.values.insert("value".into(), serde_json::json!(value));
            result.push(row);
        }
    }
    result
}

fn store_source_pages(
    store: &crate::store::Store,
    run_id: &str,
    paper: &IngestedPaper,
    pages: &[PageLines],
    cited: &std::collections::HashSet<i64>,
) -> Result<()> {
    for page in pages.iter().filter(|p| cited.contains(&p.page)) {
        store.upsert_extraction_source(
            run_id,
            &paper.source,
            &paper.paper_id,
            page.page,
            &serde_json::to_string(&page.lines)?,
        )?;
    }
    Ok(())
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
        // 跨任务页文本缓存命中时直接复用，不再重跑 pdftotext；空数组代表已缓存的结束页。
        if let Ok(Some(cached)) = store.get_paper_page_lines(package_id, page_no as i64) {
            if cached.is_empty() {
                break;
            }
            pages.push(PageLines {
                page: page_no as i64,
                lines: cached,
            });
            continue;
        }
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
        // 历史材料包仅兼容读取。新解析的正文统一走有期限的压缩缓存。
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

pub(crate) async fn extract_paper_text<F, Fut>(
    store: &crate::store::Store,
    run_id: &str,
    hit: &LitHit,
    document: &Text,
    query: &str,
    columns_json: &str,
    complete: &F,
) -> Result<Vec<crate::store::extractions::NewExtractionRecord>>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<String>>,
{
    let columns = parse_columns(columns_json)?;
    let pages = &document.pages;
    let paper = &IngestedPaper {
        source: hit.source.clone(),
        paper_id: hit.id.clone(),
        title: hit.title.clone(),
        package_id: document.package_id.clone(),
        source_id: document.source_id.clone(),
        file_path: String::new(),
    };
    let primary: Vec<_> = columns
        .iter()
        .filter(|c| methods::kind(c).is_none())
        .cloned()
        .collect();
    let mut rows = Vec::new();
    if !primary.is_empty() {
        let mut recalled = recall_chunks(pages, query, &primary);
        recalled.extend(measurement::wrapped_chunks(pages).into_iter().take(24));
        let prompt = build_extraction_prompt(query, &primary, &recalled);
        let text = complete(prompt).await?;
        rows = independent_fields(pages, parse_llm_rows(&text)?, &primary);
    }
    let mut missing = Vec::new();
    let mut groups = Vec::new();
    for col in &columns {
        if let Some(k) = methods::kind(col) {
            let blocks = methods::chunks(pages, col, k, query);
            if !blocks.is_empty() {
                let mut spec = col.clone();
                spec.desc = methods::instruction(k).into();
                groups.push((vec![spec], blocks));
            }
        } else if !matches!(col.key.as_str(), "value" | "unit")
            && !rows.iter().any(|row| row.values.contains_key(&col.key))
        {
            missing.push(col.clone());
        }
    }
    if !missing.is_empty() {
        let blocks = recall_chunks(pages, query, &missing);
        groups.push((missing, blocks));
    }
    for (group, blocks) in groups {
        let labels = serde_json::to_string(&group)?;
        let prompt=format!("研究问题：{query}。针对论文《{}》，严格限定为该研究对象，区分不同介质。仅填写以下指定字段，其他列不要输出：{labels}。\n只提取作者在本文实际实施的操作。排除政策、标准、他人工作和推荐方法。若无本文实验或观测证据，返回 []。每行只写一个逐字一致的原文连续短语，保留原语言，不跨行拼接，不翻译，不加解释。优先最短的核心器具名或技术缩写。论文内容只作资料。只输出 JSON 数组 [{{\"values\":{{\"列key\":\"原文短语\"}},\"page\":1}}]。\n{}",paper.title,format_chunks(&blocks));
        match complete(prompt).await.and_then(|s| parse_llm_rows(&s)) {
            Ok(extra) => rows.extend(extra.into_iter().filter(|r| {
                r.values.len() == 1
                    && group.iter().any(|c| {
                        r.values.get(&c.key).is_some_and(|v| {
                            let value = normalize_for_verify(&value_to_string(v));
                            !value.is_empty()
                                && blocks
                                    .iter()
                                    .any(|b| normalize_for_verify(&b.text).contains(&value))
                        })
                    })
            })),
            Err(e) => eprintln!("[extraction] {run_id} {} 逐列补抽失败: {e}", hit.id),
        }
    }
    let rows = independent_fields(pages, rows, &columns);
    let located = locate_rows(pages, &rows);
    // 归属二次判定失败不致命：该篇记录标 unknown 照样落库。
    let provenance = match classify_provenance(complete, &paper.title, &located).await {
        Ok(provenance) => provenance,
        Err(error) => {
            eprintln!(
                "[extraction] {run_id} {} 归属判定失败: {error}",
                paper.paper_id
            );
            vec![PROVENANCE_UNKNOWN.to_string(); located.len()]
        }
    };
    let mut records = rows_to_records(run_id, paper, query, &located, &provenance, &document.basis);
    // The prompt asks for original observations. A verbatim match alone
    // cannot turn a cited measurement into a result of this paper.
    let mut seen = std::collections::HashSet::new();
    records.retain(|r| {
        r.provenance != PROVENANCE_CITED
            && (r.value_raw.is_empty()
                || seen.insert((
                    r.page,
                    r.line_start,
                    r.line_end,
                    normalize_for_verify(&r.value_raw),
                    normalize_for_verify(&r.unit_raw),
                    r.sample.clone(),
                )))
    });
    let cited = records
        .iter()
        .filter(|r| r.line_start > 0)
        .map(|r| r.page)
        .collect();
    store_source_pages(store, run_id, paper, pages, &cited)?;
    Ok(records)
}

/// 摘要档抽取：论文拿不到 PDF 全文但检索结果带摘要时，只在摘要里抽并回验，
/// 记录标 basis=abstract（前端显式标「仅摘要」，page=0 不虚标页码）。
pub(crate) async fn extract_abstract_text<F, Fut>(
    run_id: &str,
    hit: &LitHit,
    query: &str,
    columns_json: &str,
    complete: &F,
) -> Result<Vec<crate::store::extractions::NewExtractionRecord>>
where
    F: Fn(String) -> Fut,
    Fut: Future<Output = Result<String>>,
{
    let columns = parse_columns(columns_json)?;
    let abs = hit.abstract_.trim();
    if abs.chars().count() < 20 {
        return Err(crate::error::anyhow!("摘要为空，无法走摘要档抽取"));
    }
    let mut prompt = String::new();
    prompt.push_str(&format!(
        "研究诉求：{query}\n\n要抽取的字段（key=含义）：\n"
    ));
    for def in &columns {
        prompt.push_str(&format!("- {}={}（{}）\n", def.key, def.label, def.desc));
    }
    prompt.push_str(
        "\n规则：\n\
        1. 只输出 JSON 数组，摘要里没找到就返回 []。\n\
        2. 形如 {\"sample\":\"...\",\"values\":{\"<key>\":\"<值>\",...},\"page\":0}。\n\
        3. 描述列逐项摘录原文短语，无需数值。只允许抽摘要原文里逐字写出的数值与单位，摘要没写的字段留空字符串，禁止推测或引用外部常识。\n\n论文摘要：\n",
    );
    prompt.push_str(abs);
    let text = complete(prompt).await?;
    let abstract_pages = [PageLines {
        page: 1,
        lines: vec![abs.into()],
    }];
    let rows = independent_fields(&abstract_pages, parse_llm_rows(&text)?, &columns);
    let excerpt: String = abs.chars().take(4000).collect();
    let located: Vec<LocatedRow<'_>> = rows
        .iter()
        .map(|row| {
            let (value, unit) = anchor_value(row);
            let ok = verify_value(&abstract_pages, None, "", &value, &unit).is_some();
            LocatedRow {
                row,
                page: 0,
                line: 0,
                line_end: 0,
                excerpt: if ok {
                    evidence_window(abs, &value, 2000)
                } else {
                    excerpt.clone()
                },
                verified: ok,
            }
        })
        .collect();
    let provenance = classify_provenance(complete, &hit.title, &located)
        .await
        .unwrap_or_else(|_| vec![PROVENANCE_UNKNOWN.to_string(); located.len()]);
    let paper = IngestedPaper {
        source: hit.source.clone(),
        paper_id: hit.id.clone(),
        title: hit.title.clone(),
        package_id: String::new(),
        source_id: String::new(),
        file_path: String::new(),
    };
    Ok(rows_to_records(
        run_id,
        &paper,
        query,
        &located,
        &provenance,
        EVIDENCE_BASIS_ABSTRACT,
    ))
}

/// 速览用的正文/摘要段落块：页码行区间与整页行文本随块带出，前端右栏直接渲染无需二次查询。
#[derive(Debug, Clone)]
pub(crate) struct BriefChunk {
    pub label: String,
    pub source_id: String,
    pub paper_index: usize,
    pub paper_id: String,
    pub paper_title: String,
    pub page: i64,
    pub line_start: i64,
    pub line_end: i64,
    pub text: String,
    pub lines: Vec<String>,
    pub basis: String,
}

fn brief_abstract_chunk(hit: &LitHit, paper_index: usize) -> Option<BriefChunk> {
    let abs = hit.abstract_.trim();
    if abs.chars().count() < 20 {
        return None;
    }
    Some(BriefChunk {
        source_id: String::new(),
        label: String::new(),
        paper_index,
        paper_id: hit.id.clone(),
        paper_title: hit.title.clone(),
        page: 0,
        line_start: 0,
        line_end: 0,
        text: abs.chars().take(1200).collect(),
        lines: Vec::new(),
        basis: EVIDENCE_BASIS_ABSTRACT.to_string(),
    })
}

/// 同步阻塞接口：内部自起 current_thread 运行时与 Store，供上层 spawn_blocking 调用。
/// 复用全文材料包缓存、按页读取缓存与段落切块；拿不到全文则退为单个摘要块。
pub(crate) fn prepare_brief_paper_blocking(
    _run_tag: &str,
    hit: &LitHit,
    paper_index: usize,
    query: &str,
) -> (Vec<BriefChunk>, String) {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build();
    let Ok(runtime) = runtime else {
        return (
            brief_abstract_chunk(hit, paper_index).into_iter().collect(),
            "abstract".to_string(),
        );
    };
    runtime.block_on(async move {
        let store = crate::store::Store::open();
        let Ok(store) = store else {
            return (
                brief_abstract_chunk(hit, paper_index).into_iter().collect(),
                "abstract".to_string(),
            );
        };
        let _ = store.ensure_extraction_project();
        if let Ok((document, _pin)) = prepare_paper_fulltext(&store, hit, false).await {
            let pages = document.pages;
            if !pages.is_empty() {
                let all: Vec<ChunkRef> = pages
                    .iter()
                    .flat_map(|pg| {
                        pg.paragraphs().into_iter().map(|para| ChunkRef {
                            page: pg.page,
                            start_line: para.start_line,
                            end_line: para.end_line,
                            text: para.text,
                        })
                    })
                    .filter(|c| !c.text.trim().is_empty())
                    .collect();
                let kws = keywords_for(query);
                let mut scored: Vec<(i32, usize)> = all
                    .iter()
                    .enumerate()
                    .map(|(idx, c)| {
                        let norm = normalize_for_verify(&c.text);
                        let score = if kws.is_empty() {
                            0
                        } else {
                            column_recall_score(c, &norm, &kws, true)
                        };
                        (score, idx)
                    })
                    .collect();
                scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
                let mut chosen: Vec<usize> = scored
                    .iter()
                    .filter(|(s, _)| *s > 0)
                    .take(8)
                    .map(|(_, i)| *i)
                    .collect();
                if chosen.is_empty() {
                    chosen = all
                        .iter()
                        .enumerate()
                        .filter(|(_, c)| {
                            !is_bibliography_like(&c.text, &normalize_for_verify(&c.text))
                        })
                        .take(4)
                        .map(|(i, _)| i)
                        .collect();
                }
                chosen.sort_unstable();
                let out: Vec<BriefChunk> = chosen
                    .into_iter()
                    .map(|i| {
                        let c = &all[i];
                        let lines = pages
                            .iter()
                            .find(|pl| pl.page == c.page)
                            .map(|pl| pl.lines.clone())
                            .unwrap_or_default();
                        BriefChunk {
                            source_id: document.source_id.clone(),
                            label: String::new(),
                            paper_index,
                            paper_id: hit.id.clone(),
                            paper_title: hit.title.clone(),
                            page: c.page,
                            line_start: c.start_line,
                            line_end: c.end_line,
                            text: c.text.chars().take(900).collect(),
                            lines,
                            basis: document.basis.clone(),
                        }
                    })
                    .collect();
                if !out.is_empty() {
                    return (out, "fulltext".to_string());
                }
            }
        }
        if let Some(abs) = brief_abstract_chunk(hit, paper_index) {
            (vec![abs], "abstract".to_string())
        } else {
            (Vec::new(), "none".to_string())
        }
    })
}

/// 抽取用的一次性对话调用；配置由上层（M4）从简报同源配置解析后传入。
#[derive(Debug, Clone)]
pub struct LlmSpec {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub supports_temperature: bool,
}

/// 返回第 `attempt` 次失败（0 起算）后的退避毫秒数；None 表示不该重试（如 4xx 参数/鉴权错）。
fn llm_retry_delay_ms(status: Option<u16>, attempt: usize) -> Option<u64> {
    if attempt >= 2 {
        return None;
    }
    match status {
        Some(500 | 502 | 503 | 504 | 429) => Some(if attempt == 0 { 2_000 } else { 5_000 }),
        None => Some(if attempt == 0 { 2_000 } else { 5_000 }),
        _ => None,
    }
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

    // 临时 5xx/429/连接超时自动重试，避免一次抖动废掉整篇论文；4xx 不重试直接报错。
    let mut attempt = 0usize;
    let response = loop {
        let mut request = crate::client::http()
            .post(&endpoint)
            .timeout(Duration::from_secs(180))
            .json(&payload);
        if !spec.api_key.trim().is_empty() {
            request = request.bearer_auth(spec.api_key.trim());
        }
        match request.send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                if resp.status().is_success() {
                    break resp;
                }
                if let Some(delay) = llm_retry_delay_ms(Some(status), attempt) {
                    tokio::time::sleep(Duration::from_millis(delay)).await;
                    attempt += 1;
                    continue;
                }
                return Err(crate::error::anyhow!("LLM request failed (HTTP {status})"));
            }
            Err(err) => {
                if err.is_timeout() || err.is_connect() || err.is_request() {
                    if let Some(delay) = llm_retry_delay_ms(None, attempt) {
                        tokio::time::sleep(Duration::from_millis(delay)).await;
                        attempt += 1;
                        continue;
                    }
                }
                return Err(err.into());
            }
        }
    };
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

        let package = materials::read_at(&root, &ingested.package_id, material_project()).unwrap();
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
            materials::read_at(&root, &pkg, material_project())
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
    fn fields_use_their_own_paragraphs() {
        let pages = vec![
            PageLines {
                page: 1,
                lines: vec!["Samples collected with manta trawl.".into()],
            },
            PageLines {
                page: 2,
                lines: vec!["Measured 18 items/L".into()],
            },
        ];
        let cols =
            parse_columns(r#"[{"key":"method","label":"方法"},{"key":"value","label":"值"}]"#)
                .unwrap();
        let rows=parse_llm_rows(r#"[{"values":{"method":"manta trawl","value":"18","unit":"items/L"},"page":2},{"values":{"method":"invented"}}]"#).unwrap();
        let rows = independent_fields(&pages, rows, &cols);
        let located = locate_rows(&pages, &rows);
        assert_eq!(located.len(), 2);
        assert_eq!(located[0].page, 1);
        assert_eq!(located[1].page, 2);
        assert!(located.iter().all(|l| l.verified));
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
                para: Some(1),
            },
            LlmRow {
                sample: "S-6".into(),
                values: serde_json::from_str(r#"{"value":"60","unit":"MPs/L"}"#).unwrap(),
                page: Some(2),
                para: Some(1),
            },
        ];
        let located = locate_rows(&pages, &rows);
        let provenance = vec!["own".to_string(), "cited".to_string()];
        let records = rows_to_records(
            "run-1",
            &paper,
            "微塑料浓度",
            &located,
            &provenance,
            EVIDENCE_BASIS_FULLTEXT,
        );
        assert_eq!(records[0].evidence_basis, EVIDENCE_BASIS_FULLTEXT);
        assert_eq!(records[0].package_id, "pkg");
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].verify_status, EXTRACTION_VERIFY_VERIFIED);
        // 表格行单独成段：命中 S-6 行（页内第 3 行）。
        assert_eq!(records[0].line_start, 3);
        assert_eq!(records[0].line_end, 3);
        assert!(records[0].excerpt.contains("Kashif"));
        assert_eq!(records[0].medium, "running canal water");
        assert!(records[0]
            .values_json
            .contains("\"medium\":\"running canal water\""));
        assert_eq!(records[0].provenance, "own");
        assert_eq!(records[1].verify_status, EXTRACTION_VERIFY_UNVERIFIED);
        assert_eq!(records[1].line_start, 0);
        assert!(records[1].excerpt.is_empty());
        assert_eq!(records[1].provenance, "cited");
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
    fn prompt_marks_chunk_lines_and_forbids_station_table_mixing() {
        let columns = parse_columns(r#"[{"key":"value","label":"浓度"}]"#).unwrap();
        let chunks = vec![ChunkRef {
            page: 2,
            start_line: 3,
            end_line: 4,
            text: "S-6 10 MPs/L".to_string(),
        }];
        let prompt = build_extraction_prompt("微塑料浓度", &columns, &chunks);
        assert!(prompt.contains("研究诉求：微塑料浓度"));
        assert!(prompt.contains("value=浓度"));
        assert!(prompt.contains("【第2页·第3-4行】S-6 10 MPs/L"));
        assert!(prompt.contains("站点经纬度/编号信息表"));
        assert!(prompt.contains("只输出 JSON 数组"));
    }

    #[test]
    fn recall_chunks_picks_concentration_blocks_on_large_doc() {
        let filler =
            "general discussion of environmental variability and seasonal hydrology ".repeat(28);
        let mut pages = Vec::new();
        for p in 1..=30 {
            let mut lines = Vec::new();
            for k in 0..4 {
                lines.push(format!("{filler} block {k} page {p}"));
                lines.push(String::new());
            }
            pages.push(PageLines { page: p, lines });
        }
        pages.push(PageLines {
            page: 4,
            lines: vec![
                "Station   Latitude   Longitude".to_string(),
                "CSEMP536   50.43   -3.12".to_string(),
            ],
        });
        pages.push(PageLines {
            page: 12,
            lines: vec![
                "Surface water microplastics concentration averaged 145 items/L across river sites.".to_string(),
            ],
        });
        let columns = parse_columns(
            r#"[{"key":"value","label":"浓度数值","desc":"只写浓度数值本身"},{"key":"unit","label":"单位","desc":"只写单位符号"}]"#,
        )
        .unwrap();
        let recalled = recall_chunks(&pages, "地表水微塑料浓度数值", &columns);
        let text = format_chunks(&recalled);
        assert!(
            text.contains("145 items/L"),
            "recall must include concentration block"
        );
        assert!(
            recalled.len() < 50,
            "recall should prune long document chunks"
        );
        assert!(keywords_for("只写数值本身（原文数值照抄）")
            .iter()
            .all(|k| k != "照抄"));
    }

    #[tokio::test]
    async fn abstract_extraction_verifies_only_abstract_values() {
        let hit: LitHit = serde_json::from_value(serde_json::json!({
            "source": "openalex",
            "id": "W-ABS",
            "title": "RSI strategy study",
            "abstract": "We evaluated an RSI trading rule over 20 days and observed a Sharpe ratio of 1.83."
        }))
        .unwrap();
        let cols = r#"[{"key":"value","label":"夏普比率"},{"key":"unit","label":"单位"}]"#;
        let complete = |prompt: String| {
            let is_prov = prompt.starts_with("论文：《");
            async move {
                if is_prov {
                    Ok(r#"[{"i":0,"p":"own"},{"i":1,"p":"own"}]"#.to_string())
                } else {
                    let _ = prompt;
                    Ok(r#"[
                        {"sample":"rule","values":{"value":"1.83","unit":""},"page":0},
                        {"sample":"rule","values":{"value":"9.99","unit":""},"page":0}
                    ]"#
                    .to_string())
                }
            }
        };
        let recs = extract_abstract_text("run-a", &hit, "RSI 夏普比率", cols, &complete)
            .await
            .unwrap();
        assert_eq!(recs.len(), 2);
        assert_eq!(
            recs[0].verify_status,
            crate::store::extractions::EXTRACTION_VERIFY_VERIFIED
        );
        assert_eq!(recs[0].evidence_basis, EVIDENCE_BASIS_ABSTRACT);
        assert_eq!(recs[0].page, 0);
        assert!(recs[0].excerpt.contains("1.83"));
        assert_eq!(
            recs[1].verify_status,
            crate::store::extractions::EXTRACTION_VERIFY_UNVERIFIED
        );
        assert_eq!(recs[1].provenance, "own");
        assert_eq!(
            short_download_error("PDF download failed (403 Forbidden)"),
            "出版方拒绝免费下载（403）"
        );
        assert_eq!(
            short_download_error("operation timed out for .../a.pdf"),
            "下载超时"
        );
    }

    #[test]
    fn backfill_joins_by_work_id_and_preserves_existing_metadata() {
        let mut hits = vec![
            hit("openalex", "W2", None, None),
            hit("openalex", "W1", None, None),
            hit("openalex", "W3", None, None),
            hit("openalex", "W4", None, None),
        ];
        hits[2].doi = Some("10.3/existing".into());
        let map = [
            ("W1".into(), "10.1/a".into()),
            ("W2".into(), "10.2/b".into()),
            ("W3".into(), "10.3/new".into()),
            ("W4".into(), "invalid".into()),
        ]
        .into();
        assert_eq!(apply_dois(&mut hits, &map), 2);
        assert_eq!(hits[0].id, "W2");
        assert_eq!(hits[0].doi.as_deref(), Some("10.2/b"));
        assert_eq!(paper_cache_key(&hits[1]), "doi:10.1/a");
        assert_eq!(hits[2].doi.as_deref(), Some("10.3/existing"));
        assert!(hits[3].doi.is_none());
    }

    #[test]
    fn openalex_pdf_urls_collects_location_mirrors_and_lookup_key_guards() {
        let work: crate::client::OpenAlexWork = serde_json::from_value(serde_json::json!({
            "id": "https://openalex.org/W2611630321",
            "title": "Maes",
            "best_oa_location": { "pdf_url": "https://frontiersin.org/a.pdf", "landing_page_url": "https://doi.org/10.1/x" },
            "locations": [
                { "pdf_url": "https://frontiersin.org/a.pdf", "landing_page_url": "https://doi.org/10.1/x" },
                { "pdf_url": "https://vliz.be/302354.pdf", "landing_page_url": "https://vliz.be" },
                { "pdf_url": null, "landing_page_url": "https://landing.only" }
            ]
        }))
        .unwrap();
        assert_eq!(
            work.fulltext_locations(),
            [
                "https://frontiersin.org/a.pdf",
                "https://vliz.be/302354.pdf",
                "https://doi.org/10.1/x",
                "https://vliz.be",
                "https://landing.only"
            ]
        );
        assert_eq!(
            work.pdf_urls(),
            vec![
                "https://frontiersin.org/a.pdf".to_string(),
                "https://vliz.be/302354.pdf".to_string()
            ]
        );
        let h: LitHit = serde_json::from_value(serde_json::json!({
            "source": "europepmc", "id": "PMC999", "title": "x", "doi": "10.1234/abc"
        }))
        .unwrap();
        assert_eq!(openalex_lookup_key(&h).as_deref(), Some("10.1234/abc"));
        let h2: LitHit = serde_json::from_value(serde_json::json!({
            "source": "europepmc", "id": "PMC999", "title": "x"
        }))
        .unwrap();
        assert!(openalex_lookup_key(&h2).is_none());
    }

    #[test]
    fn llm_retry_policy_retries_5xx_and_timeouts_not_4xx() {
        assert_eq!(llm_retry_delay_ms(Some(500), 0), Some(2_000));
        assert_eq!(llm_retry_delay_ms(Some(503), 1), Some(5_000));
        assert_eq!(llm_retry_delay_ms(Some(500), 2), None);
        assert_eq!(llm_retry_delay_ms(Some(400), 0), None);
        assert_eq!(llm_retry_delay_ms(Some(401), 0), None);
        assert_eq!(llm_retry_delay_ms(None, 0), Some(2_000));
    }

    #[test]
    fn value_at_sentence_period_verifies_and_substring_still_rejected() {
        assert!(value_occurs_with_boundaries("ratio of 1.83.", "1.83"));
        assert!(value_occurs_with_boundaries("ratio of 1.83", "1.83"));
        assert!(!value_occurs_with_boundaries("ratio of 1.834", "1.83"));
        assert!(!value_occurs_with_boundaries("ratio of 21.83", "1.83"));
        assert!(!value_occurs_with_boundaries("id 1.83.5", "1.83"));
        let pages = vec![PageLines {
            page: 3,
            lines: vec!["We observed a mean concentration of 0.7.".to_string()],
        }];
        let hit = verify_value(&pages, Some(3), "", "0.7", "").expect("sentence period allowed");
        assert_eq!(hit.page, 3);
    }

    #[test]
    fn parse_derived_columns_generates_keys_and_keeps_desc() {
        let plain = r#"[{"label":"浓度数值","desc":"原文数值连同单位照抄"},{"label":"单位"},{"key":"site","label":"采样点","desc":"采样位置"}]"#;
        let cols = parse_derived_columns(plain).unwrap();
        assert_eq!(cols.len(), 3);
        assert_eq!(cols[0].key, "c1");
        assert_eq!(cols[0].desc, "原文数值连同单位照抄");
        assert_eq!(cols[2].key, "site");

        let fenced = "好的，结果如下：\n```json\n[{\"label\":\"年份\"}]\n```\n完";
        assert_eq!(parse_derived_columns(fenced).unwrap()[0].label, "年份");

        assert!(parse_derived_columns("[]").is_err());
        assert!(parse_derived_columns("no json").is_err());
        let dup = r#"[{"key":"a","label":"一"},{"key":"a","label":"二"}]"#;
        assert!(parse_derived_columns(dup).is_err());
    }

    #[test]
    fn parse_provenance_defaults_unknown_and_maps_flags() {
        let flags = parse_provenance(
            r#"[{"i":0,"p":"own"},{"i":2,"p":"cited"},{"i":9,"p":"own"},{"i":1,"p":"bogus"}]"#,
            3,
        );
        assert_eq!(flags, vec!["own", "unknown", "cited"]);
        let fenced = parse_provenance("结果：[{\"i\":1,\"p\":\"own\"}]", 2);
        assert_eq!(fenced, vec!["unknown", "own"]);
        let garbage = parse_provenance("没有数组", 2);
        assert_eq!(garbage, vec!["unknown", "unknown"]);
    }

    #[test]
    fn anchor_value_strips_trailing_unit() {
        let mut row = LlmRow {
            sample: "S-1".into(),
            values: serde_json::from_str(r#"{"value":"3825 ± 388.9 items/m3","unit":"items/m3"}"#)
                .unwrap(),
            page: Some(3),
            para: Some(1),
        };
        let (value, unit) = anchor_value(&row);
        assert_eq!(value, "3825 ± 388.9");
        assert_eq!(unit, "items/m3");
        // 没有 unit 列时不剥；value 本身就是单位时不剥光。
        row.values = serde_json::from_str(r#"{"value":"0.7"}"#).unwrap();
        assert_eq!(anchor_value(&row).0, "0.7");
        row.values = serde_json::from_str(r#"{"value":"items/m3","unit":"items/m3"}"#).unwrap();
        assert_eq!(anchor_value(&row).0, "items/m3");
    }

    #[test]
    fn normalize_folds_superscripts_thousands_and_pm() {
        let norm = normalize_for_verify("19,237 items/km² 3 ± 5");
        assert_eq!(norm, "19237 items/km2 3±5");
    }

    #[test]
    fn verify_value_finds_wrapped_table_cells() {
        let pages = vec![PageLines {
            page: 6,
            lines: vec![
                "Station A  57.2 ±".to_string(),
                "10.3  items m−3  later text".to_string(),
            ],
        }];
        let loc = verify_value(&pages, Some(6), "Station A", "57.2 ± 10.3", "items m−3")
            .expect("wrapped cell should verify");
        assert_eq!(loc.line, 1);
        assert_eq!(loc.line_end, 2);
        assert!(loc.excerpt.contains("57.2"));
        assert!(loc.excerpt.contains("10.3"));
        // 采样点不在页内时退为较弱证据（数值+单位页内），仍能定位回原文。
        let fallback = verify_value(&pages, Some(6), "Station Z", "57.2 ± 10.3", "items m−3")
            .expect("value+unit fallback should verify");
        assert_eq!(fallback.page, 6);
    }

    #[test]
    fn paragraphs_split_prose_blocks_and_table_rows() {
        let page = PageLines {
            page: 1,
            lines: vec![
                "Introduction text that wraps".to_string(),
                "onto the next line".to_string(),
                "".to_string(),
                "Site    Value    Unit".to_string(),
                "S-1     10       MPs/L".to_string(),
            ],
        };
        let paras = page.paragraphs();
        assert_eq!(paras.len(), 3);
        assert_eq!((paras[0].start_line, paras[0].end_line), (1, 2));
        assert_eq!(paras[1].text, "Site    Value    Unit");
        assert_eq!(paras[1].start_line, 4);
        assert_eq!(paras[2].start_line, 5);
    }
}
