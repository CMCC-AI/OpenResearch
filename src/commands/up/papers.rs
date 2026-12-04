use super::*;
use axum::response::sse::{Event, KeepAlive, Sse};
use futures::Stream;
use std::collections::HashMap;
use std::convert::Infallible;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

// --- papers (new-project "from a paper" flow; proxies alphaXiv) ------------

#[derive(Deserialize)]
pub(super) struct PaperSearchQ {
    q: String,
}

pub(super) async fn search_papers_api(Query(q): Query<PaperSearchQ>) -> ApiResult {
    let query = q.q.trim();
    if query.is_empty() {
        return Ok(Json(json!({ "papers": [] })));
    }
    let papers = crate::client::search_papers_fast(query)
        .await
        .map_err(bad_request)?;
    Ok(Json(json!({ "papers": papers })))
}

#[derive(Deserialize)]
pub(super) struct PaperDiscoverQ {
    q: String,
    source: Option<String>,
    limit: Option<u32>,
    scope: Option<String>,
    nocache: Option<String>,
}

const ALL_LIT_SOURCES: [&str; 11] = [
    "alphaxiv",
    "openalex",
    "biorxiv",
    "pubmed",
    "semanticscholar",
    "huggingface",
    "europepmc",
    "dblp",
    "crossref",
    "core",
    "unpaywall",
];

const DISCOVER_CACHE_TTL: Duration = Duration::from_secs(300);
const DISCOVER_CACHE_MAX_ENTRIES: usize = 256;

#[derive(Clone)]
struct CachedHits {
    hits: Vec<crate::client::LitHit>,
    inserted_at: Instant,
}

type DiscoverCache = Mutex<HashMap<(String, String, u32), CachedHits>>;

fn discover_cache() -> &'static DiscoverCache {
    static CACHE: OnceLock<DiscoverCache> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_get(source: &str, query: &str, limit: u32) -> Option<Vec<crate::client::LitHit>> {
    let key = (source.to_string(), query.trim().to_lowercase(), limit);
    let mut map = discover_cache().lock().ok()?;
    let now = Instant::now();
    if let Some(entry) = map.get(&key) {
        if now.duration_since(entry.inserted_at) < DISCOVER_CACHE_TTL {
            return Some(entry.hits.clone());
        }
    }
    map.remove(&key);
    None
}

fn cache_put(source: &str, query: &str, limit: u32, hits: &[crate::client::LitHit]) {
    let Ok(mut map) = discover_cache().lock() else {
        return;
    };
    let now = Instant::now();
    map.retain(|_, v| now.duration_since(v.inserted_at) < DISCOVER_CACHE_TTL);
    if map.len() >= DISCOVER_CACHE_MAX_ENTRIES {
        if let Some(oldest_key) = map
            .iter()
            .min_by_key(|(_, v)| v.inserted_at)
            .map(|(k, _)| k.clone())
        {
            map.remove(&oldest_key);
        }
    }
    let key = (source.to_string(), query.trim().to_lowercase(), limit);
    map.insert(
        key,
        CachedHits {
            hits: hits.to_vec(),
            inserted_at: now,
        },
    );
}

fn is_truthy(val: Option<&str>) -> bool {
    matches!(
        val.map(str::trim).map(str::to_ascii_lowercase).as_deref(),
        Some("1" | "true" | "yes")
    )
}

pub(crate) fn source_matches_scope(source: &str, scope: &str) -> bool {
    match scope {
        "ai" => matches!(
            source,
            "alphaxiv"
                | "huggingface"
                | "semanticscholar"
                | "dblp"
                | "openalex"
                | "crossref"
                | "core"
                | "unpaywall"
        ),
        "biomed" => matches!(
            source,
            "pubmed"
                | "europepmc"
                | "biorxiv"
                | "openalex"
                | "semanticscholar"
                | "crossref"
                | "core"
                | "unpaywall"
        ),
        "engineering" => matches!(
            source,
            "openalex"
                | "semanticscholar"
                | "crossref"
                | "core"
                | "alphaxiv"
                | "dblp"
                | "unpaywall"
        ),
        _ => true,
    }
}

fn validate_discover_params(
    q: &PaperDiscoverQ,
) -> std::result::Result<(&str, &str, &str, u32, bool), ApiError> {
    let query = q.q.trim();
    if !(2..=500).contains(&query.chars().count()) {
        return Err(bad_request("query must contain 2 to 500 characters"));
    }
    let source = q.source.as_deref().unwrap_or("all");
    if source != "all" && !ALL_LIT_SOURCES.contains(&source) {
        return Err(bad_request("unknown literature source"));
    }
    let scope = q.scope.as_deref().unwrap_or("all");
    if !matches!(scope, "all" | "ai" | "biomed" | "engineering") {
        return Err(bad_request("unknown discovery scope"));
    }
    let limit = q.limit.unwrap_or(8).clamp(1, 25);
    let nocache = is_truthy(q.nocache.as_deref());
    Ok((query, source, scope, limit, nocache))
}

async fn fetch_single_source(
    source: &str,
    query: &str,
    limit: u32,
) -> crate::error::Result<Vec<crate::client::LitHit>> {
    use crate::client::{
        discover_core, discover_crossref, discover_dblp, discover_europepmc, discover_huggingface,
        discover_openalex, discover_papers_by_keyword, discover_pubmed, discover_semanticscholar,
        discover_unpaywall, HuggingFaceDiscoveryOptions, LitDiscoveryOptions, LitHit,
        OpenAlexDiscoveryOptions, PaperDiscoveryOptions, PubmedDiscoveryOptions,
        SemanticScholarDiscoveryOptions, BIORXIV_SOURCE_ID,
    };

    let lit_opts = LitDiscoveryOptions {
        limit,
        published_after: None,
        published_before: None,
        prioritize: "recency",
    };

    match source {
        "alphaxiv" => discover_papers_by_keyword(
            query,
            PaperDiscoveryOptions {
                published_after: None,
                published_before: None,
                prioritize: "recency",
            },
        )
        .await
        .map(|papers| {
            papers
                .into_iter()
                .take(limit as usize)
                .map(LitHit::from)
                .collect()
        }),
        "openalex" => {
            discover_openalex(
                query,
                OpenAlexDiscoveryOptions {
                    limit,
                    published_after: None,
                    published_before: None,
                    prioritize: "recency",
                    source_filter: None,
                },
            )
            .await
        }
        "biorxiv" => {
            discover_openalex(
                query,
                OpenAlexDiscoveryOptions {
                    limit,
                    published_after: None,
                    published_before: None,
                    prioritize: "recency",
                    source_filter: Some(BIORXIV_SOURCE_ID),
                },
            )
            .await
        }
        "pubmed" => {
            discover_pubmed(
                query,
                PubmedDiscoveryOptions {
                    limit,
                    published_after: None,
                    published_before: None,
                    prioritize: "recency",
                },
            )
            .await
        }
        "semanticscholar" => {
            discover_semanticscholar(
                query,
                SemanticScholarDiscoveryOptions {
                    limit,
                    published_after: None,
                    published_before: None,
                    prioritize: "recency",
                },
            )
            .await
        }
        "huggingface" => {
            discover_huggingface(
                query,
                HuggingFaceDiscoveryOptions {
                    limit,
                    published_after: None,
                    published_before: None,
                    prioritize: "recency",
                },
            )
            .await
        }
        "europepmc" => discover_europepmc(query, lit_opts).await,
        "dblp" => discover_dblp(query, lit_opts).await,
        "crossref" => discover_crossref(query, lit_opts).await,
        "core" => discover_core(query, lit_opts).await,
        "unpaywall" => discover_unpaywall(query, lit_opts).await,
        _ => Ok(Vec::new()),
    }
}

async fn fetch_source_with_cache(
    source: &str,
    query: &str,
    limit: u32,
    nocache: bool,
) -> (crate::error::Result<Vec<crate::client::LitHit>>, bool) {
    if !nocache {
        if let Some(hits) = cache_get(source, query, limit) {
            return (Ok(hits), true);
        }
    }
    let result = fetch_single_source(source, query, limit).await;
    if let Ok(ref hits) = result {
        cache_put(source, query, limit, hits);
    }
    (result, false)
}

async fn enrich_missing_oa_with_unpaywall(papers: &mut [crate::client::LitHit]) -> usize {
    let targets: Vec<(usize, String)> = papers
        .iter()
        .enumerate()
        .filter(|(_, p)| p.oa_url.is_none())
        .filter_map(|(idx, p)| normalized_doi(p).map(|doi| (idx, doi)))
        .take(6)
        .collect();
    if targets.is_empty() {
        return 0;
    }

    let mut set = tokio::task::JoinSet::new();
    for (idx, doi) in targets {
        set.spawn(async move {
            let work = crate::client::fetch_unpaywall_work(&doi)
                .await
                .ok()
                .flatten()?;
            let oa = work.oa_url()?;
            Some((idx, oa))
        });
    }

    let mut enriched = 0;
    let _ = tokio::time::timeout(Duration::from_secs(6), async {
        while let Some(res) = set.join_next().await {
            if let Ok(Some((idx, oa))) = res {
                if let Some(hit) = papers.get_mut(idx) {
                    if hit.oa_url.is_none() {
                        hit.oa_url = Some(oa);
                        if hit.source != "unpaywall"
                            && !hit.also_in.iter().any(|s| s == "unpaywall")
                        {
                            hit.also_in.push("unpaywall".to_string());
                        }
                        enriched += 1;
                    }
                }
            }
        }
    })
    .await;
    enriched
}

fn sorted_snapshot(merged: &[crate::client::LitHit]) -> Vec<crate::client::LitHit> {
    let mut snapshot = merged.to_vec();
    snapshot.sort_by(|a, b| {
        b.publication_date
            .cmp(&a.publication_date)
            .then_with(|| b.citations.unwrap_or(0).cmp(&a.citations.unwrap_or(0)))
    });
    snapshot
}

pub(super) async fn discover_papers_api(Query(q): Query<PaperDiscoverQ>) -> ApiResult {
    let (query, source, scope, limit, nocache) = validate_discover_params(&q)?;
    let disabled = crate::config::disabled_lit_sources();
    let enabled = |name: &str| !disabled.iter().any(|item| item == name);

    let mut source_errors = Vec::new();
    let mut active_primary: Vec<&'static str> = Vec::new();
    let mut run_unpaywall_enrichment = false;

    for name in ALL_LIT_SOURCES {
        let selected = source == "all" || source == name;
        if !selected {
            continue;
        }
        if source == "all" && !source_matches_scope(name, scope) {
            continue;
        }
        if !enabled(name) {
            source_errors
                .push(json!({ "source": name, "error": "source is disabled in settings" }));
            continue;
        }
        if source == "all" && name == "dblp" && crate::config::dblp_api_url_override().is_none() {
            continue;
        }
        if source == "all" && name == "unpaywall" {
            run_unpaywall_enrichment = true;
            continue;
        }
        active_primary.push(name);
    }

    let mut set = tokio::task::JoinSet::new();
    for name in active_primary {
        let q_owned = query.to_string();
        set.spawn(async move {
            let (res, _) = fetch_source_with_cache(name, &q_owned, limit, nocache).await;
            (name, res)
        });
    }

    let mut papers = Vec::new();
    while let Some(joined) = set.join_next().await {
        if let Ok((name, result)) = joined {
            match result {
                Ok(mut hits) => papers.append(&mut hits),
                Err(error) => {
                    source_errors.push(json!({ "source": name, "error": error.to_string() }))
                }
            }
        }
    }

    if source != "all" && papers.is_empty() && !source_errors.is_empty() {
        return Err(bad_request(
            source_errors[0]["error"]
                .as_str()
                .unwrap_or("paper discovery failed"),
        ));
    }

    papers = dedupe_and_merge_hits(papers);
    if run_unpaywall_enrichment {
        enrich_missing_oa_with_unpaywall(&mut papers).await;
    }
    let papers = sorted_snapshot(&papers);
    Ok(Json(
        json!({ "papers": papers, "sourceErrors": source_errors }),
    ))
}

pub(super) async fn discover_papers_stream_api(
    Query(q): Query<PaperDiscoverQ>,
) -> std::result::Result<Sse<impl Stream<Item = std::result::Result<Event, Infallible>>>, ApiError>
{
    let (query, source, scope, limit, nocache) = validate_discover_params(&q)?;
    let query_owned = query.to_string();
    let source_owned = source.to_string();
    let scope_owned = scope.to_string();
    let disabled = crate::config::disabled_lit_sources();
    let enabled = |name: &str| !disabled.iter().any(|item| item == name);

    let mut active_primary: Vec<&'static str> = Vec::new();
    let mut disabled_sources: Vec<&'static str> = Vec::new();
    let mut run_unpaywall_enrichment = false;

    for name in ALL_LIT_SOURCES {
        let selected = source_owned == "all" || source_owned == name;
        if !selected {
            continue;
        }
        if source_owned == "all" && !source_matches_scope(name, &scope_owned) {
            continue;
        }
        if !enabled(name)
            || (source_owned == "all"
                && name == "dblp"
                && crate::config::dblp_api_url_override().is_none())
        {
            disabled_sources.push(name);
            continue;
        }
        if source_owned == "all" && name == "unpaywall" {
            run_unpaywall_enrichment = true;
            continue;
        }
        active_primary.push(name);
    }

    let (tx, rx) = mpsc::channel::<Event>(32);
    tokio::spawn(async move {
        let mut all_sources: Vec<&str> = active_primary.clone();
        if run_unpaywall_enrichment {
            all_sources.push("unpaywall");
        }
        if tx
            .send(
                Event::default().event("init").data(
                    json!({
                        "query": query_owned,
                        "source": source_owned,
                        "scope": scope_owned,
                        "sources": all_sources,
                        "disabledSources": disabled_sources,
                    })
                    .to_string(),
                ),
            )
            .await
            .is_err()
        {
            return;
        }

        let mut set = tokio::task::JoinSet::new();
        for name in active_primary {
            let q_item = query_owned.clone();
            set.spawn(async move {
                let (res, cached) = fetch_source_with_cache(name, &q_item, limit, nocache).await;
                (name, res, cached)
            });
        }

        let mut raw_hits: Vec<crate::client::LitHit> = Vec::new();
        while let Some(joined) = set.join_next().await {
            let Ok((name, result, cached)) = joined else {
                continue;
            };
            let payload = match result {
                Ok(hits) => {
                    let count = hits.len();
                    raw_hits.extend(hits);
                    let merged = dedupe_and_merge_hits(raw_hits.clone());
                    let snapshot = sorted_snapshot(&merged);
                    json!({
                        "source": name,
                        "status": "ok",
                        "count": count,
                        "cached": cached,
                        "papers": snapshot,
                    })
                }
                Err(error) => json!({
                    "source": name,
                    "status": "error",
                    "count": 0,
                    "cached": false,
                    "error": error.to_string(),
                }),
            };
            if tx
                .send(Event::default().event("source").data(payload.to_string()))
                .await
                .is_err()
            {
                return;
            }
        }

        let mut merged = dedupe_and_merge_hits(raw_hits);
        if run_unpaywall_enrichment {
            let enriched_count = enrich_missing_oa_with_unpaywall(&mut merged).await;
            let snapshot = sorted_snapshot(&merged);
            let payload = json!({
                "source": "unpaywall",
                "status": "ok",
                "count": enriched_count,
                "papers": snapshot,
            });
            if tx
                .send(
                    Event::default()
                        .event("enrichment")
                        .data(payload.to_string()),
                )
                .await
                .is_err()
            {
                return;
            }
        }

        let _ = tx
            .send(
                Event::default()
                    .event("done")
                    .data(json!({ "total": merged.len() }).to_string()),
            )
            .await;
    });

    let stream = futures::stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|ev| (Ok(ev), rx))
    });
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

fn normalized_doi(hit: &crate::client::LitHit) -> Option<String> {
    let raw = hit.doi.as_deref().or_else(|| {
        let id = hit.id.trim();
        (id.starts_with("10.") && id.contains('/')).then_some(id)
    })?;
    let trimmed = raw.trim();
    let bare = trimmed
        .strip_prefix("https://doi.org/")
        .or_else(|| trimmed.strip_prefix("http://doi.org/"))
        .or_else(|| trimmed.strip_prefix("doi:"))
        .or_else(|| trimmed.strip_prefix("DOI:"))
        .unwrap_or(trimmed)
        .trim();
    (!bare.is_empty()).then(|| bare.to_lowercase())
}

fn normalized_arxiv_id(hit: &crate::client::LitHit) -> Option<String> {
    let raw = hit.arxiv_id.as_deref().or_else(|| {
        matches!(hit.source.as_str(), "alphaxiv" | "huggingface").then_some(hit.id.as_str())
    })?;
    let base = crate::client::versionless_id(raw.trim());
    (!base.is_empty()).then(|| base.to_lowercase())
}

fn strip_version_suffixes(title: &str) -> (String, bool) {
    let mut stripped = false;
    let tokens: Vec<&str> = title.split_whitespace().collect();
    let mut kept: Vec<&str> = Vec::with_capacity(tokens.len());
    let mut i = 0;
    while i < tokens.len() {
        let raw = tokens[i];
        let trimmed = raw
            .trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | ',' | ';' | ':'))
            .trim_end_matches('.');
        let lower = trimmed.to_ascii_lowercase();
        let is_dotted_version = lower.starts_with('v')
            && lower[1..].starts_with(|c: char| c.is_ascii_digit())
            && lower.contains('.');
        if is_dotted_version {
            stripped = true;
            i += 1;
            continue;
        }
        if lower == "version" {
            if let Some(next) = tokens.get(i + 1) {
                let next_trimmed = next
                    .trim_matches(|c: char| matches!(c, '(' | ')' | '[' | ']' | ',' | ';' | ':'));
                if next_trimmed.starts_with(|c: char| c.is_ascii_digit())
                    && next_trimmed.contains('.')
                {
                    stripped = true;
                    i += 2;
                    continue;
                }
            }
        }
        kept.push(raw);
        i += 1;
    }
    (kept.join(" "), stripped)
}

fn normalized_title(title: &str) -> Option<String> {
    let (cleaned, had_version) = strip_version_suffixes(title);
    let norm: String = cleaned
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect();
    let min_len = if had_version { 14 } else { 16 };
    (norm.chars().count() >= min_len).then_some(norm)
}

fn merge_lit_hit(primary: &mut crate::client::LitHit, incoming: crate::client::LitHit) {
    if incoming.source != primary.source && !primary.also_in.contains(&incoming.source) {
        primary.also_in.push(incoming.source);
    }
    for extra in incoming.also_in {
        if extra != primary.source && !primary.also_in.contains(&extra) {
            primary.also_in.push(extra);
        }
    }
    if incoming.abstract_.trim().len() > primary.abstract_.trim().len() {
        primary.abstract_ = incoming.abstract_;
    }
    if primary.tldr.is_none() {
        primary.tldr = incoming.tldr;
    }
    primary.citations = match (primary.citations, incoming.citations) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };
    primary.votes = match (primary.votes, incoming.votes) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };
    primary.publication_date = match (&primary.publication_date, incoming.publication_date) {
        (Some(a), Some(b))
            if b.trim().len() > a.trim().len()
                || (b.trim().len() == a.trim().len() && b.trim() > a.trim()) =>
        {
            Some(b)
        }
        (None, Some(b)) if !b.trim().is_empty() => Some(b),
        (Some(a), _) => Some(a.clone()),
        _ => None,
    };
    if primary.doi.is_none() {
        primary.doi = incoming.doi;
    }
    if primary.arxiv_id.is_none() {
        primary.arxiv_id = incoming.arxiv_id;
    }
    if primary.github_repo.is_none() {
        primary.github_repo = incoming.github_repo;
    }
    if primary.oa_url.is_none() {
        primary.oa_url = incoming.oa_url;
    }
    if primary.authors.is_empty() && !incoming.authors.is_empty() {
        primary.authors = incoming.authors;
    }
    if primary.venue.is_none() {
        primary.venue = incoming.venue;
    }
    for topic in incoming.topics {
        if !primary
            .topics
            .iter()
            .any(|t| t.eq_ignore_ascii_case(&topic))
        {
            primary.topics.push(topic);
            if primary.topics.len() >= 5 {
                break;
            }
        }
    }
    if primary.openalex_id.is_none() {
        primary.openalex_id = incoming.openalex_id;
    }
    if incoming.references.len() > primary.references.len() {
        primary.references = incoming.references;
    }
    if primary.snippets.is_empty() {
        primary.snippets = incoming.snippets;
    }
}

pub(crate) fn dedupe_and_merge_hits(
    hits: Vec<crate::client::LitHit>,
) -> Vec<crate::client::LitHit> {
    use std::collections::HashMap;

    let mut merged: Vec<crate::client::LitHit> = Vec::with_capacity(hits.len());
    let mut doi_index: HashMap<String, usize> = HashMap::new();
    let mut arxiv_index: HashMap<String, usize> = HashMap::new();
    let mut title_index: HashMap<String, usize> = HashMap::new();

    for hit in hits {
        let doi = normalized_doi(&hit);
        let arxiv = normalized_arxiv_id(&hit);
        let title = normalized_title(&hit.title);

        let existing = doi
            .as_ref()
            .and_then(|k| doi_index.get(k).copied())
            .or_else(|| arxiv.as_ref().and_then(|k| arxiv_index.get(k).copied()))
            .or_else(|| title.as_ref().and_then(|k| title_index.get(k).copied()));

        if let Some(idx) = existing {
            merge_lit_hit(&mut merged[idx], hit);
            if let Some(k) = normalized_doi(&merged[idx]) {
                doi_index.entry(k).or_insert(idx);
            }
            if let Some(k) = normalized_arxiv_id(&merged[idx]) {
                arxiv_index.entry(k).or_insert(idx);
            }
            if let Some(k) = normalized_title(&merged[idx].title) {
                title_index.entry(k).or_insert(idx);
            }
        } else {
            let idx = merged.len();
            if let Some(k) = doi {
                doi_index.insert(k, idx);
            }
            if let Some(k) = arxiv {
                arxiv_index.insert(k, idx);
            }
            if let Some(k) = title {
                title_index.insert(k, idx);
            }
            merged.push(hit);
        }
    }

    merged
}

// --- Deep Literature (public reading and knowledge layer) -----------------

#[derive(Deserialize)]
pub(super) struct DeepLiteratureQ {
    q: Option<String>,
    tab: Option<String>,
    limit: Option<u32>,
    offset: Option<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeepLiteratureAuthor {
    pub(super) name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeepLiteraturePaper {
    id: String,
    title: String,
    #[serde(default, rename = "abstract")]
    pub(super) abstract_text: String,
    #[serde(default)]
    pub(super) authors: Vec<DeepLiteratureAuthor>,
    #[serde(default)]
    date: String,
    #[serde(default)]
    categories: Vec<String>,
    #[serde(default)]
    views: u64,
    #[serde(default)]
    likes: u64,
    #[serde(default)]
    comment_count: u64,
    institution: Option<String>,
    github_url: Option<String>,
    github_stars: Option<u64>,
    blog: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DeepLiteraturePage {
    pub(super) papers: Vec<DeepLiteraturePaper>,
    pub(super) total: u64,
    pub(super) has_more: bool,
}

pub(super) fn validate_literature_query(
    query: &str,
    offset: u32,
) -> std::result::Result<(), ApiError> {
    if query.chars().count() > 500 || offset > 10_000 {
        return Err(bad_request(
            "query is limited to 500 characters and offset to 10000",
        ));
    }
    Ok(())
}

pub(super) fn deep_literature_origin(
    value: &str,
    label: &str,
) -> std::result::Result<reqwest::Url, ApiError> {
    let url = reqwest::Url::parse(value).map_err(|error| {
        ApiError(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("invalid {label}: {error}"),
        )
    })?;
    if !matches!(url.scheme(), "http" | "https")
        || url.cannot_be_a_base()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(ApiError(
            StatusCode::INTERNAL_SERVER_ERROR,
            format!(
                "{label} must be an HTTP(S) origin without credentials, path, query, or fragment"
            ),
        ));
    }
    Ok(url)
}

fn deep_literature_client(base: &reqwest::Url) -> std::result::Result<reqwest::Client, ApiError> {
    let builder = if matches!(base.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
        crate::net::loopback_client()
    } else {
        crate::net::remote_client()
    };
    builder
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(2))
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|error| ApiError(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))
}

async fn fetch_deep_literature_papers(
    query: &str,
    tab: &str,
    limit: u32,
    offset: u32,
) -> std::result::Result<(DeepLiteraturePage, String), String> {
    // Bound concurrent public reads without an unbounded waiting queue.
    static REQUESTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
    let _permit = REQUESTS
        .try_acquire()
        .map_err(|_| "文献服务繁忙，请稍后重试".to_string())?;
    let base = deep_literature_origin(
        &crate::config::deep_literature_url(),
        "Deep Literature API URL",
    )
    .map_err(|error| error.1)?;
    let web_url = deep_literature_origin(
        &crate::config::deep_literature_web_url(),
        "Deep Literature web URL",
    )
    .map_err(|error| error.1)?
    .as_str()
    .trim_end_matches('/')
    .to_string();
    let mut url = base.join("api/papers").map_err(|error| error.to_string())?;
    url.query_pairs_mut()
        .append_pair("q", query)
        .append_pair("tab", tab)
        .append_pair("limit", &limit.to_string())
        .append_pair("offset", &offset.to_string())
        .append_pair("paginated", "1");
    let mut response = deep_literature_client(&base)
        .map_err(|error| error.1)?
        .get(url)
        .send()
        .await
        .map_err(|_| "无法连接文献服务，请稍后重试".to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "Deep Literature returned HTTP {}",
            response.status()
        ));
    }
    const MAX_BYTES: usize = 4 * 1024 * 1024;
    let mut body = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "文献响应读取失败".to_string())?
    {
        if body.len().saturating_add(chunk.len()) > MAX_BYTES {
            return Err("文献响应超过大小限制".to_string());
        }
        body.extend_from_slice(&chunk);
    }
    let page = serde_json::from_slice::<DeepLiteraturePage>(&body)
        .map_err(|_| "文献服务响应格式不兼容".to_string())?;
    if page.papers.len() > limit as usize {
        return Err("文献服务返回数量超过请求限制".to_string());
    }
    Ok((page, web_url))
}

pub(super) async fn deep_literature_status() -> ApiResult {
    match fetch_deep_literature_papers("", "hot", 1, 0).await {
        Ok((_, web_url)) => Ok(Json(json!({
            "connected": true,
            "webUrl": web_url,
            "message": "Deep Literature 已连接",
        }))),
        Err(_) => Ok(Json(json!({
            "connected": false,
            "webUrl": null,
            "message": "文献服务暂不可用，请检查服务配置或稍后重试",
        }))),
    }
}

pub(super) async fn deep_literature_papers(Query(q): Query<DeepLiteratureQ>) -> ApiResult {
    let query = q.q.unwrap_or_default();
    let query = query.trim();
    validate_literature_query(query, q.offset.unwrap_or(0))?;
    let tab = q.tab.as_deref().unwrap_or("hot");
    if !matches!(tab, "hot" | "new") {
        return Err(bad_request("tab must be hot or new"));
    }
    let limit = q.limit.unwrap_or(18).clamp(1, 50);
    let offset = q.offset.unwrap_or(0);
    let (page, web_url) = fetch_deep_literature_papers(query, tab, limit, offset)
        .await
        .map_err(|_| {
            ApiError(
                StatusCode::BAD_GATEWAY,
                "文献服务暂不可用，请稍后重试".to_string(),
            )
        })?;
    let papers = page
        .papers
        .into_iter()
        .map(|paper| {
            json!({
                "id": paper.id,
                "title": paper.title,
                "abstract": paper.abstract_text,
                "authors": paper.authors.into_iter().map(|author| author.name).collect::<Vec<_>>(),
                "date": paper.date,
                "categories": paper.categories,
                "views": paper.views,
                "likes": paper.likes,
                "commentCount": paper.comment_count,
                "institution": paper.institution,
                "githubUrl": paper.github_url,
                "githubStars": paper.github_stars,
                "hasBlog": paper.blog.is_some(),
            })
        })
        .collect::<Vec<_>>();
    Ok(Json(
        json!({ "papers": papers, "webUrl": web_url, "total": page.total,
        "hasMore": page.has_more && offset + limit <= 10_000, "offset": offset }),
    ))
}

#[derive(Deserialize)]
pub(super) struct PaperResolveQ {
    id: String,
}

pub(super) async fn resolve_paper_api(Query(q): Query<PaperResolveQ>) -> ApiResult {
    let id = crate::commands::paper::parse_paper_id(&q.id);
    if id.is_empty() {
        return Err(bad_request("paper id is required"));
    }
    let paper = crate::client::resolve_paper(&id)
        .await
        .map_err(bad_request)?;
    Ok(Json(json!({ "paper": paper })))
}

#[cfg(test)]
mod tests {
    use super::dedupe_and_merge_hits;
    use crate::client::{LitHit, PaperSnippet};

    fn hit(source: &str, id: &str, title: &str) -> LitHit {
        LitHit {
            source: source.to_string(),
            id: id.to_string(),
            title: title.to_string(),
            abstract_: String::new(),
            publication_date: None,
            votes: None,
            citations: None,
            snippets: Vec::new(),
            doi: None,
            arxiv_id: None,
            tldr: None,
            github_repo: None,
            oa_url: None,
            authors: Vec::new(),
            venue: None,
            topics: Vec::new(),
            openalex_id: None,
            references: Vec::new(),
            also_in: Vec::new(),
        }
    }

    #[test]
    fn dedupes_by_arxiv_doi_and_transitive_title_with_metadata_merge() {
        let mut alpha = hit(
            "alphaxiv",
            "2401.12345v2",
            "Attention Is All You Need Revisited",
        );
        alpha.arxiv_id = Some("2401.12345".into());
        alpha.abstract_ = "Short abstract.".into();
        alpha.votes = Some(12);
        alpha.publication_date = Some("2024".into());
        alpha.snippets = vec![PaperSnippet {
            page_number: 1,
            snippet: "matched snippet".into(),
        }];

        let mut s2 = hit(
            "semanticscholar",
            "2401.12345",
            "Different Subtitle Variant",
        );
        s2.arxiv_id = Some("2401.12345".into());
        s2.doi = Some("10.48550/arXiv.2401.12345".into());
        s2.abstract_ = "Much longer and more detailed abstract from Semantic Scholar.".into();
        s2.citations = Some(88);
        s2.tldr = Some("TLDR summary".into());
        s2.publication_date = Some("2024-01-22".into());

        let mut openalex = hit(
            "openalex",
            "10.48550/arXiv.2401.12345",
            "Attention Is All You Need Revisited",
        );
        openalex.doi = Some("https://doi.org/10.48550/ARXIV.2401.12345".into());
        openalex.citations = Some(105);

        let mut hf = hit(
            "huggingface",
            "2401.12345",
            "Attention Is All You Need Revisited!",
        );
        hf.arxiv_id = Some("2401.12345".into());
        hf.votes = Some(40);
        hf.github_repo = Some("https://github.com/org/repo".into());

        let merged = dedupe_and_merge_hits(vec![alpha, s2, openalex, hf]);
        assert_eq!(merged.len(), 1);
        let p = &merged[0];
        assert_eq!(p.source, "alphaxiv");
        assert_eq!(
            p.also_in,
            vec!["semanticscholar", "openalex", "huggingface"]
        );
        assert_eq!(
            p.abstract_,
            "Much longer and more detailed abstract from Semantic Scholar."
        );
        assert_eq!(p.citations, Some(105));
        assert_eq!(p.votes, Some(40));
        assert_eq!(p.tldr.as_deref(), Some("TLDR summary"));
        assert_eq!(
            p.github_repo.as_deref(),
            Some("https://github.com/org/repo")
        );
        assert_eq!(p.publication_date.as_deref(), Some("2024-01-22"));
        assert_eq!(p.snippets.len(), 1);
    }

    #[test]
    fn dedupes_by_normalized_title_and_avoids_short_title_collisions() {
        let a = hit("openalex", "W1", "Protein Folding via Diffusion Models");
        let b = hit(
            "pubmed",
            "38308006",
            "protein folding via diffusion models!",
        );
        let short_a = hit("openalex", "W2", "Overview");
        let short_b = hit("pubmed", "999", "Overview");

        let merged = dedupe_and_merge_hits(vec![a, b, short_a, short_b]);
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[0].also_in, vec!["pubmed"]);
    }

    #[test]
    fn merges_oa_url_from_unpaywall_and_core_on_doi_match() {
        let mut cr = hit("crossref", "10.1038/nature12373", "Nature OA Paper");
        cr.doi = Some("10.1038/nature12373".into());
        cr.citations = Some(50);

        let mut upw = hit("unpaywall", "10.1038/nature12373", "Nature OA Paper");
        upw.doi = Some("10.1038/nature12373".into());
        upw.oa_url = Some("https://pmc.ncbi.nlm.nih.gov/articles/PMC4221854/pdf".into());

        let merged = dedupe_and_merge_hits(vec![cr, upw]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].also_in, vec!["unpaywall"]);
        assert_eq!(merged[0].citations, Some(50));
        assert_eq!(
            merged[0].oa_url.as_deref(),
            Some("https://pmc.ncbi.nlm.nih.gov/articles/PMC4221854/pdf")
        );
    }

    #[test]
    fn dedupes_version_suffixed_titles_and_keeps_newer_date() {
        let mut v1 = hit("core", "100", "lm-evaluation-harness v0.4.1");
        v1.publication_date = Some("2024-02-01".into());
        v1.abstract_ = "Older release.".into();

        let mut v2 = hit("core", "101", "lm-evaluation-harness v0.4.2");
        v2.publication_date = Some("2024-05-10".into());
        v2.abstract_ = "Newer release with expanded benchmark support.".into();

        let merged = dedupe_and_merge_hits(vec![v1, v2]);
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].publication_date.as_deref(), Some("2024-05-10"));
        assert_eq!(
            merged[0].abstract_,
            "Newer release with expanded benchmark support."
        );
    }

    #[test]
    fn scope_filters_irrelevant_disciplines_and_cache_roundtrips() {
        assert!(super::source_matches_scope("alphaxiv", "ai"));
        assert!(super::source_matches_scope("huggingface", "ai"));
        assert!(super::source_matches_scope("dblp", "ai"));
        assert!(!super::source_matches_scope("pubmed", "ai"));
        assert!(!super::source_matches_scope("biorxiv", "ai"));
        assert!(!super::source_matches_scope("europepmc", "ai"));

        assert!(super::source_matches_scope("pubmed", "biomed"));
        assert!(super::source_matches_scope("europepmc", "biomed"));
        assert!(!super::source_matches_scope("dblp", "biomed"));

        let sample = vec![hit("alphaxiv", "2401.00001", "Sample Cached Paper")];
        super::cache_put("alphaxiv", "Scope Cache Test", 8, &sample);
        let got = super::cache_get("alphaxiv", "scope cache test", 8).unwrap();
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].id, "2401.00001");
    }
}
