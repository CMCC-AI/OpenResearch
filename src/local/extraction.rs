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

#[derive(Debug, Clone)]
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
            | '\u{2212}' => '-',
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
            || normalize_for_verify(&page.lines.join("\n")).contains(&normalized_unit);
        if !unit_ok {
            continue;
        }
        let paragraphs = page.paragraphs();
        // 采样点锚定：优先盯含采样点的段；哪段都不含再退全部段。
        let mut candidates: Vec<&Paragraph> = paragraphs.iter().collect();
        if !normalized_sample.is_empty() {
            let anchored: Vec<&Paragraph> = paragraphs
                .iter()
                .filter(|para| {
                    value_occurs_with_boundaries(&normalize_for_verify(&para.text), &normalized_sample)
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
        // 退为「数值+单位页内」这一较弱证据，保证能定位回原文。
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
        let before_ok = flowed[..at]
            .chars()
            .next_back()
            .is_none_or(|c| !c.is_ascii_digit() && c != '.');
        let after = at + needle.len();
        let after_ok = flowed[after..]
            .chars()
            .next()
            .is_none_or(|c| !c.is_ascii_digit() && c != '.');
        if !(before_ok && after_ok) {
            start = at + 1;
            continue;
        }
        let line_index = offsets.partition_point(|&off| off <= at).saturating_sub(1);
        if !sample.is_empty() {
            let from = line_index.saturating_sub(sample_radius);
            let to = (line_index + sample_radius).min(page.lines.len().saturating_sub(1));
            let window = page.lines[from..=to].join(" ");
            if !value_occurs_with_boundaries(&normalize_for_verify(&window), sample) {
                start = at + 1;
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
        1. 只输出 JSON 数组，不要输出任何其他文字。\n\
        2. 每个对象形如 {\"sample\": \"...\", \"values\": {\"<key>\": \"<原文值>\", ...}, \"page\": <页码>, \"para\": <段号>}；sample 是该条观测的对象/采样点，没有就留空字符串。\n\
        3. 只抽这篇论文自己的观测数据：本文采样、实验、调查得到的结果；引言、讨论里引用或对比其他研究的数字不要抽。\n\
        4. 数值逐字照抄原文（区间、≥、±误差照抄）；value 单元格只写数值本身，不要带单位，单位写在 unit 列；不确定的字段填空字符串。\n\
        5. page 填观测所在页码，para 填该页内段号（论文文本按【第N页·第M段】编号）。\n\
        6. 内容不足就抽出多少给多少，禁止编造。\n\n论文文本：\n",
    );
    for page in pages {
        let text = page
            .paragraphs()
            .iter()
            .map(|para| format!("【第{}页·第{}段】{}", page.page, para.index, para.text))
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
/// 剥掉尾巴上的单位再拿去逐字回验，单位本身仍按页内出现检查。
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
                excerpt: item.excerpt.clone(),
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
            }
        })
        .collect()
}

// ---------- 归属判定：抽出的数值是本文自己的，还是引述他人研究 ----------

pub(crate) const PROVENANCE_OWN: &str = "own";
pub(crate) const PROVENANCE_CITED: &str = "cited";
pub(crate) const PROVENANCE_UNKNOWN: &str = "unknown";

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
            let ctx = format!(
                "样品={} | 数值={} {} | 第{}页 | 原文：{}",
                row.sample.trim(),
                value,
                unit,
                item.page,
                evidence.chars().take(400).collect::<String>()
            );
            (i, ctx)
        })
        .collect();
    let prompt = build_provenance_prompt(paper_title, &items);
    let text = complete(prompt).await?;
    Ok(parse_provenance(&text, located.len()))
}

// ---------- 大白话拆列：一句话 → 抽取字段 ----------

pub(crate) fn build_derive_prompt(request: &str) -> String {
    format!(
        "用户想从一批学术论文里整理出一张数据表，原话是：\n\"{request}\"\n\n\
         请把这句话拆成 3–8 个要逐篇论文抽取的字段，每个字段输出：\n\
         - key：英文小写单词，给系统用。数值那一列的 key 必须用 value，单位那一列的 key 必须用 unit，其余自拟\n\
         - label：列名，简短中文，直接作为最终表格的表头\n\
         - desc：给抽取模型的一句话说明，写清这一列要从原文里照抄什么样的内容；数值列必须写明「只写数值本身（区间、±误差照抄，不要带单位，单位写在单位列）」，单位列必须写明「只写单位符号，不要带数值」\n\n\
         规则：字段之间不要重叠；数值和单位拆成两列；能合并的合并。\n\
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

/// 抽取时读到的页文本按页留存，「看原文」按记录坐标整页呈现。
fn store_source_pages(
    store: &crate::store::Store,
    run_id: &str,
    paper: &IngestedPaper,
    pages: &[PageLines],
) {
    for page in pages {
        if page.lines.is_empty() {
            continue;
        }
        let Ok(text_json) = serde_json::to_string(&page.lines) else {
            continue;
        };
        if let Err(error) = store.upsert_extraction_source(
            run_id,
            &paper.source,
            &paper.paper_id,
            page.page,
            &text_json,
        ) {
            eprintln!(
                "[extraction] {run_id} {} 页文本留存失败: {error}",
                paper.paper_id
            );
        }
    }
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
    complete: &F,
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
    let located = locate_rows(&pages, &rows);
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
    store_source_pages(store, run_id, paper, &pages);
    Ok(rows_to_records(run_id, paper, query, &located, &provenance))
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
        let records = rows_to_records("run-1", &paper, "微塑料浓度", &located, &provenance);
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
    fn prompt_marks_pages_and_paragraphs() {
        let columns = parse_columns(r#"[{"key":"value","label":"浓度"}]"#).unwrap();
        let pages = probe_pages();
        let prompt = build_extraction_prompt("微塑料浓度", &columns, &pages);
        assert!(prompt.contains("研究诉求：微塑料浓度"));
        assert!(prompt.contains("value=浓度"));
        assert!(prompt.contains("=== 第2页 ==="));
        // 按段落喂给模型：【第N页·第M段】（probe 页无空行，整页一段）
        assert!(prompt.contains("【第2页·第1段】"));
        assert!(prompt.contains("S-6"));
        assert!(prompt.contains("只输出 JSON 数组"));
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
