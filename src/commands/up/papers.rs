use super::*;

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
}

pub(super) async fn discover_papers_api(Query(q): Query<PaperDiscoverQ>) -> ApiResult {
    use crate::client::{
        discover_openalex, discover_papers_by_keyword, discover_pubmed, LitHit,
        OpenAlexDiscoveryOptions, PaperDiscoveryOptions, PubmedDiscoveryOptions, BIORXIV_SOURCE_ID,
    };

    let query = q.q.trim();
    if !(2..=500).contains(&query.chars().count()) {
        return Err(bad_request("query must contain 2 to 500 characters"));
    }
    let source = q.source.as_deref().unwrap_or("all");
    if !matches!(
        source,
        "all" | "alphaxiv" | "openalex" | "biorxiv" | "pubmed"
    ) {
        return Err(bad_request("unknown literature source"));
    }
    let limit = q.limit.unwrap_or(8).clamp(1, 25);
    let disabled = crate::config::disabled_lit_sources();
    let enabled = |name: &str| !disabled.iter().any(|item| item == name);
    let use_alpha = (source == "all" || source == "alphaxiv") && enabled("alphaxiv");
    let use_openalex = (source == "all" || source == "openalex") && enabled("openalex");
    let use_biorxiv = (source == "all" || source == "biorxiv") && enabled("biorxiv");
    let use_pubmed = (source == "all" || source == "pubmed") && enabled("pubmed");

    let alpha = async {
        if !use_alpha {
            return Ok(Vec::new());
        }
        discover_papers_by_keyword(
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
                .collect::<Vec<_>>()
        })
    };
    let openalex = async {
        if !use_openalex {
            return Ok(Vec::new());
        }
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
    };
    let biorxiv = async {
        if !use_biorxiv {
            return Ok(Vec::new());
        }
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
    };

    let pubmed = async {
        if !use_pubmed {
            return Ok(Vec::new());
        }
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
    };
    let (alpha_result, openalex_result, biorxiv_result, pubmed_result) =
        tokio::join!(alpha, openalex, biorxiv, pubmed);
    let mut papers = Vec::new();
    let mut source_errors = Vec::new();
    for (name, selected, is_enabled, result) in [
        (
            "alphaxiv",
            source == "all" || source == "alphaxiv",
            enabled("alphaxiv"),
            alpha_result,
        ),
        (
            "openalex",
            source == "all" || source == "openalex",
            enabled("openalex"),
            openalex_result,
        ),
        (
            "biorxiv",
            source == "all" || source == "biorxiv",
            enabled("biorxiv"),
            biorxiv_result,
        ),
        (
            "pubmed",
            source == "all" || source == "pubmed",
            enabled("pubmed"),
            pubmed_result,
        ),
    ] {
        if !selected {
            continue;
        }
        if !is_enabled {
            source_errors
                .push(json!({ "source": name, "error": "source is disabled in settings" }));
            continue;
        }
        match result {
            Ok(mut hits) => papers.append(&mut hits),
            Err(error) => source_errors.push(json!({ "source": name, "error": error.to_string() })),
        }
    }
    if source != "all" && papers.is_empty() && !source_errors.is_empty() {
        return Err(bad_request(
            source_errors[0]["error"]
                .as_str()
                .unwrap_or("paper discovery failed"),
        ));
    }
    papers.sort_by(|a, b| b.publication_date.cmp(&a.publication_date));
    Ok(Json(
        json!({ "papers": papers, "sourceErrors": source_errors }),
    ))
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
