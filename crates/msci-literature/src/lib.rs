//! Pure literature discovery DTOs, URL builders, XML/JSON parsers, normalizers,
//! and rerankers extracted from `src/client.rs`.
//!
//! Zero dependency on `reqwest`, `tokio`, `Store`, `axum`, or `config`.

use std::collections::HashMap;

use anyhow::{anyhow, Result};
use serde::{Deserialize, Serialize};

pub use url::Url;

pub mod graph;

pub fn deserialize_paper_hit_authors<'de, D>(
    deserializer: D,
) -> std::result::Result<Vec<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = Option::<serde_json::Value>::deserialize(deserializer)?;
    Ok(val
        .map(|v| extract_author_names_from_json(&v))
        .unwrap_or_default())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperHit {
    pub paper_id: String,
    pub title: String,
    #[serde(rename = "abstract", default)]
    pub abstract_: String,
    #[serde(default)]
    pub publication_date: Option<String>,
    #[serde(default)]
    pub votes: i64,
    #[serde(default)]
    pub snippets: Vec<PaperSnippet>,
    #[serde(default, deserialize_with = "deserialize_paper_hit_authors")]
    pub authors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaperSnippet {
    #[serde(default)]
    pub page_number: i64,
    pub snippet: String,
}

#[derive(Clone, Copy)]
pub struct PaperDiscoveryOptions<'a> {
    pub published_after: Option<&'a str>,
    pub published_before: Option<&'a str>,
    pub prioritize: &'a str,
}

#[derive(Clone, Copy)]
pub struct OpenAlexDiscoveryOptions<'a> {
    pub limit: u32,
    pub published_after: Option<&'a str>,
    pub published_before: Option<&'a str>,
    pub prioritize: &'a str,
    pub source_filter: Option<&'a str>,
}

pub fn paper_discovery_url(
    base: &str,
    strategy: &str,
    query: &str,
    options: PaperDiscoveryOptions<'_>,
) -> Result<url::Url> {
    let mut url = url::Url::parse(&format!("{base}/search/v2/paper/discover/{strategy}"))?;
    {
        let mut params = url.query_pairs_mut();
        params.append_pair("q", query);
        params.append_pair("prioritize", options.prioritize);
        if let Some(date) = options.published_after {
            params.append_pair("publishedAfter", date);
        }
        if let Some(date) = options.published_before {
            params.append_pair("publishedBefore", date);
        }
    }
    Ok(url)
}

/// `2401.12345v2` → `2401.12345`; alphaXiv lookups want the versionless id.
pub fn versionless_id(paper_id: &str) -> &str {
    paper_id
        .rfind('v')
        .filter(|&i| i > 0 && !paper_id[i + 1..].is_empty())
        .filter(|&i| paper_id[i + 1..].chars().all(|c| c.is_ascii_digit()))
        .map_or(paper_id, |i| &paper_id[..i])
}

/// True only for canonical arXiv ids: new-style `YYMM.NNNN[N][vN]` or
/// old-style `archive[.XX]/YYMMNNN[vN]`. Rejects alphaXiv native slugs (e.g.
/// `2612.diffusion-transformer-kv-quantization`) and OSF-style federated
/// prefixes (`psyarxiv:2u7h4`, `socarxiv:wbfqd`).
pub fn is_standard_arxiv_id(paper_id: &str) -> bool {
    let base = versionless_id(paper_id.trim());
    if let Some((ym, seq)) = base.split_once('.') {
        if ym.len() == 4
            && ym.chars().all(|c| c.is_ascii_digit())
            && (4..=5).contains(&seq.len())
            && seq.chars().all(|c| c.is_ascii_digit())
        {
            return true;
        }
    }
    if let Some((archive, seq)) = base.split_once('/') {
        let valid_seq = seq.len() == 7 && seq.chars().all(|c| c.is_ascii_digit());
        let valid_archive = match archive.split_once('.') {
            Some((prefix, sub)) => {
                !prefix.is_empty()
                    && prefix.chars().all(|c| c.is_ascii_alphabetic() || c == '-')
                    && sub.len() == 2
                    && sub.chars().all(|c| c.is_ascii_alphabetic())
            }
            None => {
                !archive.is_empty() && archive.chars().all(|c| c.is_ascii_alphabetic() || c == '-')
            }
        };
        return valid_seq && valid_archive;
    }
    false
}

/// True for alphaXiv-exclusive native slugs (e.g.
/// `2612.diffusion-transformer-kv-quantization`, `2611.llm-memory-survey`):
/// starts with `YYMM.` where the suffix is not a canonical 4–5 digit arXiv
/// sequence number. Leaves canonical arXiv ids (`2401.12345`, `hep-th/9901001`)
/// and federated external preprint ids (`psyarxiv:2u7h4`, `socarxiv:wbfqd`) intact.
pub fn is_alphaxiv_exclusive_slug(paper_id: &str) -> bool {
    let base = versionless_id(paper_id.trim());
    if is_standard_arxiv_id(base) {
        return false;
    }
    if let Some((ym, slug)) = base.split_once('.') {
        return ym.len() == 4
            && ym.chars().all(|c| c.is_ascii_digit())
            && !slug.is_empty()
            && slug.chars().any(|c| c.is_ascii_alphabetic() || c == '-');
    }
    false
}

/// One hit from the fast (Google-backed) paper search — the endpoint built for
/// title lookups, versus the BM25 discovery primitive.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FastPaperHit {
    pub paper_id: String,
    pub title: String,
    #[serde(default)]
    pub snippet: Option<String>,
}

/// A paper resolved for the "start from a paper" project flow.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedPaper {
    /// Canonical versionless id (`2401.12345`).
    pub paper_id: String,
    pub title: Option<String>,
    /// Linked GitHub repo — author repos first, then most stars.
    pub repo_url: Option<String>,
    pub repo_stars: Option<i64>,
}

/// A declared length past this is not a paper; arXiv's own submission limit is
/// far below it.
pub const MAX_PAPER_PDF_BYTES: u64 = 64 * 1024 * 1024;

/// `export.arxiv.org` is the host arXiv asks automated clients to use. Old-style
/// ids (`hep-th/9901001`) carry a slash, so each segment is encoded separately.
pub fn paper_pdf_url(paper_id: &str) -> String {
    let path = versionless_id(paper_id)
        .split('/')
        .map(|segment| urlencoding::encode(segment).into_owned())
        .collect::<Vec<_>>()
        .join("/");
    format!("https://export.arxiv.org/pdf/{path}")
}

/// OpenAlex source id for the bioRxiv repository — `--source biorxiv` filters to it.
pub const BIORXIV_SOURCE_ID: &str = "S4306402567";

/// A single discovery hit, uniform across sources. Per-source-only fields
/// (`votes`, `citations`, `snippets`) are omitted when empty.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LitHit {
    /// `"alphaxiv" | "openalex" | "biorxiv" | "pubmed" | "semanticscholar" | "huggingface" | "europepmc" | "dblp" | "crossref" | "core" | "unpaywall"` — set by the search fn.
    pub source: String,
    /// Self-routing id for `orx paper`.
    pub id: String,
    pub title: String,
    #[serde(rename = "abstract", default)]
    pub abstract_: String,
    #[serde(default)]
    pub publication_date: Option<String>,
    /// alphaXiv or HF community votes; `None` for other sources.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub votes: Option<i64>,
    /// Citation count (OpenAlex / Semantic Scholar / Europe PMC / Crossref / CORE); `None` when unavailable.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub citations: Option<i64>,
    /// Matched full-text snippets; alphaXiv only.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub snippets: Vec<PaperSnippet>,
    /// Bare DOI (`10.…`) when known; used for cross-source deduplication and linking.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub doi: Option<String>,
    /// Versionless arXiv id (`2401.12345`) when known; used for cross-source deduplication.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arxiv_id: Option<String>,
    /// Short AI summary (Semantic Scholar `tldr` or HF Papers `ai_summary`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tldr: Option<String>,
    /// Linked GitHub / GitLab / Hugging Face repository URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub github_repo: Option<String>,
    /// Linked project homepage URL (e.g. `*.github.io` extracted from abstract).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_url: Option<String>,
    /// Open-access full-text or PDF URL (OpenAlex / Europe PMC / CORE / Unpaywall / Crossref / DBLP).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oa_url: Option<String>,
    /// Lead authors (up to 6) for display and author-sharing graph edges.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub authors: Vec<String>,
    /// Journal, conference, or repository display name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub venue: Option<String>,
    /// Normalized topic / field-of-study / keyword labels (up to 4).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub topics: Vec<String>,
    /// Bare OpenAlex work id (`W…`) when known; used for citation graph edges & Snowballing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub openalex_id: Option<String>,
    /// Bare OpenAlex work ids referenced by this paper (capped at 60) for citation/co-citation graphs.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub references: Vec<String>,
    /// Additional sources where the same paper was also found after deduplication.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub also_in: Vec<String>,
    /// Computed relevance score from `rank_and_sort_hits`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relevance_score: Option<i64>,
    /// True when the paper is an interdisciplinary / low-relevance tail hit that can be folded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub low_relevance: Option<bool>,
}

/// Convert Unix epoch days (1970-01-01 = 0) into proleptic Gregorian (year, month, day).
pub fn civil_from_days(z: i64) -> (i32, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year as i32, m as u32, d as u32)
}

/// Convert proleptic Gregorian (year, month, day) into days since 1970-01-01.
pub fn days_from_civil(y: i32, m: u32, d: u32) -> i64 {
    let y = y as i64 - if m <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = m as u64;
    let d = d as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

pub fn today_epoch_days_utc() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| (d.as_secs() / 86_400) as i64)
        .unwrap_or(20_800)
}

/// Return true if a normalized `YYYY`, `YYYY-MM`, or `YYYY-MM-DD` date is clearly in the future
/// (more than 14 days ahead of current UTC date, e.g. `2027-01-01` issue cover dates).
pub fn is_future_date(ymd: &str) -> bool {
    let today_days = today_epoch_days_utc();
    let (today_y, _, _) = civil_from_days(today_days);
    let parts: Vec<&str> = ymd.split('-').collect();
    let Ok(year) = parts.first().copied().unwrap_or("").parse::<i32>() else {
        return false;
    };
    if year > today_y + 1 {
        return true;
    }
    match parts.as_slice() {
        [_, m, d] => {
            let (Ok(month), Ok(day)) = (m.parse::<u32>(), d.parse::<u32>()) else {
                return false;
            };
            if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
                return false;
            }
            days_from_civil(year, month, day) > today_days + 14
        }
        [_, m] => {
            let Ok(month) = m.parse::<u32>() else {
                return false;
            };
            if !(1..=12).contains(&month) {
                return false;
            }
            days_from_civil(year, month, 1) > today_days + 14
        }
        _ => year > today_y,
    }
}

/// Normalize ISO timestamps (`2026-12-03T13:15:15.000Z`) or slash dates into `YYYY-MM-DD` (or `YYYY-MM` / `YYYY`).
/// Drops bogus future dates (e.g. `2027-01-01` cover dates).
pub fn normalize_pub_date(raw: Option<String>) -> Option<String> {
    let s = raw?.trim().to_string();
    if s.is_empty() {
        return None;
    }
    let normalized = s.replace('/', "-");
    let date_part = normalized
        .split(['T', ' '])
        .next()
        .unwrap_or(&normalized)
        .trim();
    let formatted = if date_part.len() >= 10 {
        let head = &date_part[..10];
        let b = head.as_bytes();
        if b[0..4].iter().all(u8::is_ascii_digit)
            && b[4] == b'-'
            && b[5..7].iter().all(u8::is_ascii_digit)
            && b[7] == b'-'
            && b[8..10].iter().all(u8::is_ascii_digit)
        {
            head.to_string()
        } else {
            date_part.to_string()
        }
    } else if date_part.len() >= 7 {
        let head = &date_part[..7];
        let b = head.as_bytes();
        if b[0..4].iter().all(u8::is_ascii_digit)
            && b[4] == b'-'
            && b[5..7].iter().all(u8::is_ascii_digit)
        {
            head.to_string()
        } else {
            date_part.to_string()
        }
    } else if date_part.len() >= 4 && date_part.as_bytes()[0..4].iter().all(u8::is_ascii_digit) {
        date_part[..4].to_string()
    } else {
        date_part.to_string()
    };
    if is_future_date(&formatted) {
        return None;
    }
    Some(formatted)
}

pub fn extract_author_names_from_json(val: &serde_json::Value) -> Vec<String> {
    let Some(arr) = val.as_array() else {
        return Vec::new();
    };
    arr.iter()
        .filter_map(|item| {
            if let Some(s) = item.as_str() {
                let t = s.trim();
                (!t.is_empty()).then(|| t.to_string())
            } else if let Some(obj) = item.as_object() {
                obj.get("full_name")
                    .or_else(|| obj.get("fullName"))
                    .or_else(|| obj.get("name"))
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            } else {
                None
            }
        })
        .take(6)
        .collect()
}

/// Extract versionless arXiv id -> author names map from an arXiv Atom feed (`export.arxiv.org/api/query`).
pub fn parse_arxiv_atom_authors(xml: &str) -> std::collections::HashMap<String, Vec<String>> {
    let mut out = std::collections::HashMap::new();
    if let Ok(doc) = roxmltree::Document::parse(xml) {
        for entry in doc
            .descendants()
            .filter(|n| n.is_element() && n.tag_name().name() == "entry")
        {
            let Some(raw_id) = entry
                .children()
                .find(|n| n.is_element() && n.tag_name().name() == "id")
                .and_then(|n| n.text())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let tail = raw_id
                .rsplit("/abs/")
                .next()
                .unwrap_or(raw_id)
                .trim_end_matches('/');
            let arxiv_id = versionless_id(tail).to_ascii_lowercase();
            if arxiv_id.is_empty() {
                continue;
            }
            let authors: Vec<String> = entry
                .children()
                .filter(|n| n.is_element() && n.tag_name().name() == "author")
                .filter_map(|author| {
                    author
                        .children()
                        .find(|n| n.is_element() && n.tag_name().name() == "name")
                        .and_then(|n| n.text())
                        .map(|t| decode_html_entities(t.trim()))
                        .filter(|t| !t.is_empty())
                })
                .take(6)
                .collect();
            if !authors.is_empty() {
                out.insert(arxiv_id, authors);
            }
        }
        if !out.is_empty() {
            return out;
        }
    }

    for entry in xml.split("<entry").skip(1) {
        let Some(tag_end) = entry.find('>') else {
            continue;
        };
        let entry = &entry[tag_end + 1..];
        let entry = entry.split("</entry>").next().unwrap_or(entry);
        let Some(id_start) = entry.find("<id>") else {
            continue;
        };
        let rest = &entry[id_start + 4..];
        let Some(id_end) = rest.find("</id>") else {
            continue;
        };
        let raw_id = rest[..id_end].trim();
        let tail = raw_id
            .rsplit("/abs/")
            .next()
            .unwrap_or(raw_id)
            .trim_end_matches('/');
        let arxiv_id = versionless_id(tail).to_ascii_lowercase();
        if arxiv_id.is_empty() {
            continue;
        }
        let mut authors = Vec::new();
        for author_block in entry.split("<author").skip(1) {
            let Some(atag_end) = author_block.find('>') else {
                continue;
            };
            let block = &author_block[atag_end + 1..];
            let block = block.split("</author>").next().unwrap_or(block);
            if let Some(ns) = block.find("<name>") {
                let nrest = &block[ns + 6..];
                if let Some(ne) = nrest.find("</name>") {
                    let name = decode_html_entities(nrest[..ne].trim());
                    if !name.is_empty() && authors.len() < 6 {
                        authors.push(name);
                    }
                }
            }
        }
        if !authors.is_empty() {
            out.insert(arxiv_id, authors);
        }
    }
    out
}

impl From<PaperHit> for LitHit {
    fn from(h: PaperHit) -> Self {
        let is_arxiv = !h.paper_id.is_empty() && is_standard_arxiv_id(&h.paper_id);
        let arxiv_id = is_arxiv.then(|| versionless_id(&h.paper_id).to_string());
        let oa_url = arxiv_id
            .as_ref()
            .map(|id| format!("https://arxiv.org/pdf/{id}.pdf"));
        let venue = if is_arxiv {
            Some("arXiv".to_string())
        } else {
            Some("alphaXiv".to_string())
        };
        LitHit {
            source: "alphaxiv".to_string(),
            id: h.paper_id,
            title: h.title,
            abstract_: h.abstract_,
            publication_date: normalize_pub_date(h.publication_date),
            votes: Some(h.votes),
            citations: None,
            snippets: h.snippets,
            doi: None,
            arxiv_id,
            tldr: None,
            github_repo: None,
            oa_url,
            authors: h.authors,
            venue,
            topics: Vec::new(),
            openalex_id: None,
            references: Vec::new(),
            also_in: Vec::new(),
            project_url: None,
            relevance_score: None,
            low_relevance: None,
        }
    }
}

/// `https://openalex.org/W123` (or any `.../W123`, with an optional trailing
/// slash, query or fragment) → `W123`.
pub fn strip_openalex_prefix(id: &str) -> &str {
    let id = id.split(['?', '#']).next().unwrap_or(id);
    id.trim_end_matches('/').rsplit('/').next().unwrap_or(id)
}

/// `https://doi.org/10.1101/x` / `doi:10.1101/x` → `10.1101/x`.
pub fn strip_doi_prefix(doi: &str) -> &str {
    doi.strip_prefix("https://doi.org/")
        .or_else(|| doi.strip_prefix("http://doi.org/"))
        .or_else(|| doi.strip_prefix("doi:"))
        .unwrap_or(doi)
}

/// Rebuild abstract text from OpenAlex's `abstract_inverted_index` (token →
/// positions). Returns `""` when the index is absent (OpenAlex omits abstracts
/// for some works).
pub fn reconstruct_abstract(index: &Option<HashMap<String, Vec<i64>>>) -> String {
    let Some(index) = index else {
        return String::new();
    };
    let mut positioned: Vec<(i64, &str)> = Vec::new();
    for (token, positions) in index {
        for &p in positions {
            positioned.push((p, token.as_str()));
        }
    }
    positioned.sort_by_key(|(p, _)| *p);
    positioned
        .into_iter()
        .map(|(_, t)| t)
        .collect::<Vec<_>>()
        .join(" ")
}

// OpenAlex serves snake_case JSON, so the Rust field names match the wire
// directly — no `rename_all` here (unlike the OpenResearch API DTOs above).
#[derive(Debug, Clone, Deserialize)]
pub struct OaAuthor {
    #[serde(default)]
    pub display_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OaAuthorship {
    #[serde(default)]
    pub author: Option<OaAuthor>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OaLocation {
    #[serde(default)]
    pdf_url: Option<String>,
    #[serde(default)]
    landing_page_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OaSourceRef {
    #[serde(default)]
    display_name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OaPrimaryLocation {
    #[serde(default)]
    source: Option<OaSourceRef>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct OaTopic {
    #[serde(default)]
    display_name: Option<String>,
}

/// One OpenAlex work — used both for `/works` search rows (populated per the
/// `select` list) and for a single-work fetch (all fields present). Unselected
/// fields simply default.
#[derive(Debug, Clone, Deserialize)]
pub struct OpenAlexWork {
    // The three fields `paper.rs` reads straight off the struct stay `pub`; the
    // rest are reached through the accessor methods below.
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    doi: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub publication_date: Option<String>,
    #[serde(default)]
    pub cited_by_count: Option<i64>,
    #[serde(default)]
    abstract_inverted_index: Option<HashMap<String, Vec<i64>>>,
    #[serde(default)]
    authorships: Vec<OaAuthorship>,
    #[serde(default)]
    best_oa_location: Option<OaLocation>,
    #[serde(default)]
    locations: Vec<OaLocation>,
    #[serde(default)]
    primary_location: Option<OaPrimaryLocation>,
    #[serde(default)]
    topics: Vec<OaTopic>,
    #[serde(default)]
    concepts: Vec<OaTopic>,
    #[serde(default)]
    referenced_works: Vec<String>,
    #[serde(default)]
    related_works: Vec<String>,
}

impl OpenAlexWork {
    /// Abstract text reconstructed from the inverted index (`""` when absent).
    pub fn abstract_text(&self) -> String {
        reconstruct_abstract(&self.abstract_inverted_index)
    }

    /// Author display names, in order.
    pub fn author_names(&self) -> Vec<String> {
        self.authorships
            .iter()
            .filter_map(|a| a.author.as_ref()?.display_name.clone())
            .collect()
    }

    /// Primary publication venue / source name when present.
    pub fn venue_name(&self) -> Option<String> {
        self.primary_location
            .as_ref()
            .and_then(|l| l.source.as_ref())
            .and_then(|s| s.display_name.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    }

    /// Up to 4 normalized topic names (falling back to concepts for older works).
    pub fn topic_names(&self) -> Vec<String> {
        let iter = if !self.topics.is_empty() {
            self.topics.iter()
        } else {
            self.concepts.iter()
        };
        let mut seen = Vec::new();
        for t in iter {
            let Some(name) = t
                .display_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if !seen
                .iter()
                .any(|existing: &String| existing.eq_ignore_ascii_case(name))
            {
                seen.push(name.to_string());
                if seen.len() >= 4 {
                    break;
                }
            }
        }
        seen
    }

    /// Bare `W…` OpenAlex IDs referenced by this work.
    pub fn reference_ids(&self) -> Vec<String> {
        self.referenced_works
            .iter()
            .map(|r| strip_openalex_prefix(r).to_string())
            .filter(|id| !id.is_empty())
            .take(60)
            .collect()
    }

    /// Bare `W…` OpenAlex IDs of related works.
    pub fn related_ids(&self) -> Vec<String> {
        self.related_works
            .iter()
            .map(|r| strip_openalex_prefix(r).to_string())
            .filter(|id| !id.is_empty())
            .take(25)
            .collect()
    }

    /// Bare DOI (`10.…`) when the work has one.
    pub fn doi_bare(&self) -> Option<String> {
        self.doi.as_deref().map(|d| strip_doi_prefix(d).to_string())
    }

    /// Bare OpenAlex work id (`W…`) when present.
    pub fn work_id(&self) -> Option<String> {
        self.id
            .as_deref()
            .map(|i| strip_openalex_prefix(i).to_string())
    }

    /// A readable open-access URL: PDF if OpenAlex has one, else the landing page.
    pub fn oa_url(&self) -> Option<String> {
        self.best_oa_location
            .as_ref()
            .and_then(|l| l.pdf_url.clone().or_else(|| l.landing_page_url.clone()))
    }

    /// 全部已知落地页与 OA PDF 直链（最佳 OA + locations 镜像），去重且保序。
    pub fn fulltext_locations(&self) -> Vec<String> {
        let mut urls = self.pdf_urls();
        for loc in self.best_oa_location.iter().chain(&self.locations) {
            if let Some(url) = &loc.landing_page_url {
                if !urls.contains(url) {
                    urls.push(url.clone());
                }
            }
        }
        urls
    }

    /// 全部已知 OA PDF 直链（最佳 OA + locations 里机构库/存档库镜像），去重且保序。
    pub fn pdf_urls(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        for loc in self.best_oa_location.iter().chain(self.locations.iter()) {
            if let Some(u) = loc
                .pdf_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !out.iter().any(|x| x == u) {
                    out.push(u.to_string());
                }
            }
        }
        out
    }

    /// Best self-routing id for `orx paper`. For bioRxiv-sourced hits always the
    /// DOI (routes back to the richer bioRxiv fetch); otherwise the DOI when
    /// present, else the bare OpenAlex work id.
    fn routing_id(&self, prefer_doi: bool) -> String {
        let doi = self.doi_bare();
        if prefer_doi {
            if let Some(d) = doi {
                return d;
            }
        }
        doi.or_else(|| self.work_id()).unwrap_or_default()
    }

    pub fn into_lit_hit(self, biorxiv: bool) -> LitHit {
        let doi = self.doi_bare();
        let oa_url = self.oa_url();
        let openalex_id = self.work_id();
        let authors: Vec<String> = self.author_names().into_iter().take(6).collect();
        let venue = self.venue_name();
        let topics = self.topic_names();
        let references = self.reference_ids();
        let id = self.routing_id(biorxiv);
        let abstract_ = self.abstract_text();
        LitHit {
            source: if biorxiv { "biorxiv" } else { "openalex" }.to_string(),
            id,
            title: self.title.unwrap_or_default(),
            abstract_,
            publication_date: self.publication_date,
            votes: None,
            citations: self.cited_by_count,
            snippets: Vec::new(),
            doi,
            arxiv_id: None,
            tldr: None,
            github_repo: None,
            oa_url,
            authors,
            venue,
            topics,
            openalex_id,
            references,
            also_in: Vec::new(),
            project_url: None,
            relevance_score: None,
            low_relevance: None,
        }
    }
}

/// Fields to request from OpenAlex `/works` search — includes graph & clustering metadata.
pub const OPENALEX_SELECT: &str =
    "id,doi,title,publication_date,cited_by_count,abstract_inverted_index,authorships,best_oa_location,primary_location,topics,referenced_works,related_works";

/// Compact OpenAlex fields for Research Radar (drops authorships/references/related_works).
pub const OPENALEX_RADAR_SELECT: &str =
    "id,doi,title,publication_date,cited_by_count,abstract_inverted_index,best_oa_location,primary_location,topics";

pub fn openalex_radar_url(
    base: &str,
    query: &str,
    mailto: Option<&str>,
    limit: u32,
    published_after: Option<&str>,
    source_filter: Option<&str>,
) -> Result<url::Url> {
    openalex_radar_url_paged(
        base,
        query,
        mailto,
        limit,
        published_after,
        None,
        source_filter,
        1,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn openalex_radar_url_paged(
    base: &str,
    query: &str,
    mailto: Option<&str>,
    limit: u32,
    published_after: Option<&str>,
    published_before: Option<&str>,
    source_filter: Option<&str>,
    page: u32,
) -> Result<url::Url> {
    let fetch_limit = limit.saturating_mul(3).clamp(12, 24);
    let mut url = url::Url::parse(&format!("{base}/works"))?;
    {
        let mut params = url.query_pairs_mut();
        params.append_pair("search", query);
        params.append_pair("per_page", &fetch_limit.to_string());
        if page > 1 {
            params.append_pair("page", &page.to_string());
        }
        if let Some(mailto) = mailto {
            params.append_pair("mailto", mailto);
        }
        params.append_pair("select", OPENALEX_RADAR_SELECT);

        let mut filters = Vec::new();
        if let Some(source) = source_filter {
            filters.push(format!("primary_location.source.id:{source}"));
        }
        if let Some(date) = published_after {
            filters.push(format!("from_publication_date:{date}"));
        }
        if let Some(before) = published_before {
            filters.push(format!("to_publication_date:{before}"));
        }
        if !filters.is_empty() {
            params.append_pair("filter", &filters.join(","));
        }
    }
    Ok(url)
}

pub fn openalex_discovery_url(
    base: &str,
    query: &str,
    mailto: Option<&str>,
    options: OpenAlexDiscoveryOptions<'_>,
) -> Result<url::Url> {
    // Preserve relevance by reranking a broader page instead of sorting the whole corpus by date.
    let fetch_limit = if options.prioritize == "default" {
        options.limit
    } else {
        options.limit.saturating_mul(4).max(50)
    };
    let mut url = url::Url::parse(&format!("{base}/works"))?;
    {
        let mut params = url.query_pairs_mut();
        params.append_pair("search", query);
        params.append_pair("per_page", &fetch_limit.clamp(1, 100).to_string());
        if let Some(mailto) = mailto {
            params.append_pair("mailto", mailto);
        }
        params.append_pair("select", OPENALEX_SELECT);

        let mut filters = Vec::new();
        if let Some(source) = options.source_filter {
            filters.push(format!("primary_location.source.id:{source}"));
        }
        if let Some(date) = options.published_after {
            filters.push(format!("from_publication_date:{date}"));
        }
        if let Some(date) = options.published_before {
            filters.push(format!("to_publication_date:{date}"));
        }
        if !filters.is_empty() {
            params.append_pair("filter", &filters.join(","));
        }
    }
    Ok(url)
}

pub fn rerank_openalex_works(works: &mut [OpenAlexWork], prioritize: &str) {
    match prioritize {
        "recency" => {
            works.sort_by(|a, b| compare_dates(&a.publication_date, &b.publication_date, true))
        }
        "historical" => {
            works.sort_by(|a, b| compare_dates(&a.publication_date, &b.publication_date, false))
        }
        "popular" => works.sort_by(|a, b| {
            b.cited_by_count
                .unwrap_or_default()
                .cmp(&a.cited_by_count.unwrap_or_default())
        }),
        _ => {}
    }
}

/// The `/works/{id}` selector for a work fetched by id or DOI. A DOI (bare,
/// `doi:`-prefixed, or a `doi.org` URL) becomes OpenAlex's `doi:<doi>` form
/// (slashes kept literal); anything else is treated as a bare `W…` work id.
pub fn openalex_selector(input: &str) -> String {
    let bare = strip_doi_prefix(input.trim());
    if bare.starts_with("10.") {
        return format!("doi:{}", bare);
    }
    strip_openalex_prefix(bare).to_string()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnowballResult {
    pub work_id: Option<String>,
    pub citations: Vec<LitHit>,
    pub references: Vec<LitHit>,
    pub related: Vec<LitHit>,
}

pub fn openalex_batch_url(
    base: &str,
    work_ids: &[String],
    mailto: Option<&str>,
) -> Result<url::Url> {
    let filter_ids: Vec<&str> = work_ids
        .iter()
        .map(|id| strip_openalex_prefix(id.trim()))
        .filter(|id| !id.is_empty())
        .take(25)
        .collect();
    let mut url = url::Url::parse(&format!("{base}/works"))?;
    {
        let mut params = url.query_pairs_mut();
        params.append_pair("filter", &format!("openalex:{}", filter_ids.join("|")));
        params.append_pair("per_page", &filter_ids.len().clamp(1, 25).to_string());
        if let Some(mailto) = mailto {
            params.append_pair("mailto", mailto);
        }
        params.append_pair("select", OPENALEX_SELECT);
    }
    Ok(url)
}

pub fn openalex_citations_url(
    base: &str,
    work_id: &str,
    limit: u32,
    mailto: Option<&str>,
) -> Result<url::Url> {
    let bare = strip_openalex_prefix(work_id.trim());
    let mut url = url::Url::parse(&format!("{base}/works"))?;
    {
        let mut params = url.query_pairs_mut();
        params.append_pair("filter", &format!("cites:{bare}"));
        params.append_pair("sort", "cited_by_count:desc");
        params.append_pair("per_page", &limit.clamp(1, 25).to_string());
        if let Some(mailto) = mailto {
            params.append_pair("mailto", mailto);
        }
        params.append_pair("select", OPENALEX_SELECT);
    }
    Ok(url)
}

/// One version row from the bioRxiv details API. `authors` is a single
/// semicolon-delimited string; `published` is the peer-reviewed DOI or the
/// literal string `"NA"`.
#[derive(Debug, Clone, Deserialize)]
pub struct BiorxivDetail {
    #[serde(default)]
    pub doi: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub authors: String,
    #[serde(rename = "abstract", default)]
    pub abstract_: String,
    #[serde(default)]
    pub date: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub published: String,
}

#[derive(Clone, Copy)]
pub struct PubmedDiscoveryOptions<'a> {
    pub limit: u32,
    pub published_after: Option<&'a str>,
    pub published_before: Option<&'a str>,
    pub prioritize: &'a str,
}

/// One PubMed record, parsed from an efetch `<PubmedArticle>` or `<PubmedBookArticle>`.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PubmedArticle {
    pub pmid: String,
    pub title: String,
    pub abstract_: String,
    pub authors: Vec<String>,
    /// Journal title, or the book title for a book record.
    pub journal: String,
    /// `YYYY[-MM[-DD]]`: the electronic date when present, else the issue date.
    pub publication_date: Option<String>,
    pub doi: Option<String>,
    pub pmcid: Option<String>,
}

impl PubmedArticle {
    pub fn into_lit_hit(self) -> LitHit {
        let doi = self
            .doi
            .as_deref()
            .map(strip_doi_prefix)
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty());
        let venue = (!self.journal.trim().is_empty()).then(|| self.journal.clone());
        let authors = self.authors.into_iter().take(6).collect();
        LitHit {
            source: "pubmed".to_string(),
            id: self.pmid,
            title: self.title,
            abstract_: self.abstract_,
            publication_date: self.publication_date,
            votes: None,
            citations: None,
            snippets: Vec::new(),
            doi,
            arxiv_id: None,
            tldr: None,
            github_repo: None,
            oa_url: None,
            authors,
            venue,
            topics: Vec::new(),
            openalex_id: None,
            references: Vec::new(),
            also_in: Vec::new(),
            project_url: None,
            relevance_score: None,
            low_relevance: None,
        }
    }
}

pub fn pubmed_discovery_url(
    base: &str,
    query: &str,
    email: &str,
    options: PubmedDiscoveryOptions<'_>,
) -> Result<url::Url> {
    // PubMed has no citation counts, so only date priorities rerank a broader relevance page.
    let fetch_limit = if matches!(options.prioritize, "recency" | "historical") {
        options.limit.saturating_mul(4).max(50)
    } else {
        options.limit
    };
    let mut url = url::Url::parse(&format!("{base}/esearch.fcgi"))?;
    {
        let mut params = url.query_pairs_mut();
        params.append_pair("db", "pubmed");
        params.append_pair("term", query);
        params.append_pair("retmode", "json");
        params.append_pair("retmax", &fetch_limit.clamp(1, 200).to_string());
        params.append_pair("sort", "relevance");
        params.append_pair("tool", "orx");
        params.append_pair("email", email);
        // E-utilities ignores a date range unless both bounds are set.
        if options.published_after.is_some() || options.published_before.is_some() {
            let bound = |date: Option<&str>, fallback: &str| {
                date.map_or_else(|| fallback.to_string(), |d| d.replace('-', "/"))
            };
            params.append_pair("datetype", "pdat");
            params.append_pair("mindate", &bound(options.published_after, "1000/01/01"));
            params.append_pair("maxdate", &bound(options.published_before, "3000/12/31"));
        }
    }
    Ok(url)
}

pub fn pubmed_fetch_url(base: &str, pmids: &[String], email: &str) -> Result<url::Url> {
    let mut url = url::Url::parse(&format!("{base}/efetch.fcgi"))?;
    url.query_pairs_mut()
        .append_pair("db", "pubmed")
        .append_pair("id", &pmids.join(","))
        .append_pair("retmode", "xml")
        .append_pair("tool", "orx")
        .append_pair("email", email);
    Ok(url)
}

pub fn rerank_pubmed_articles(articles: &mut [PubmedArticle], prioritize: &str) {
    match prioritize {
        "recency" => {
            articles.sort_by(|a, b| compare_dates(&a.publication_date, &b.publication_date, true))
        }
        "historical" => {
            articles.sort_by(|a, b| compare_dates(&a.publication_date, &b.publication_date, false))
        }
        _ => {}
    }
}

/// Undated records sort last in either direction.
pub fn compare_dates(
    a: &Option<String>,
    b: &Option<String>,
    newest_first: bool,
) -> std::cmp::Ordering {
    match (a, b) {
        (Some(a), Some(b)) if newest_first => b.cmp(a),
        (Some(a), Some(b)) => a.cmp(b),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => std::cmp::Ordering::Equal,
    }
}

pub fn xml_child<'a, 'i>(
    node: roxmltree::Node<'a, 'i>,
    name: &str,
) -> Option<roxmltree::Node<'a, 'i>> {
    node.children().find(|c| c.has_tag_name(name))
}

pub fn xml_path<'a, 'i>(
    node: roxmltree::Node<'a, 'i>,
    path: &[&str],
) -> Option<roxmltree::Node<'a, 'i>> {
    path.iter().try_fold(node, |n, name| xml_child(n, name))
}

/// All text under a node, so inline markup (`<i>`, `<sup>`) in titles and abstracts is kept as text.
pub fn xml_text(node: roxmltree::Node<'_, '_>) -> String {
    node.descendants()
        .filter(|n| n.is_text())
        .filter_map(|n| n.text())
        .collect::<String>()
        .trim()
        .to_string()
}

/// `<Year>/<Month>/<Day>` → `YYYY[-MM[-DD]]`. Month may be numeric or `Jan`…`Dec`;
/// an issue date may instead be a free-form `<MedlineDate>` such as `2024 Jan-Feb`.
pub fn pubmed_date(node: roxmltree::Node<'_, '_>) -> Option<String> {
    let year = match xml_child(node, "Year") {
        Some(y) => xml_text(y),
        None => xml_text(xml_child(node, "MedlineDate")?)
            .get(..4)
            .filter(|y| y.bytes().all(|b| b.is_ascii_digit()))?
            .to_string(),
    };
    let month = xml_child(node, "Month").map(xml_text).and_then(|m| {
        const MONTHS: [&str; 12] = [
            "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
        ];
        let lower = m.to_ascii_lowercase();
        match lower.parse::<u32>() {
            Ok(n) if (1..=12).contains(&n) => Some(n),
            _ => MONTHS
                .iter()
                .position(|name| lower.starts_with(name))
                .map(|i| i as u32 + 1),
        }
    });
    let day = xml_child(node, "Day").and_then(|d| xml_text(d).parse::<u32>().ok());
    Some(match (month, day) {
        (Some(m), Some(d)) => format!("{year}-{m:02}-{d:02}"),
        (Some(m), None) => format!("{year}-{m:02}"),
        _ => year,
    })
}

/// Labeled sections of a (possibly structured) `<Abstract>` under `parent`.
pub fn pubmed_abstract(parent: roxmltree::Node<'_, '_>) -> String {
    let Some(abs) = xml_child(parent, "Abstract") else {
        return String::new();
    };
    abs.children()
        .filter(|c| c.has_tag_name("AbstractText"))
        .map(|section| match section.attribute("Label") {
            Some(label) if !label.eq_ignore_ascii_case("unlabelled") => {
                format!("{label}: {}", xml_text(section))
            }
            _ => xml_text(section),
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// Author names under `parent`.
pub fn pubmed_authors(parent: roxmltree::Node<'_, '_>) -> Vec<String> {
    let Some(list) = xml_child(parent, "AuthorList") else {
        return Vec::new();
    };
    list.children()
        .filter(|c| c.has_tag_name("Author"))
        .filter_map(|author| {
            if let Some(collective) = xml_child(author, "CollectiveName") {
                return Some(xml_text(collective));
            }
            let last = xml_text(xml_child(author, "LastName")?);
            Some(match xml_child(author, "ForeName") {
                Some(fore) => format!("{} {last}", xml_text(fore)),
                None => last,
            })
        })
        .collect()
}

/// An id of `kind` from the record's own id list; each reference in `ReferenceList` carries one too.
pub fn pubmed_article_id(data: roxmltree::Node<'_, '_>, kind: &str) -> Option<String> {
    xml_child(data, "ArticleIdList")?
        .children()
        .find(|c| c.has_tag_name("ArticleId") && c.attribute("IdType") == Some(kind))
        .map(xml_text)
}

pub fn parse_pubmed_article(node: roxmltree::Node<'_, '_>) -> Option<PubmedArticle> {
    let citation = xml_child(node, "MedlineCitation")?;
    let article = xml_child(citation, "Article")?;
    let data = xml_child(node, "PubmedData");
    let doi = data.and_then(|d| pubmed_article_id(d, "doi")).or_else(|| {
        article
            .children()
            .find(|c| c.has_tag_name("ELocationID") && c.attribute("EIdType") == Some("doi"))
            .map(xml_text)
    });
    Some(PubmedArticle {
        pmid: xml_text(xml_child(citation, "PMID")?),
        title: xml_child(article, "ArticleTitle")
            .map(xml_text)
            .unwrap_or_default(),
        abstract_: pubmed_abstract(article),
        authors: pubmed_authors(article),
        journal: xml_path(article, &["Journal", "Title"])
            .map(xml_text)
            .unwrap_or_default(),
        publication_date: xml_child(article, "ArticleDate")
            .and_then(pubmed_date)
            .or_else(|| {
                xml_path(article, &["Journal", "JournalIssue", "PubDate"]).and_then(pubmed_date)
            }),
        doi,
        pmcid: data.and_then(|d| pubmed_article_id(d, "pmc")),
    })
}

/// Book chapters (e.g. StatPearls) come back as `<PubmedBookArticle>` and rank highly for clinical queries.
pub fn parse_pubmed_book_article(node: roxmltree::Node<'_, '_>) -> Option<PubmedArticle> {
    let document = xml_child(node, "BookDocument")?;
    let book = xml_child(document, "Book");
    let book_title = book
        .and_then(|b| xml_child(b, "BookTitle"))
        .map(xml_text)
        .unwrap_or_default();
    Some(PubmedArticle {
        pmid: xml_text(xml_child(document, "PMID")?),
        title: xml_child(document, "ArticleTitle")
            .map(xml_text)
            .unwrap_or_else(|| book_title.clone()),
        abstract_: pubmed_abstract(document),
        authors: pubmed_authors(document),
        journal: book_title,
        publication_date: book
            .and_then(|b| xml_child(b, "PubDate"))
            .and_then(pubmed_date),
        doi: xml_child(node, "PubmedBookData").and_then(|d| pubmed_article_id(d, "doi")),
        pmcid: None,
    })
}

pub fn parse_pubmed_articles(xml: &str) -> Result<Vec<PubmedArticle>> {
    let options = roxmltree::ParsingOptions {
        allow_dtd: true,
        ..Default::default()
    };
    let doc = roxmltree::Document::parse_with_options(xml, options)
        .map_err(|e| anyhow!("Could not parse the PubMed response: {e}"))?;
    Ok(doc
        .root_element()
        .children()
        .filter_map(|n| match n.tag_name().name() {
            "PubmedArticle" => parse_pubmed_article(n),
            "PubmedBookArticle" => parse_pubmed_book_article(n),
            _ => None,
        })
        .collect())
}

#[derive(Clone, Copy)]
pub struct SemanticScholarDiscoveryOptions<'a> {
    pub limit: u32,
    pub published_after: Option<&'a str>,
    pub published_before: Option<&'a str>,
    pub prioritize: &'a str,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S2Tldr {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    text: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct S2ExternalIds {
    #[serde(rename = "DOI", default)]
    doi: Option<String>,
    #[serde(rename = "ArXiv", default)]
    arxiv: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S2SearchPaper {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    paper_id: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    title: String,
    #[serde(rename = "abstract", default)]
    abstract_text: Option<String>,
    #[serde(default)]
    publication_date: Option<String>,
    #[serde(default)]
    year: Option<i32>,
    #[serde(default)]
    citation_count: Option<i64>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    authors: Vec<S2Author>,
    #[serde(default)]
    venue: Option<String>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    fields_of_study: Vec<String>,
    #[serde(default)]
    external_ids: Option<S2ExternalIds>,
    #[serde(default)]
    tldr: Option<S2Tldr>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S2Author {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct S2OpenAccessPdf {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub url: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticScholarPaperDetail {
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub paper_id: String,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub title: String,
    #[serde(rename = "abstract", default)]
    pub abstract_text: Option<String>,
    #[serde(default)]
    pub publication_date: Option<String>,
    #[serde(default)]
    pub year: Option<i32>,
    #[serde(default)]
    pub citation_count: Option<i64>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub authors: Vec<S2Author>,
    #[serde(default)]
    external_ids: Option<S2ExternalIds>,
    #[serde(default)]
    tldr: Option<S2Tldr>,
    #[serde(default)]
    pub open_access_pdf: Option<S2OpenAccessPdf>,
    #[serde(default)]
    pub url: Option<String>,
}

impl SemanticScholarPaperDetail {
    pub fn doi(&self) -> Option<&str> {
        self.external_ids
            .as_ref()
            .and_then(|e| e.doi.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    pub fn arxiv_id(&self) -> Option<&str> {
        self.external_ids
            .as_ref()
            .and_then(|e| e.arxiv.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    pub fn tldr_text(&self) -> Option<&str> {
        self.tldr
            .as_ref()
            .map(|t| t.text.trim())
            .filter(|s| !s.is_empty())
    }
}

pub const S2_SEARCH_FIELDS: &str =
    "paperId,title,abstract,publicationDate,year,citationCount,authors,venue,fieldsOfStudy,externalIds,tldr";

pub const S2_DETAIL_FIELDS: &str =
    "paperId,title,abstract,publicationDate,year,citationCount,authors,externalIds,tldr,openAccessPdf,url";

pub fn extract_year_prefix(date: &str) -> Option<&str> {
    let trimmed = date.trim();
    let prefix = trimmed.get(..4)?;
    prefix.bytes().all(|b| b.is_ascii_digit()).then_some(prefix)
}

pub fn s2_year_range(
    published_after: Option<&str>,
    published_before: Option<&str>,
) -> Option<String> {
    let start = published_after.and_then(extract_year_prefix);
    let end = published_before.and_then(extract_year_prefix);
    match (start, end) {
        (Some(s), Some(e)) => Some(format!("{s}-{e}")),
        (Some(s), None) => Some(format!("{s}-")),
        (None, Some(e)) => Some(format!("-{e}")),
        (None, None) => None,
    }
}

pub fn semanticscholar_discovery_url(
    base: &str,
    query: &str,
    options: SemanticScholarDiscoveryOptions<'_>,
) -> Result<url::Url> {
    let fetch_limit = if options.prioritize == "default" {
        options.limit
    } else {
        options.limit.saturating_mul(4).max(50)
    };
    let mut url = url::Url::parse(&format!("{base}/paper/search"))?;
    {
        let mut params = url.query_pairs_mut();
        params.append_pair("query", query);
        params.append_pair("fields", S2_SEARCH_FIELDS);
        params.append_pair("limit", &fetch_limit.clamp(1, 100).to_string());
        if let Some(year) = s2_year_range(options.published_after, options.published_before) {
            params.append_pair("year", &year);
        }
    }
    Ok(url)
}

/// Minimum interval between Semantic Scholar API requests to stay below the 1 req/s limit.
pub const S2_MIN_INTERVAL: std::time::Duration = std::time::Duration::from_millis(1200);

pub fn matches_date_bounds(
    date: Option<&str>,
    published_after: Option<&str>,
    published_before: Option<&str>,
) -> bool {
    let Some(date) = date.map(str::trim).filter(|d| !d.is_empty()) else {
        return published_after.is_none() && published_before.is_none();
    };
    if let Some(after) = published_after {
        if date < after {
            return false;
        }
    }
    if let Some(before) = published_before {
        // Year-only strings (e.g. "2024") stay comparable against YYYY-MM-DD bounds by prefix.
        if date.len() >= 10 && date > before {
            return false;
        }
        if date.len() < 10 {
            if let Some(before_year) = extract_year_prefix(before) {
                if date > before_year {
                    return false;
                }
            }
        }
    }
    true
}

pub fn rerank_s2_papers(papers: &mut [S2SearchPaper], prioritize: &str) {
    let effective_date = |p: &S2SearchPaper| {
        p.publication_date
            .clone()
            .or_else(|| p.year.map(|y| format!("{y:04}")))
    };
    match prioritize {
        "recency" => {
            papers.sort_by(|a, b| compare_dates(&effective_date(a), &effective_date(b), true))
        }
        "historical" => {
            papers.sort_by(|a, b| compare_dates(&effective_date(a), &effective_date(b), false))
        }
        "popular" => papers.sort_by(|a, b| {
            b.citation_count
                .unwrap_or_default()
                .cmp(&a.citation_count.unwrap_or_default())
        }),
        _ => {}
    }
}

impl S2SearchPaper {
    pub fn into_lit_hit(self) -> LitHit {
        let doi = self
            .external_ids
            .as_ref()
            .and_then(|e| e.doi.as_deref())
            .map(strip_doi_prefix)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let arxiv_id = self
            .external_ids
            .as_ref()
            .and_then(|e| e.arxiv.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|id| versionless_id(id).to_string());
        let id = arxiv_id
            .clone()
            .or_else(|| doi.clone())
            .unwrap_or(self.paper_id);
        let publication_date = self
            .publication_date
            .filter(|d| !d.trim().is_empty())
            .or_else(|| self.year.map(|y| y.to_string()));
        let tldr = self
            .tldr
            .map(|t| t.text.trim().to_string())
            .filter(|s| !s.is_empty());
        let authors: Vec<String> = self
            .authors
            .into_iter()
            .map(|a| a.name.trim().to_string())
            .filter(|s| !s.is_empty())
            .take(6)
            .collect();
        let venue = self
            .venue
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty());
        let topics: Vec<String> = self
            .fields_of_study
            .into_iter()
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .take(4)
            .collect();
        LitHit {
            source: "semanticscholar".to_string(),
            id,
            title: clean_markup_text(&self.title),
            abstract_: self
                .abstract_text
                .as_deref()
                .map(clean_markup_text)
                .unwrap_or_default(),
            publication_date,
            votes: None,
            citations: self.citation_count,
            snippets: Vec::new(),
            doi,
            arxiv_id,
            tldr,
            github_repo: None,
            oa_url: None,
            authors,
            venue,
            topics,
            openalex_id: None,
            references: Vec::new(),
            also_in: Vec::new(),
            project_url: None,
            relevance_score: None,
            low_relevance: None,
        }
    }
}

pub fn finalize_s2_papers(
    papers: Vec<S2SearchPaper>,
    options: SemanticScholarDiscoveryOptions<'_>,
) -> Vec<LitHit> {
    let mut filtered: Vec<S2SearchPaper> = papers
        .into_iter()
        .filter(|p| {
            let date = p
                .publication_date
                .as_deref()
                .map(str::to_string)
                .or_else(|| p.year.map(|y| format!("{y:04}")));
            matches_date_bounds(
                date.as_deref(),
                options.published_after,
                options.published_before,
            )
        })
        .collect();
    rerank_s2_papers(&mut filtered, options.prioritize);
    filtered
        .into_iter()
        .take(options.limit as usize)
        .map(S2SearchPaper::into_lit_hit)
        .collect()
}

pub fn semanticscholar_selector(input: &str) -> String {
    let trimmed = input.trim();
    let bare_doi = strip_doi_prefix(trimmed);
    if bare_doi.starts_with("10.") && bare_doi.contains('/') {
        return format!("DOI:{bare_doi}");
    }
    let lowered = trimmed.to_ascii_lowercase();
    if lowered.starts_with("arxiv:")
        || lowered.starts_with("doi:")
        || lowered.starts_with("pmid:")
        || lowered.starts_with("corpusid:")
    {
        return trimmed.to_string();
    }
    if trimmed.contains('.') && !trimmed.contains('/') {
        return format!("ARXIV:{}", versionless_id(trimmed));
    }
    trimmed.rsplit('/').next().unwrap_or(trimmed).to_string()
}

#[derive(Clone, Copy)]
pub struct HuggingFaceDiscoveryOptions<'a> {
    pub limit: u32,
    pub published_after: Option<&'a str>,
    pub published_before: Option<&'a str>,
    pub prioritize: &'a str,
}

#[derive(Debug, Clone, Deserialize)]
pub struct HfPaperAuthor {
    #[serde(default)]
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HfPaper {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub upvotes: Option<i64>,
    #[serde(default, alias = "ai_summary")]
    pub ai_summary: Option<String>,
    #[serde(default, alias = "github_repo")]
    pub github_repo: Option<String>,
    #[serde(default, alias = "ai_keywords")]
    pub ai_keywords: Vec<String>,
    #[serde(default)]
    pub authors: Vec<HfPaperAuthor>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HfPaperSearchItem {
    paper: HfPaper,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
}

pub fn huggingface_discovery_url(base: &str, query: &str) -> Result<url::Url> {
    let mut url = url::Url::parse(&format!("{base}/api/papers/search"))?;
    url.query_pairs_mut().append_pair("q", query);
    Ok(url)
}

pub fn normalize_github_repo(raw: Option<String>) -> Option<String> {
    let repo = raw?.trim().to_string();
    if repo.is_empty() {
        return None;
    }
    if repo.starts_with("http://") || repo.starts_with("https://") {
        Some(repo)
    } else {
        Some(format!(
            "https://github.com/{}",
            repo.trim_start_matches('/')
        ))
    }
}

pub fn normalize_hf_date(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.get(..10).unwrap_or(trimmed).to_string())
}

pub fn rerank_hf_papers(papers: &mut [HfPaper], prioritize: &str) {
    match prioritize {
        "recency" => papers.sort_by(|a, b| {
            compare_dates(
                &normalize_hf_date(a.published_at.as_deref()),
                &normalize_hf_date(b.published_at.as_deref()),
                true,
            )
        }),
        "historical" => papers.sort_by(|a, b| {
            compare_dates(
                &normalize_hf_date(a.published_at.as_deref()),
                &normalize_hf_date(b.published_at.as_deref()),
                false,
            )
        }),
        "popular" => papers.sort_by(|a, b| {
            b.upvotes
                .unwrap_or_default()
                .cmp(&a.upvotes.unwrap_or_default())
        }),
        _ => {}
    }
}

impl HfPaper {
    pub fn into_lit_hit(self) -> LitHit {
        let publication_date = normalize_hf_date(self.published_at.as_deref());
        let arxiv_id =
            (!self.id.trim().is_empty()).then(|| versionless_id(self.id.trim()).to_string());
        let tldr = self
            .ai_summary
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let github_repo = normalize_github_repo(self.github_repo);
        let authors: Vec<String> = self
            .authors
            .into_iter()
            .map(|a| a.name.trim().to_string())
            .filter(|s| !s.is_empty())
            .take(6)
            .collect();
        let topics: Vec<String> = self
            .ai_keywords
            .into_iter()
            .map(|k| k.trim().to_string())
            .filter(|k| !k.is_empty())
            .take(4)
            .collect();
        LitHit {
            source: "huggingface".to_string(),
            id: self.id,
            title: clean_markup_text(&self.title),
            abstract_: clean_markup_text(&self.summary),
            publication_date,
            votes: self.upvotes,
            citations: None,
            snippets: Vec::new(),
            doi: None,
            arxiv_id,
            tldr,
            github_repo,
            oa_url: None,
            authors,
            venue: Some("arXiv / HF Papers".to_string()),
            topics,
            openalex_id: None,
            references: Vec::new(),
            also_in: Vec::new(),
            project_url: None,
            relevance_score: None,
            low_relevance: None,
        }
    }
}

pub fn finalize_hf_items(
    items: Vec<HfPaperSearchItem>,
    options: HuggingFaceDiscoveryOptions<'_>,
) -> Vec<LitHit> {
    let mut papers: Vec<HfPaper> = items
        .into_iter()
        .map(|item| {
            let mut paper = item.paper;
            if paper.title.trim().is_empty() {
                if let Some(title) = item.title {
                    paper.title = title;
                }
            }
            if paper.summary.trim().is_empty() {
                if let Some(summary) = item.summary {
                    paper.summary = summary;
                }
            }
            if paper.published_at.is_none() {
                paper.published_at = item.published_at;
            }
            paper
        })
        .filter(|p| {
            let date = normalize_hf_date(p.published_at.as_deref());
            matches_date_bounds(
                date.as_deref(),
                options.published_after,
                options.published_before,
            )
        })
        .collect();
    rerank_hf_papers(&mut papers, options.prioritize);
    papers
        .into_iter()
        .take(options.limit as usize)
        .map(HfPaper::into_lit_hit)
        .collect()
}

#[derive(Clone, Copy)]
pub struct LitDiscoveryOptions<'a> {
    pub limit: u32,
    pub published_after: Option<&'a str>,
    pub published_before: Option<&'a str>,
    pub prioritize: &'a str,
}

pub fn decode_html_entities(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp..];
        if let Some(semi) = after[1..].find(';').filter(|&len| len <= 12) {
            let entity = &after[1..1 + semi];
            let decoded = match entity {
                "amp" => Some("&"),
                "lt" => Some("<"),
                "gt" => Some(">"),
                "quot" => Some("\""),
                "apos" => Some("'"),
                "nbsp" => Some(" "),
                "mdash" => Some("—"),
                "ndash" => Some("–"),
                "lsquo" => Some("‘"),
                "rsquo" => Some("’"),
                "ldquo" => Some("“"),
                "rdquo" => Some("”"),
                "hellip" => Some("…"),
                "times" => Some("×"),
                "minus" => Some("−"),
                "plusmn" => Some("±"),
                "le" => Some("≤"),
                "ge" => Some("≥"),
                "alpha" => Some("α"),
                "beta" => Some("β"),
                "gamma" => Some("γ"),
                "delta" => Some("δ"),
                "mu" => Some("μ"),
                "sigma" => Some("σ"),
                _ => None,
            };
            if let Some(s) = decoded {
                out.push_str(s);
                rest = &after[2 + semi..];
                continue;
            }
            let decoded_char = if let Some(hex) = entity
                .strip_prefix("#x")
                .or_else(|| entity.strip_prefix("#X"))
            {
                u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
            } else if let Some(dec) = entity.strip_prefix('#') {
                dec.parse::<u32>().ok().and_then(char::from_u32)
            } else {
                None
            };
            if let Some(ch) = decoded_char {
                out.push(ch);
                rest = &after[2 + semi..];
                continue;
            }
        }
        out.push('&');
        rest = &after[1..];
    }
    out.push_str(rest);
    out
}

pub fn preserve_case_replace(word: &str, replacement_lower: &str) -> String {
    let mut chars = word.chars();
    let Some(first) = chars.next() else {
        return replacement_lower.to_string();
    };
    if first.is_uppercase() && word.chars().all(|c| !c.is_lowercase()) {
        return replacement_lower.to_ascii_uppercase();
    }
    if first.is_uppercase() {
        let mut r = replacement_lower.chars();
        if let Some(r0) = r.next() {
            return format!("{}{}", r0.to_ascii_uppercase(), r.as_str());
        }
    }
    replacement_lower.to_string()
}

pub fn split_glued_word_token(alpha: &str) -> Option<String> {
    if alpha.len() < 5 || !alpha.is_ascii() {
        return None;
    }
    let lower = alpha.to_ascii_lowercase();
    const EXACT_PAIRS: &[(&str, &str)] = &[
        ("ofthe", "of the"),
        ("inthe", "in the"),
        ("tothe", "to the"),
        ("forthe", "for the"),
        ("onthe", "on the"),
        ("bythe", "by the"),
        ("andthe", "and the"),
        ("fromthe", "from the"),
        ("withthe", "with the"),
        ("thatthe", "that the"),
        ("asthe", "as the"),
        ("isthe", "is the"),
        ("atthe", "at the"),
        ("ona", "on a"),
        ("asan", "as an"),
        ("inan", "in an"),
        ("toan", "to an"),
        ("wepropose", "we propose"),
        ("wepresent", "we present"),
        ("weintroduce", "we introduce"),
        ("wedemonstrate", "we demonstrate"),
        ("weshow", "we show"),
        ("thispaper", "this paper"),
    ];
    for &(glued, fixed) in EXACT_PAIRS {
        if lower == glued {
            return Some(preserve_case_replace(alpha, fixed));
        }
    }

    const PREFIXES: &[&str] = &[
        "as", "in", "of", "to", "on", "by", "is", "or", "an", "we", "it",
    ];
    const ACADEMIC_ROOTS: &[&str] = &[
        "reasoning",
        "agent",
        "agents",
        "model",
        "models",
        "system",
        "systems",
        "framework",
        "frameworks",
        "benchmark",
        "benchmarks",
        "harness",
        "harnesses",
        "security",
        "testing",
        "execution",
        "evaluation",
        "learning",
        "language",
        "context",
        "memory",
        "planning",
        "tooling",
        "software",
        "coding",
        "prompting",
        "workflow",
        "workflows",
        "pipeline",
        "pipelines",
        "architecture",
        "architectures",
        "subsystem",
        "subsystems",
        "component",
        "components",
        "capabilities",
        "mechanism",
        "mechanisms",
        "strategies",
        "environment",
        "environments",
        "deployment",
        "deployments",
        "verification",
        "orchestration",
    ];
    for p in PREFIXES {
        if let Some(rest) = lower.strip_prefix(p) {
            if ACADEMIC_ROOTS.contains(&rest) {
                return Some(preserve_case_replace(alpha, &format!("{p} {rest}")));
            }
        }
    }

    const SUFFIXES: &[&str] = &[
        "from", "with", "into", "that", "this", "which", "through", "across", "between", "within",
        "without", "toward", "under", "where", "when", "while", "over", "and", "for", "the", "are",
        "has", "can", "may", "not", "but", "via", "per",
    ];
    const SUFFIX_STEMS: &[&str] = &[
        "bottleneck",
        "framework",
        "harness",
        "system",
        "model",
        "agent",
        "context",
        "memory",
        "workflow",
        "pipeline",
        "benchmark",
        "security",
        "execution",
        "evaluation",
        "architecture",
        "performance",
        "capability",
        "mechanism",
        "environment",
        "deployment",
        "language",
        "software",
        "reasoning",
        "planning",
        "verification",
        "orchestration",
        "coordination",
        "alignment",
        "reliability",
        "scalability",
        "observability",
        "governance",
        "engineering",
        "subsystem",
        "subsystems",
    ];
    for stem in SUFFIX_STEMS {
        if let Some(rest) = lower.strip_prefix(stem) {
            if SUFFIXES.contains(&rest) {
                return Some(preserve_case_replace(alpha, &format!("{stem} {rest}")));
            }
        }
    }

    const MODIFIERS: &[&str] = &[
        "core", "main", "key", "base", "high", "low", "deep", "wide", "fast", "full", "real",
        "true", "open", "safe", "new", "raw",
    ];
    const MOD_NOUNS: &[&str] = &[
        "subsystem",
        "subsystems",
        "system",
        "systems",
        "component",
        "components",
        "module",
        "modules",
        "layer",
        "layers",
        "model",
        "models",
        "agent",
        "agents",
        "framework",
        "frameworks",
        "harness",
        "harnesses",
        "benchmark",
        "benchmarks",
        "metric",
        "metrics",
        "task",
        "tasks",
        "workflow",
        "workflows",
        "pipeline",
        "pipelines",
        "mechanism",
        "mechanisms",
        "capabilities",
        "architecture",
        "architectures",
        "challenge",
        "challenges",
        "limitation",
        "limitations",
        "requirement",
        "requirements",
        "principle",
        "principles",
        "property",
        "properties",
        "feature",
        "features",
    ];
    for m in MODIFIERS {
        if let Some(rest) = lower.strip_prefix(m) {
            if MOD_NOUNS.contains(&rest) {
                return Some(preserve_case_replace(alpha, &format!("{m} {rest}")));
            }
        }
    }

    None
}

pub fn repair_broken_hyphen_token(token: &str) -> Option<String> {
    if !token.contains('-') || token.contains("://") {
        return None;
    }
    let lower = token.to_ascii_lowercase();
    const BROKEN_HYPHENS: &[(&str, &str)] = &[
        ("lan-guage", "language"),
        ("eval-uation", "evaluation"),
        ("evalu-ation", "evaluation"),
        ("architec-ture", "architecture"),
        ("perfor-mance", "performance"),
        ("frame-work", "framework"),
        ("algo-rithm", "algorithm"),
        ("mechan-ism", "mechanism"),
        ("pro-cessing", "processing"),
        ("gen-eration", "generation"),
        ("opti-mization", "optimization"),
        ("imple-mentation", "implementation"),
        ("experi-mental", "experimental"),
        ("cyberse-curity", "cybersecurity"),
        ("vulnera-bility", "vulnerability"),
        ("infra-structure", "infrastructure"),
        ("deploy-ment", "deployment"),
        ("manage-ment", "management"),
        ("environ-ment", "environment"),
        ("represen-tation", "representation"),
        ("communi-cation", "communication"),
        ("collabo-ration", "collaboration"),
        ("execu-tion", "execution"),
        ("interac-tion", "interaction"),
        ("autono-mous", "autonomous"),
        ("capabil-ities", "capabilities"),
        ("reliabil-ity", "reliability"),
    ];
    let lead_len = token.len()
        - token
            .trim_start_matches(|c: char| !c.is_alphanumeric())
            .len();
    let trimmed_start = &token[lead_len..];
    let body_len = trimmed_start
        .trim_end_matches(|c: char| !c.is_alphanumeric())
        .len();
    let lead = &token[..lead_len];
    let body = &trimmed_start[..body_len];
    let trail = &trimmed_start[body_len..];
    let body_lower = body.to_ascii_lowercase();
    let _ = lower;
    for &(broken, fixed) in BROKEN_HYPHENS {
        if body_lower == broken {
            return Some(format!(
                "{lead}{}{trail}",
                preserve_case_replace(body, fixed)
            ));
        }
    }
    None
}

/// Clean PDF extraction artifacts such as soft hyphens, broken mid-word hyphens (`lan-guage`),
/// hyphenated line wraps (`word- next`), and glued tokens (`asreasoning`, `bottleneckfrom`).
pub fn clean_pdf_extraction_artifacts(input: &str) -> String {
    let no_soft = input.replace('\u{00AD}', "");
    let raw_tokens: Vec<&str> = no_soft.split_whitespace().collect();
    if raw_tokens.is_empty() {
        return String::new();
    }

    const REAL_HYPHEN_PREFIXES: &[&str] = &[
        "self", "multi", "pre", "post", "non", "co", "re", "sub", "inter", "cross", "open", "real",
        "end", "high", "low", "fine", "zero", "few", "long", "short", "full", "auto", "meta", "ai",
        "llm", "git", "agent", "harness", "code", "tool", "task", "state", "time", "data", "model",
        "test", "bench", "cyber",
    ];

    // Step 1: Join line-break hyphens like `architec- ture` when prefix is not a real compound prefix.
    let mut joined: Vec<String> = Vec::with_capacity(raw_tokens.len());
    let mut idx = 0;
    while idx < raw_tokens.len() {
        let cur = raw_tokens[idx];
        if cur.len() >= 3
            && cur.ends_with('-')
            && !cur.ends_with("--")
            && cur[..cur.len() - 1]
                .chars()
                .all(|c| c.is_ascii_alphabetic())
        {
            if let Some(next) = raw_tokens.get(idx + 1) {
                let prefix_lower = cur[..cur.len() - 1].to_ascii_lowercase();
                if next.starts_with(|c: char| c.is_ascii_lowercase())
                    && !REAL_HYPHEN_PREFIXES.contains(&prefix_lower.as_str())
                {
                    joined.push(format!("{}{}", &cur[..cur.len() - 1], next));
                    idx += 2;
                    continue;
                }
            }
        }
        joined.push(cur.to_string());
        idx += 1;
    }

    // Step 2: Repair known broken hyphens, glued tokens, and missing spaces after commas/periods.
    let mut out_tokens: Vec<String> = Vec::with_capacity(joined.len());
    for tok in joined {
        let lower = tok.to_ascii_lowercase();
        if lower.contains("http://")
            || lower.contains("https://")
            || lower.contains("github.com")
            || lower.contains("doi.org")
            || lower.contains('@')
        {
            out_tokens.push(tok);
            continue;
        }
        if let Some(fixed) = repair_broken_hyphen_token(&tok) {
            out_tokens.push(fixed);
            continue;
        }
        // Repair comma glued lowercase words (`foo,bar` -> `foo, bar`) or period-capital (`end.Start` -> `end. Start`).
        let mut space_fixed = String::with_capacity(tok.len() + 4);
        let chars: Vec<char> = tok.chars().collect();
        for (ci, &ch) in chars.iter().enumerate() {
            space_fixed.push(ch);
            if let Some(&next_ch) = chars.get(ci + 1) {
                let prev_lower = ci > 0 && chars[ci - 1].is_ascii_lowercase();
                if prev_lower
                    && ((ch == ',' && next_ch.is_ascii_alphabetic())
                        || (matches!(ch, '.' | ';' | ':') && next_ch.is_ascii_uppercase()))
                {
                    space_fixed.push(' ');
                }
            }
        }
        for sub in space_fixed.split_whitespace() {
            let lead_len = sub.len()
                - sub
                    .trim_start_matches(|c: char| !c.is_ascii_alphabetic())
                    .len();
            let after_lead = &sub[lead_len..];
            let body_len = after_lead
                .trim_end_matches(|c: char| !c.is_ascii_alphabetic())
                .len();
            let lead = &sub[..lead_len];
            let body = &after_lead[..body_len];
            let trail = &after_lead[body_len..];
            if !body.is_empty() && body.len() == after_lead.len() - trail.len() {
                if let Some(split) = split_glued_word_token(body) {
                    out_tokens.push(format!("{lead}{split}{trail}"));
                    continue;
                }
            }
            out_tokens.push(sub.to_string());
        }
    }

    out_tokens.join(" ")
}

/// Strip HTML/XML/JATS tags (including entity-encoded `<div...>` / `<br>` leaks),
/// decode common HTML entities, repair PDF extraction gluing, and collapse whitespace.
pub fn clean_markup_text(input: &str) -> String {
    // Decode entities first (up to 2 passes) so entity-encoded `&lt;div&gt;` / `&amp;lt;br&amp;gt;`
    // become real tags before stripping.
    let mut pre = decode_html_entities(input);
    if pre.contains("&lt;") || pre.contains("&gt;") || pre.contains("&#") {
        pre = decode_html_entities(&pre);
    }

    let mut stripped = String::with_capacity(pre.len());
    let bytes = pre.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'<' {
            let next = bytes.get(i + 1).copied();
            let looks_like_tag = next
                .is_some_and(|b| b.is_ascii_alphabetic() || b == b'/' || b == b'!' || b == b'?');
            if looks_like_tag {
                if let Some(rel_end) = pre[i + 1..].find('>') {
                    let candidate = &pre[i + 1..i + 1 + rel_end];
                    if rel_end <= 320 && !candidate.contains('<') && !candidate.contains('$') {
                        if !stripped.ends_with(' ') && !stripped.is_empty() {
                            stripped.push(' ');
                        }
                        i = i + 1 + rel_end + 1;
                        continue;
                    }
                }
            }
        }
        let ch = pre[i..].chars().next().unwrap();
        stripped.push(ch);
        i += ch.len_utf8();
    }
    let decoded = decode_html_entities(&stripped);
    clean_pdf_extraction_artifacts(&decoded)
}

pub fn strip_markup_tags(input: &str) -> String {
    clean_markup_text(input)
}

pub fn clean_bare_doi(raw: Option<&str>) -> Option<String> {
    raw.map(strip_doi_prefix)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub fn rerank_lit_hits(hits: &mut [LitHit], prioritize: &str) {
    match prioritize {
        "recency" => {
            hits.sort_by(|a, b| compare_dates(&a.publication_date, &b.publication_date, true))
        }
        "historical" => {
            hits.sort_by(|a, b| compare_dates(&a.publication_date, &b.publication_date, false))
        }
        "popular" => hits.sort_by(|a, b| {
            b.citations
                .or(b.votes)
                .unwrap_or_default()
                .cmp(&a.citations.or(a.votes).unwrap_or_default())
        }),
        _ => {}
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpmcFullTextUrl {
    #[serde(default)]
    availability_code: Option<String>,
    #[serde(default)]
    document_style: Option<String>,
    #[serde(default)]
    url: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpmcFullTextUrlList {
    #[serde(default)]
    full_text_url: Vec<EpmcFullTextUrl>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EuropePmcPaper {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub pmid: Option<String>,
    #[serde(default)]
    pub pmcid: Option<String>,
    #[serde(default)]
    pub doi: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub abstract_text: Option<String>,
    #[serde(default)]
    pub author_string: Option<String>,
    #[serde(default)]
    pub journal_title: Option<String>,
    #[serde(default)]
    pub first_publication_date: Option<String>,
    #[serde(default)]
    pub pub_year: Option<String>,
    #[serde(default)]
    pub cited_by_count: Option<i64>,
    #[serde(default)]
    full_text_url_list: Option<EpmcFullTextUrlList>,
}

impl EuropePmcPaper {
    pub fn oa_url(&self) -> Option<String> {
        if let Some(list) = &self.full_text_url_list {
            let pdf = list.full_text_url.iter().find(|u| {
                u.availability_code.as_deref() == Some("OA")
                    && u.document_style.as_deref() == Some("pdf")
                    && u.url.as_deref().is_some_and(|s| !s.trim().is_empty())
            });
            if let Some(u) = pdf.and_then(|u| u.url.clone()) {
                return Some(u);
            }
            let any_oa = list.full_text_url.iter().find(|u| {
                u.availability_code.as_deref() == Some("OA")
                    && u.url.as_deref().is_some_and(|s| !s.trim().is_empty())
            });
            if let Some(u) = any_oa.and_then(|u| u.url.clone()) {
                return Some(u);
            }
        }
        self.pmcid
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|pmc| format!("https://europepmc.org/articles/{pmc}"))
    }

    pub fn into_lit_hit(self) -> LitHit {
        let oa_url = self.oa_url();
        let doi = clean_bare_doi(self.doi.as_deref());
        let id = self
            .pmcid
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| doi.clone())
            .or_else(|| {
                self.pmid
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or(self.id);
        let publication_date = self
            .first_publication_date
            .filter(|d| !d.trim().is_empty())
            .or_else(|| self.pub_year.filter(|y| !y.trim().is_empty()));
        let authors: Vec<String> = self
            .author_string
            .as_deref()
            .map(|s| {
                s.split(',')
                    .map(|a| a.trim().to_string())
                    .filter(|a| !a.is_empty())
                    .take(6)
                    .collect()
            })
            .unwrap_or_default();
        let venue = self
            .journal_title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        LitHit {
            source: "europepmc".to_string(),
            id,
            title: self
                .title
                .as_deref()
                .map(strip_markup_tags)
                .unwrap_or_default(),
            abstract_: self
                .abstract_text
                .as_deref()
                .map(strip_markup_tags)
                .unwrap_or_default(),
            publication_date,
            votes: None,
            citations: self.cited_by_count,
            snippets: Vec::new(),
            doi,
            arxiv_id: None,
            tldr: None,
            github_repo: None,
            oa_url,
            authors,
            venue,
            topics: Vec::new(),
            openalex_id: None,
            references: Vec::new(),
            also_in: Vec::new(),
            project_url: None,
            relevance_score: None,
            low_relevance: None,
        }
    }
}

pub fn europepmc_discovery_url(
    base: &str,
    query: &str,
    options: LitDiscoveryOptions<'_>,
) -> Result<url::Url> {
    let fetch_limit = if options.prioritize == "default" {
        options.limit
    } else {
        options.limit.saturating_mul(4).max(40)
    };
    let effective_query = if options.published_after.is_some() || options.published_before.is_some()
    {
        let after = options.published_after.unwrap_or("1000-01-01");
        let before = options.published_before.unwrap_or("3000-12-31");
        format!("({query}) AND (FIRST_PDATE:[{after} TO {before}])")
    } else {
        query.to_string()
    };
    let mut url = url::Url::parse(&format!("{base}/search"))?;
    url.query_pairs_mut()
        .append_pair("query", &effective_query)
        .append_pair("format", "json")
        .append_pair("resultType", "core")
        .append_pair("pageSize", &fetch_limit.clamp(1, 100).to_string());
    Ok(url)
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum OneOrMany<T> {
    One(T),
    Many(Vec<T>),
}

impl<T> OneOrMany<T> {
    fn into_vec(self) -> Vec<T> {
        match self {
            OneOrMany::One(v) => vec![v],
            OneOrMany::Many(vs) => vs,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct DblpAuthorEntry {
    #[serde(default)]
    text: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DblpAuthors {
    #[serde(default)]
    author: Option<OneOrMany<DblpAuthorEntry>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DblpInfo {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    venue: Option<OneOrMany<String>>,
    #[serde(rename = "type", default)]
    pub pub_type: Option<String>,
    #[serde(default)]
    pub year: Option<String>,
    #[serde(default)]
    pub doi: Option<String>,
    #[serde(default)]
    ee: Option<OneOrMany<String>>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    authors: Option<DblpAuthors>,
}

impl DblpInfo {
    pub fn author_names(&self) -> Vec<String> {
        self.authors
            .as_ref()
            .and_then(|a| a.author.clone())
            .map(OneOrMany::into_vec)
            .unwrap_or_default()
            .into_iter()
            .map(|a| a.text.trim().to_string())
            .filter(|s| !s.is_empty())
            .collect()
    }

    pub fn venue_text(&self) -> Option<String> {
        let venues = self
            .venue
            .clone()
            .map(OneOrMany::into_vec)
            .unwrap_or_default()
            .into_iter()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
            .collect::<Vec<_>>();
        (!venues.is_empty()).then(|| venues.join(", "))
    }

    pub fn ee_url(&self) -> Option<String> {
        self.ee
            .clone()
            .map(OneOrMany::into_vec)
            .unwrap_or_default()
            .into_iter()
            .map(|u| u.trim().to_string())
            .find(|u| !u.is_empty())
    }

    pub fn into_lit_hit(self) -> LitHit {
        let oa_url = self.ee_url();
        let venue = self.venue_text();
        let doi = clean_bare_doi(self.doi.as_deref());
        let title = strip_markup_tags(self.title.trim().trim_end_matches('.'));
        let id = doi
            .clone()
            .or_else(|| self.url.clone())
            .unwrap_or_else(|| title.clone());
        let abstract_ = [venue.as_deref(), self.pub_type.as_deref()]
            .into_iter()
            .flatten()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" · ");
        let authors: Vec<String> = self.author_names().into_iter().take(6).collect();
        let publication_date = self.year.filter(|y| !y.trim().is_empty());
        LitHit {
            source: "dblp".to_string(),
            id,
            title,
            abstract_,
            publication_date,
            votes: None,
            citations: None,
            snippets: Vec::new(),
            doi,
            arxiv_id: None,
            tldr: None,
            github_repo: None,
            oa_url,
            authors,
            venue,
            topics: Vec::new(),
            openalex_id: None,
            references: Vec::new(),
            also_in: Vec::new(),
            project_url: None,
            relevance_score: None,
            low_relevance: None,
        }
    }
}

pub fn dblp_discovery_url(
    base: &str,
    query: &str,
    options: LitDiscoveryOptions<'_>,
) -> Result<url::Url> {
    let fetch_limit = if options.prioritize == "default" {
        options.limit
    } else {
        options.limit.saturating_mul(4).max(40)
    };
    let mut url = url::Url::parse(&format!("{base}/search/publ/api"))?;
    url.query_pairs_mut()
        .append_pair("q", query)
        .append_pair("format", "json")
        .append_pair("h", &fetch_limit.clamp(1, 100).to_string());
    Ok(url)
}

pub fn parse_dblp_hits(raw: &str, options: LitDiscoveryOptions<'_>) -> Result<Vec<LitHit>> {
    #[derive(Deserialize)]
    struct HitItem {
        info: DblpInfo,
    }
    #[derive(Deserialize)]
    struct Hits {
        #[serde(default)]
        hit: Vec<HitItem>,
    }
    #[derive(Deserialize)]
    struct ResultBody {
        #[serde(default)]
        hits: Option<Hits>,
    }
    #[derive(Deserialize)]
    struct Resp {
        result: ResultBody,
    }
    let body: Resp = serde_json::from_str(raw)?;
    let items = body.result.hits.map(|h| h.hit).unwrap_or_default();
    let mut hits: Vec<LitHit> = items
        .into_iter()
        .map(|item| item.info.into_lit_hit())
        .filter(|h| {
            matches_date_bounds(
                h.publication_date.as_deref(),
                options.published_after,
                options.published_before,
            )
        })
        .collect();
    rerank_lit_hits(&mut hits, options.prioritize);
    hits.truncate(options.limit as usize);
    Ok(hits)
}

pub fn deserialize_null_default<'de, D, T>(deserializer: D) -> std::result::Result<T, D::Error>
where
    T: Default + Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    let opt = Option::deserialize(deserializer)?;
    Ok(opt.unwrap_or_default())
}

#[derive(Debug, Clone, Deserialize)]
pub struct CrossrefDateParts {
    #[serde(
        rename = "date-parts",
        default,
        deserialize_with = "deserialize_null_default"
    )]
    date_parts: Vec<Vec<Option<i32>>>,
}

impl CrossrefDateParts {
    fn formatted(&self) -> Option<String> {
        let parts = self.date_parts.first()?;
        let nums: Vec<i32> = parts.iter().filter_map(|v| *v).collect();
        match nums.as_slice() {
            [y, m, d, ..] => Some(format!("{y:04}-{m:02}-{d:02}")),
            [y, m] => Some(format!("{y:04}-{m:02}")),
            [y] => Some(format!("{y:04}")),
            [] => None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct CrossrefLink {
    #[serde(rename = "URL", default, deserialize_with = "deserialize_null_default")]
    url: String,
    #[serde(rename = "content-type", default)]
    content_type: Option<String>,
    #[serde(rename = "intended-application", default)]
    intended_application: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CrossrefAuthor {
    #[serde(default)]
    given: Option<String>,
    #[serde(default)]
    family: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CrossrefWork {
    #[serde(rename = "DOI", default, deserialize_with = "deserialize_null_default")]
    pub doi: String,
    #[serde(rename = "type", default)]
    pub work_type: Option<String>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    pub title: Vec<String>,
    #[serde(rename = "abstract", default)]
    pub abstract_text: Option<String>,
    #[serde(
        rename = "container-title",
        default,
        deserialize_with = "deserialize_null_default"
    )]
    pub container_title: Vec<String>,
    #[serde(default)]
    pub publisher: Option<String>,
    #[serde(rename = "is-referenced-by-count", default)]
    pub cited_by_count: Option<i64>,
    #[serde(default)]
    published: Option<CrossrefDateParts>,
    #[serde(rename = "published-online", default)]
    published_online: Option<CrossrefDateParts>,
    #[serde(rename = "published-print", default)]
    published_print: Option<CrossrefDateParts>,
    #[serde(default)]
    issued: Option<CrossrefDateParts>,
    #[serde(rename = "URL", default)]
    pub url: Option<String>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    link: Vec<CrossrefLink>,
    #[serde(default, deserialize_with = "deserialize_null_default")]
    author: Vec<CrossrefAuthor>,
}

impl CrossrefWork {
    pub fn title_text(&self) -> String {
        self.title
            .first()
            .map(|t| strip_markup_tags(t))
            .unwrap_or_default()
    }

    pub fn venue_text(&self) -> Option<String> {
        self.container_title
            .first()
            .map(|v| strip_markup_tags(v))
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    }

    pub fn publication_date(&self) -> Option<String> {
        let candidates = [
            self.published_online
                .as_ref()
                .and_then(CrossrefDateParts::formatted),
            self.issued.as_ref().and_then(CrossrefDateParts::formatted),
            self.published
                .as_ref()
                .and_then(CrossrefDateParts::formatted),
            self.published_print
                .as_ref()
                .and_then(CrossrefDateParts::formatted),
        ];
        candidates
            .into_iter()
            .flatten()
            .find(|cand| !is_future_date(cand))
    }

    pub fn pdf_url(&self) -> Option<String> {
        let mut pdf_links = self.link.iter().filter(|l| {
            l.content_type
                .as_deref()
                .is_some_and(|ct| ct.eq_ignore_ascii_case("application/pdf"))
                && !l.url.trim().is_empty()
                && !l
                    .intended_application
                    .as_deref()
                    .is_some_and(|app| app.eq_ignore_ascii_case("similarity-checking"))
        });
        pdf_links
            .clone()
            .find(|l| {
                !l.intended_application
                    .as_deref()
                    .is_some_and(|app| app.eq_ignore_ascii_case("text-mining"))
            })
            .or_else(|| pdf_links.next())
            .map(|l| l.url.trim().to_string())
    }

    pub fn author_names(&self) -> Vec<String> {
        self.author
            .iter()
            .filter_map(|a| {
                if let Some(name) = a.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    return Some(name.to_string());
                }
                match (a.given.as_deref(), a.family.as_deref()) {
                    (Some(g), Some(f)) => Some(format!("{} {}", g.trim(), f.trim())),
                    (None, Some(f)) => Some(f.trim().to_string()),
                    (Some(g), None) => Some(g.trim().to_string()),
                    (None, None) => None,
                }
            })
            .collect()
    }

    pub fn into_lit_hit(self) -> LitHit {
        let oa_url = self.pdf_url();
        let publication_date = self.publication_date();
        let title = self.title_text();
        let venue = self.venue_text();
        let abstract_ = self
            .abstract_text
            .as_deref()
            .map(strip_markup_tags)
            .unwrap_or_default();
        let authors: Vec<String> = self.author_names().into_iter().take(6).collect();
        let doi = clean_bare_doi(Some(&self.doi));
        let id = doi.clone().unwrap_or(self.doi);
        LitHit {
            source: "crossref".to_string(),
            id,
            title,
            abstract_,
            publication_date,
            votes: None,
            citations: self.cited_by_count,
            snippets: Vec::new(),
            doi,
            arxiv_id: None,
            tldr: None,
            github_repo: None,
            oa_url,
            authors,
            venue,
            topics: Vec::new(),
            openalex_id: None,
            references: Vec::new(),
            also_in: Vec::new(),
            project_url: None,
            relevance_score: None,
            low_relevance: None,
        }
    }
}

pub fn is_acceptable_crossref_work(work: &CrossrefWork, query: &str) -> bool {
    if let Some(kind) = work.work_type.as_deref().map(str::trim) {
        if !kind.is_empty()
            && !matches!(
                kind,
                "journal-article" | "proceedings-article" | "posted-content"
            )
        {
            return false;
        }
    }

    let doi_lower = clean_bare_doi(Some(&work.doi))
        .unwrap_or_else(|| work.doi.trim().to_string())
        .to_ascii_lowercase();
    if !doi_lower.starts_with("10.") || !doi_lower.contains('/') {
        return false;
    }
    const NON_ACADEMIC_PREFIXES: &[&str] = &[
        "10.1093/oed/",
        "10.1093/ww/",
        "10.1093/odnb/",
        "10.1093/acref/",
    ];
    if NON_ACADEMIC_PREFIXES
        .iter()
        .any(|prefix| doi_lower.starts_with(prefix))
    {
        return false;
    }

    let title = work.title_text();
    let title_trimmed = title.trim();
    if title_trimmed.len() < 4 {
        return false;
    }
    let title_lower = title_trimmed.to_ascii_lowercase();
    if title_lower.ends_with(", n.")
        || title_lower.ends_with(", v.")
        || title_lower.ends_with(", adj.")
        || title_lower.ends_with(", adv.")
    {
        return false;
    }

    let abs = work
        .abstract_text
        .as_deref()
        .map(strip_markup_tags)
        .unwrap_or_default();
    let abs_lower = abs.to_ascii_lowercase();
    let authors = work.author_names();
    let cites = work.cited_by_count.unwrap_or(0);

    // Filter out unverified marketing/blog posts on ResearchHub and consumer pet-gear promos.
    const CONSUMER_NOISE_TERMS: &[&str] = &[
        "dog harness",
        "led harness",
        "no pull",
        "radpaws",
        "pet collar",
        "dog leash",
    ];
    if CONSUMER_NOISE_TERMS
        .iter()
        .any(|kw| title_lower.contains(kw) || abs_lower.contains(kw))
    {
        return false;
    }
    if doi_lower.starts_with("10.55277/researchhub.")
        && (authors.is_empty() || abs.chars().count() < 120 || cites < 1)
    {
        return false;
    }

    // Filter orphan entries with missing abstract + missing authors or zero citations (non-proceedings).
    if abs.trim().is_empty()
        && (authors.is_empty()
            || (cites == 0 && work.work_type.as_deref() != Some("proceedings-article")))
    {
        return false;
    }

    // Require lexical query token matches across title / abstract (not venue alone)
    // so off-topic Crossref hits that only match a journal name or a single common word
    // in a multi-word query are filtered out.
    let q_tokens: Vec<String> = query
        .split(|c: char| !c.is_alphanumeric())
        .map(|t| t.to_ascii_lowercase())
        .filter(|t| {
            t.len() >= 3
                && t.is_ascii()
                && !matches!(
                    t.as_str(),
                    "the" | "and" | "for" | "with" | "from" | "how" | "into" | "using"
                )
        })
        .collect();
    if !q_tokens.is_empty() {
        let hay = format!("{title_lower} {abs_lower}");
        let min_matches = if q_tokens.len() >= 3 { 2 } else { 1 };
        let matches = q_tokens
            .iter()
            .filter(|tok| hay.contains(tok.as_str()))
            .count();
        if matches < min_matches {
            return false;
        }
    } else {
        let non_ascii_terms: Vec<&str> = query
            .split_whitespace()
            .map(str::trim)
            .filter(|t| !t.is_ascii() && t.chars().count() >= 2)
            .collect();
        if !non_ascii_terms.is_empty() {
            let hay = format!("{title_lower} {abs_lower}");
            if !non_ascii_terms.iter().any(|tok| hay.contains(tok)) {
                return false;
            }
        }
    }

    true
}

pub fn crossref_discovery_url(
    base: &str,
    query: &str,
    mailto: Option<&str>,
    options: LitDiscoveryOptions<'_>,
) -> Result<url::Url> {
    let fetch_limit = if options.prioritize == "default" {
        options.limit
    } else {
        options.limit.saturating_mul(4).max(40)
    };
    let mut url = url::Url::parse(&format!("{base}/works"))?;
    {
        let mut params = url.query_pairs_mut();
        params.append_pair("query.bibliographic", query);
        params.append_pair("rows", &fetch_limit.clamp(1, 100).to_string());
        if let Some(mailto) = mailto {
            params.append_pair("mailto", mailto);
        }
        let mut filters = vec![
            "type:journal-article".to_string(),
            "type:proceedings-article".to_string(),
            "type:posted-content".to_string(),
        ];
        if let Some(after) = options.published_after {
            filters.push(format!("from-pub-date:{after}"));
        }
        if let Some(before) = options.published_before {
            filters.push(format!("until-pub-date:{before}"));
        }
        params.append_pair("filter", &filters.join(","));
    }
    Ok(url)
}

pub fn crossref_user_agent(mailto: Option<&str>) -> String {
    match mailto {
        Some(m) if !m.trim().is_empty() => format!(
            "openresearch-cli/{} (mailto:{})",
            env!("CARGO_PKG_VERSION"),
            m.trim()
        ),
        _ => format!("openresearch-cli/{}", env!("CARGO_PKG_VERSION")),
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct CoreAuthor {
    #[serde(default)]
    name: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoreWork {
    #[serde(default)]
    pub id: serde_json::Value,
    #[serde(default)]
    pub doi: Option<String>,
    #[serde(default)]
    pub arxiv_id: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(rename = "abstract", default)]
    pub abstract_text: Option<String>,
    #[serde(default)]
    pub published_date: Option<String>,
    #[serde(default)]
    pub year_published: Option<i32>,
    #[serde(default)]
    pub citation_count: Option<i64>,
    #[serde(default)]
    pub download_url: Option<String>,
    #[serde(default)]
    pub source_fulltext_urls: Vec<String>,
    #[serde(default)]
    pub document_type: Option<String>,
    #[serde(default)]
    authors: Vec<CoreAuthor>,
}

impl CoreWork {
    pub fn id_string(&self) -> String {
        match &self.id {
            serde_json::Value::Number(n) => n.to_string(),
            serde_json::Value::String(s) => s.trim().to_string(),
            _ => String::new(),
        }
    }

    pub fn author_names(&self) -> Vec<String> {
        self.authors
            .iter()
            .filter_map(|a| a.name.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect()
    }

    pub fn oa_url(&self) -> Option<String> {
        self.download_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                self.source_fulltext_urls
                    .iter()
                    .map(|u| u.trim())
                    .find(|u| !u.is_empty())
                    .map(str::to_string)
            })
    }

    pub fn into_lit_hit(self) -> LitHit {
        let authors: Vec<String> = self.author_names().into_iter().take(6).collect();
        let oa_url = self.oa_url();
        let core_id = self.id_string();
        let doi = clean_bare_doi(self.doi.as_deref());
        let arxiv_id = self
            .arxiv_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|id| versionless_id(id).to_string());
        let id = doi.clone().or_else(|| arxiv_id.clone()).unwrap_or(core_id);
        let publication_date = normalize_hf_date(self.published_date.as_deref())
            .or_else(|| self.year_published.map(|y| format!("{y:04}")));
        LitHit {
            source: "core".to_string(),
            id,
            title: clean_markup_text(&self.title.unwrap_or_default()),
            abstract_: clean_markup_text(&self.abstract_text.unwrap_or_default()),
            publication_date,
            votes: None,
            citations: self.citation_count,
            snippets: Vec::new(),
            doi,
            arxiv_id,
            tldr: None,
            github_repo: None,
            oa_url,
            authors,
            venue: None,
            topics: Vec::new(),
            openalex_id: None,
            references: Vec::new(),
            also_in: Vec::new(),
            project_url: None,
            relevance_score: None,
            low_relevance: None,
        }
    }
}

pub fn core_discovery_url(
    base: &str,
    query: &str,
    options: LitDiscoveryOptions<'_>,
) -> Result<url::Url> {
    let fetch_limit = if options.prioritize == "default" {
        options.limit
    } else {
        options.limit.saturating_mul(4).max(40)
    };
    let mut url = url::Url::parse(&format!("{base}/search/works/"))?;
    url.query_pairs_mut()
        .append_pair("q", query)
        .append_pair("limit", &fetch_limit.clamp(1, 100).to_string());
    Ok(url)
}

pub fn is_non_paper_core_work(work: &CoreWork) -> bool {
    if let Some(doc_type) = work.document_type.as_deref() {
        let lower = doc_type.trim().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "audio"
                | "podcast"
                | "video"
                | "sound"
                | "image"
                | "movingimage"
                | "stillimage"
                | "dataset"
                | "interactive resource"
                | "physicalobject"
        ) {
            return true;
        }
    }
    let has_scholarly_id = work.doi.as_deref().is_some_and(|d| !d.trim().is_empty())
        || work
            .arxiv_id
            .as_deref()
            .is_some_and(|a| !a.trim().is_empty());
    let empty_type = work
        .document_type
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .is_empty();
    if !has_scholarly_id && empty_type {
        let combined = format!(
            "{} {}",
            work.title.as_deref().unwrap_or(""),
            work.abstract_text.as_deref().unwrap_or("")
        )
        .to_ascii_lowercase();
        if [
            "podcast episode",
            "listen to this episode",
            "in this podcast",
            "audio recording",
        ]
        .iter()
        .any(|marker| combined.contains(marker))
        {
            return true;
        }
    }
    false
}

pub fn finalize_core_works(works: Vec<CoreWork>, options: LitDiscoveryOptions<'_>) -> Vec<LitHit> {
    let mut hits: Vec<LitHit> = works
        .into_iter()
        .filter(|w| !is_non_paper_core_work(w))
        .map(CoreWork::into_lit_hit)
        .filter(|h| {
            matches_date_bounds(
                h.publication_date.as_deref(),
                options.published_after,
                options.published_before,
            )
        })
        .collect();
    rerank_lit_hits(&mut hits, options.prioritize);
    hits.truncate(options.limit as usize);
    hits
}

#[derive(Debug, Clone, Deserialize)]
pub struct UnpaywallLocation {
    #[serde(default)]
    pub url_for_pdf: Option<String>,
    #[serde(default)]
    pub url_for_landing_page: Option<String>,
    #[serde(default)]
    pub url: Option<String>,
}

impl UnpaywallLocation {
    pub fn best_url(&self) -> Option<String> {
        self.url_for_pdf
            .as_deref()
            .or(self.url.as_deref())
            .or(self.url_for_landing_page.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct UnpaywallAuthor {
    #[serde(default)]
    given: Option<String>,
    #[serde(default)]
    family: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UnpaywallWork {
    #[serde(default)]
    pub doi: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub published_date: Option<String>,
    #[serde(default)]
    pub year: Option<i32>,
    #[serde(default)]
    pub is_oa: bool,
    #[serde(default)]
    pub journal_name: Option<String>,
    #[serde(default)]
    pub best_oa_location: Option<UnpaywallLocation>,
    #[serde(default)]
    z_authors: Vec<UnpaywallAuthor>,
}

impl UnpaywallWork {
    pub fn author_names(&self) -> Vec<String> {
        self.z_authors
            .iter()
            .filter_map(|a| match (a.given.as_deref(), a.family.as_deref()) {
                (Some(g), Some(f)) => Some(format!("{} {}", g.trim(), f.trim())),
                (None, Some(f)) => Some(f.trim().to_string()),
                (Some(g), None) => Some(g.trim().to_string()),
                (None, None) => None,
            })
            .collect()
    }

    pub fn oa_url(&self) -> Option<String> {
        self.best_oa_location
            .as_ref()
            .and_then(UnpaywallLocation::best_url)
    }

    pub fn into_lit_hit(self) -> LitHit {
        let oa_url = self.oa_url();
        let authors: Vec<String> = self.author_names().into_iter().take(6).collect();
        let doi = clean_bare_doi(Some(&self.doi));
        let id = doi.clone().unwrap_or(self.doi);
        let publication_date = self
            .published_date
            .filter(|d| !d.trim().is_empty())
            .or_else(|| self.year.map(|y| format!("{y:04}")));
        let venue = self
            .journal_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let abstract_ = venue
            .as_deref()
            .map(|j| {
                if self.is_oa {
                    format!("{j} · Open Access")
                } else {
                    j.to_string()
                }
            })
            .unwrap_or_default();
        LitHit {
            source: "unpaywall".to_string(),
            id,
            title: self.title.unwrap_or_default().trim().to_string(),
            abstract_,
            publication_date,
            votes: None,
            citations: None,
            snippets: Vec::new(),
            doi,
            arxiv_id: None,
            tldr: None,
            github_repo: None,
            oa_url,
            authors,
            venue,
            topics: Vec::new(),
            openalex_id: None,
            references: Vec::new(),
            also_in: Vec::new(),
            project_url: None,
            relevance_score: None,
            low_relevance: None,
        }
    }
}

pub fn unpaywall_lookup_url(base: &str, doi: &str, email: &str) -> Result<url::Url> {
    let bare = strip_doi_prefix(doi.trim());
    let mut url = url::Url::parse(&format!("{base}/{}", urlencoding::encode(bare)))?;
    url.query_pairs_mut().append_pair("email", email);
    Ok(url)
}

pub fn extract_inline_doi(query: &str) -> Option<String> {
    let trimmed = query.trim();
    let bare = strip_doi_prefix(trimmed);
    let idx = bare.find("10.")?;
    let candidate = bare[idx..]
        .split([' ', '?', '#'])
        .next()
        .unwrap_or(&bare[idx..])
        .trim_end_matches([',', '.', ')']);
    (candidate.contains('/') && candidate.len() > 5).then(|| candidate.to_string())
}
