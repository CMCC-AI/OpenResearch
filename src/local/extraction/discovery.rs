//! Discover public full text. Metadata and landing pages are leads, never evidence.
use super::{
    lookup_openalex_locations, lookup_unpaywall_pdf_url, paper_cache, resolve_pdf_url,
    short_download_error, LitHit, PageLines, Text,
};
use crate::{
    client::{capped_body, MAX_PAPER_PDF_BYTES},
    error::{anyhow, bail, Result},
    store::Store,
};
use dom_query::Document;
use futures::{stream, StreamExt};
use reqwest::{header, Url};
use std::{collections::HashSet, net::IpAddr, time::Duration};
use tokio::time::timeout;

pub(super) fn failure_key(key: &str, hit: &LitHit) -> String {
    format!(
        "miss:v2:{key}:{}",
        paper_cache::hash(resolve_pdf_url(hit).unwrap_or_default().as_bytes())
    )
}

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            !v.is_private()
                && !v.is_loopback()
                && !v.is_link_local()
                && !v.is_documentation()
                && !matches!(
                    v.octets(),
                    [0 | 224..=255, ..]
                        | [100, 64..=127, ..]
                        | [192, 0, 0, ..]
                        | [198, 18 | 19, ..]
                )
        }
        IpAddr::V6(v) => {
            matches!(v.segments(), [0x2000..=0x3fff, ..])
                && !matches!(v.segments(), [0x2001, 0..=0x1ff | 0xdb8, ..] | [0x2002, ..])
        }
    }
}

fn domain(url: &Url) -> Result<&str> {
    let host = url.domain().unwrap_or_default().trim_end_matches('.');
    if !matches!(url.scheme(), "https" | "http")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || !host.contains('.')
        || host.ends_with(".local")
        || host.ends_with(".localhost")
        || host == "content.openalex.org"
        || host.ends_with(".content.openalex.org")
    {
        bail!("仅接受公开论文地址")
    }
    Ok(host)
}

// Resolve and pin each hop, including PDF links extracted from untrusted HTML.
async fn download(mut url: Url, limit: u64) -> Result<(Url, Vec<u8>)> {
    for _ in 0..5 {
        let host = domain(&url)?;
        let addresses: Vec<_> =
            tokio::net::lookup_host((host, url.port_or_known_default().unwrap_or(443)))
                .await?
                .collect();
        if addresses.is_empty() || addresses.iter().any(|a| !public_ip(a.ip())) {
            bail!("仅接受公网地址")
        }
        let client = crate::net::remote_client()
            .no_proxy()
            .connect_timeout(Duration::from_secs(12))
            .redirect(reqwest::redirect::Policy::none())
            .resolve_to_addrs(url.domain().unwrap_or(host), &addresses)
            .user_agent("OpenResearch/0.2 (open access paper retrieval)")
            .build()?;
        let res = client.get(url.clone()).send().await?;
        if res.status().is_redirection() {
            let next = url.join(
                res.headers()
                    .get(header::LOCATION)
                    .ok_or_else(|| anyhow!("缺少跳转地址"))?
                    .to_str()?,
            )?;
            if url.scheme() == "https" && next.scheme() != "https" {
                bail!("不安全的跳转")
            }
            url = next;
            continue;
        }
        if !res.status().is_success() {
            res.error_for_status_ref()?;
            bail!("HTTP {}", res.status())
        }
        let html = res
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.contains("html"));
        let cap = if html {
            limit.min(5 * 1024 * 1024)
        } else {
            limit
        };
        if res.content_length().is_some_and(|n| n > cap) {
            bail!("响应过大")
        }
        let bytes = capped_body(res, cap, host).await?;
        return Ok((url, bytes));
    }
    bail!("重定向过多")
}

fn compact(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}
fn matches_title(hit: &LitHit, text: &str) -> bool {
    let expected = compact(&hit.title);
    expected.chars().count() >= 12 && compact(text).contains(&expected)
}

fn matches_pdf(hit: &LitHit, text: &Text) -> bool {
    let first = text
        .pages
        .iter()
        .take(2)
        .flat_map(|p| p.lines.iter())
        .take(180)
        .cloned()
        .collect::<Vec<_>>()
        .join(" ");
    let title = matches_title(hit, &first);
    let Some(doi) = hit.doi.as_deref().filter(|s| !s.is_empty()) else {
        return title;
    };
    let flat = first.split_whitespace().collect::<String>().to_lowercase();
    let doi = doi.to_lowercase();
    if flat.contains(&doi) {
        return title || hit.title.trim().is_empty();
    }
    title && !flat.contains("doi.org/10.") && !flat.contains("doi:10.")
}

fn parse_html(hit: &LitHit, url: &Url, bytes: &[u8]) -> (Option<Text>, Vec<Url>) {
    let Ok(raw) = std::str::from_utf8(bytes) else {
        return (None, vec![]);
    };
    let doc = Document::from(raw);
    let meta = |name: &str| {
        doc.select_single(&format!("meta[name='{name}']"))
            .attr("content")
            .map(|s| s.to_string())
            .unwrap_or_default()
    };
    let doi = meta("citation_doi");
    if !doi.is_empty()
        && hit.doi.as_deref().is_some_and(|d| {
            !doi.trim()
                .trim_start_matches("https://doi.org/")
                .eq_ignore_ascii_case(d)
        })
    {
        return (None, vec![]);
    }
    let mut links = vec![];
    for el in doc
        .select("meta[name='citation_pdf_url'],link[type='application/pdf'],a[href]")
        .iter()
    {
        if let Some(raw) = el.attr("content").or_else(|| el.attr("href")) {
            if el.is("a")
                && !raw.to_ascii_lowercase().contains(".pdf")
                && !el.text().to_ascii_lowercase().contains("pdf")
            {
                continue;
            }
            if let Ok(link) = url.join(&raw) {
                if domain(&link).is_ok() && !links.contains(&link) {
                    links.push(link)
                }
            }
        }
        if links.len() == 3 {
            break;
        }
    }
    if !matches_title(hit, &meta("citation_title"))
        && !matches_title(hit, &doc.select("title,h1").text())
    {
        return (None, links);
    }
    doc.select("script,style,aside,nav,footer,form,figure:not(.ltx_table),.ltx_abstract,.ltx_bibliography,.abstract,#abstract,.references,#references,[role='doc-bibliography'],[hidden]").remove();
    let mut body = doc.select_single(
        "[itemprop='articleBody'],.article-body,.article__body,.c-article-body,#body",
    );
    if body.is_empty() {
        body = doc.select_single("article,main")
    }
    let mut pages = Vec::new();
    let mut section = String::new();
    let mut sections = HashSet::new();
    let mut chars = 0;
    for node in body.select("h2,h3,h4,p,tr").iter() {
        let content = if node.is("tr") {
            node.select("td,th")
                .iter()
                .map(|c| c.text().to_string())
                .collect::<Vec<_>>()
                .join(" | ")
        } else {
            node.text().to_string()
        };
        let line = content.split_whitespace().collect::<Vec<_>>().join(" ");
        if line.is_empty() {
            continue;
        }
        if node.is("h2,h3,h4") {
            section = line;
            let name = section
                .trim_start_matches(|c: char| !c.is_alphabetic())
                .to_lowercase();
            if matches!(
                name.as_str(),
                "references" | "bibliography" | "literature cited" | "参考文献"
            ) {
                break;
            }
            continue;
        }
        if section.is_empty()
            || section.to_lowercase().contains("abstract")
            || section.contains("摘要")
            || node.is("td p,th p")
        {
            continue;
        }
        sections.insert(section.clone());
        chars += line.chars().count();
        pages.push(PageLines {
            page: pages.len() as i64 + 1,
            lines: vec![section.clone(), line],
        });
    }
    if pages.len() < 5
        || chars < 1500
        || sections.len() < 2
        || !sections.iter().any(|s| {
            let name = s.to_lowercase();
            [
                "method",
                "result",
                "discussion",
                "finding",
                "experiment",
                "方法",
                "结果",
                "讨论",
            ]
            .iter()
            .any(|k| name.contains(k))
        })
    {
        return (None, links);
    }
    (
        Some(Text {
            pages,
            basis: "html".into(),
            source_id: format!("html:sha256:{}", paper_cache::hash(bytes)),
            package_id: String::new(),
        }),
        links,
    )
}

fn repository_links(value: &serde_json::Value, out: &mut Vec<String>) {
    match value {
        serde_json::Value::Object(map) => {
            for v in map.values() {
                repository_links(v, out)
            }
        }
        serde_json::Value::Array(arr) => {
            for v in arr {
                repository_links(v, out)
            }
        }
        serde_json::Value::String(s) if s.starts_with("https://") && s.len() < 2048 => {
            if let Ok(u) = Url::parse(s) {
                if domain(&u).is_ok()
                    && !out.contains(s)
                    && !matches!(
                        u.host_str(),
                        Some("doi.org" | "dx.doi.org" | "pubmed.ncbi.nlm.nih.gov")
                    )
                {
                    out.push(s.clone())
                }
            }
        }
        _ => {}
    }
}

async fn metadata(url: String) -> serde_json::Value {
    let Ok(url) = Url::parse(&url) else {
        return serde_json::Value::Null;
    };
    if let Ok(Ok((_, b))) = timeout(Duration::from_secs(9), download(url, 1024 * 1024)).await {
        return serde_json::from_slice(&b).unwrap_or_default();
    }
    serde_json::Value::Null
}

async fn alternatives(hit: &LitHit) -> Vec<String> {
    let Some(doi) = hit
        .doi
        .as_deref()
        .filter(|s| s.starts_with("10.") && s.contains('/'))
    else {
        return lookup_openalex_locations(hit).await;
    };
    let id = urlencoding::encode(doi);
    let (mut urls, oa, ss, upw) = tokio::join!(
        lookup_openalex_locations(hit),
        metadata(format!(
            "https://api.openaire.eu/search/publications?format=json&doi={id}"
        )),
        metadata(format!(
            "https://api.semanticscholar.org/graph/v1/paper/DOI:{id}?fields=openAccessPdf"
        )),
        timeout(Duration::from_secs(9), lookup_unpaywall_pdf_url(doi))
    );
    if let Ok(Some(u)) = upw {
        urls.push(u)
    }
    if let Some(u) = ss.pointer("/openAccessPdf/url").and_then(|v| v.as_str()) {
        urls.push(u.to_owned())
    }
    for result in oa
        .pointer("/response/results/result")
        .and_then(|v| v.as_array())
        .into_iter()
        .flatten()
        .take(2)
    {
        if let Some(work) = result.pointer("/metadata/oaf:entity/oaf:result") {
            for field in ["/fulltext", "/children/instance"] {
                if let Some(value) = work.pointer(field) {
                    repository_links(value, &mut urls);
                }
            }
        }
    }
    urls.push(format!("https://doi.org/{doi}"));
    urls.sort_by_key(|s| !s.to_lowercase().contains(".pdf"));
    urls
}

enum Outcome {
    Full(Text),
    Links(Vec<Url>),
}
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(90);

fn transient(error: &crate::error::Error) -> bool {
    if let Some(e) = error.downcast_ref::<reqwest::Error>() {
        return e.is_timeout()
            || e.is_connect()
            || e.is_body()
            || e.is_decode()
            || e.status()
                .is_some_and(|s| s.is_server_error() || s.as_u16() == 408);
    }
    error.is::<tokio::time::error::Elapsed>() || error.is::<std::io::Error>()
}

async fn download_paper(url: Url) -> Result<(Url, Vec<u8>)> {
    retry_download(Duration::from_secs(3), || async {
        timeout(DOWNLOAD_TIMEOUT, download(url.clone(), MAX_PAPER_PDF_BYTES)).await?
    })
    .await
}

async fn retry_download<T, F: std::future::Future<Output = Result<T>>>(
    delay: Duration,
    mut fetch: impl FnMut() -> F,
) -> Result<T> {
    match fetch().await {
        Err(e) if transient(&e) => {
            tokio::time::sleep(delay).await;
            fetch().await
        }
        result => result,
    }
}

fn arxiv_urls(hit: &LitHit) -> Option<[String; 3]> {
    let id = hit
        .arxiv_id
        .as_deref()
        .or_else(|| {
            matches!(hit.source.as_str(), "arxiv" | "alphaxiv" | "huggingface")
                .then_some(hit.id.as_str())
        })?
        .trim();
    if !crate::client::is_standard_arxiv_id(id) {
        return None;
    }
    let id = crate::client::versionless_id(id);
    Some([
        format!("https://arxiv.org/pdf/{id}"),
        format!("https://arxiv.org/html/{id}"),
        crate::client::paper_pdf_url(id),
    ])
}

async fn attempt(hit: &LitHit, url: Url) -> Result<Outcome, String> {
    let (mut actual, bytes) = download_paper(url).await.map_err(|e| {
        let reason = if e.is::<tokio::time::error::Elapsed>() {
            "下载超时".to_string()
        } else if let Some(status) = e.downcast_ref::<reqwest::Error>().and_then(|e| e.status()) {
            format!("HTTP {status}")
        } else {
            short_download_error(&e.to_string())
        };
        if reason.starts_with("下载失败") {
            reason
        } else {
            format!("下载失败：{reason}")
        }
    })?;
    let mut text = if bytes.starts_with(b"%PDF-") {
        let text = paper_cache::pdf(bytes)
            .await
            .map_err(|e| format!("PDF 解析失败：{e}"))?;
        let official =
            arxiv_urls(hit).is_some_and(|urls| urls.iter().any(|u| u == actual.as_str()));
        if !official && !matches_pdf(hit, &text) {
            return Err("PDF 核验失败：论文题名或 DOI 不符".into());
        }
        text
    } else {
        let (text, links) = parse_html(hit, &actual, &bytes);
        let Some(text) = text else {
            return Ok(Outcome::Links(links));
        };
        text
    };
    actual.set_query(None);
    actual.set_fragment(None);
    text.source_id.push_str(&format!(":{actual}"));
    Ok(Outcome::Full(text))
}

pub(super) async fn retrieve(
    store: &Store,
    hit: &LitHit,
    key: &str,
    refresh: bool,
) -> Result<Text, String> {
    let mut urls = Vec::new();
    let mut tried = HashSet::new();
    let mut errors = Vec::new();
    // Try the canonical PDF first. Never race a valid PDF against an HTML copy.
    if let Some(sources) = arxiv_urls(hit) {
        for source in sources {
            let Ok(url) = Url::parse(&source) else {
                continue;
            };
            tried.insert(url.clone());
            match attempt(hit, url).await {
                Ok(Outcome::Full(text)) => return Ok(text),
                Ok(Outcome::Links(_)) => errors.push("网页解析失败：未识别到可核对的正文".into()),
                Err(e) => errors.push(e),
            }
        }
        urls.extend(hit.oa_url.clone());
    }
    if !refresh {
        if let Ok(Some(u)) = store.get_paper_pdf_url_cache(key) {
            urls.push(u)
        }
    }
    urls.extend(resolve_pdf_url(hit));
    // One primary round, one discovery round, then links found in the landing pages.
    for phase in 0..3 {
        if phase == 1 {
            urls.extend(alternatives(hit).await)
        }
        let batch: Vec<_> = std::mem::take(&mut urls)
            .into_iter()
            .filter_map(|u| Url::parse(&u).ok())
            .filter(|u| domain(u).is_ok() && tried.insert(u.clone()))
            .take(6)
            .collect();
        let mut tasks = stream::iter(batch)
            .map(|u| attempt(hit, u))
            .buffer_unordered(2);
        while let Some(result) = tasks.next().await {
            match result {
                Ok(Outcome::Full(text)) => return Ok(text),
                Ok(Outcome::Links(links)) => urls.extend(links.into_iter().map(String::from)),
                Err(e) => errors.push(e),
            }
        }
    }
    if let Some(reason) = errors.iter().find(|e| e.starts_with("PDF ")) {
        return Err(reason.clone());
    }
    Err(errors
        .into_iter()
        .next()
        .unwrap_or_else(|| "未找到可核对的公开全文".into()))
}

// User-provided HTML is parsed as inert text and never inserted into the shared OA cache.
pub(crate) fn import_html(hit: &LitHit, raw: &str) -> Result<Text, String> {
    let base = Url::parse("https://local.invalid/").expect("static URL");
    parse_html(hit, &base, raw.as_bytes())
        .0
        .ok_or_else(|| "导入的网页不含可核对的论文正文".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hit() -> LitHit {
        serde_json::from_value(serde_json::json!({"source":"openalex","id":"W1","title":"River sediments and particle concentrations","doi":"10.1234/abc"})).unwrap()
    }

    #[tokio::test]
    async fn retries_transient_download_once_only() {
        let mut calls = 0;
        let result = retry_download(Duration::ZERO, || {
            calls += 1;
            std::future::ready(if calls == 1 {
                Err(std::io::Error::from(std::io::ErrorKind::TimedOut).into())
            } else {
                Ok(42)
            })
        })
        .await;
        assert_eq!(result.unwrap(), 42);
        assert_eq!(calls, 2);
        for (transient, expected) in [(false, 1), (true, 2)] {
            let mut calls = 0;
            let result = retry_download::<(), _>(Duration::ZERO, || {
                calls += 1;
                std::future::ready(Err(if transient {
                    std::io::Error::from(std::io::ErrorKind::ConnectionReset).into()
                } else {
                    anyhow!("响应过大")
                }))
            })
            .await;
            assert!(result.is_err());
            assert_eq!(calls, expected);
        }
    }

    #[test]
    fn arxiv_candidates_and_html_body() {
        let mut h = hit();
        assert!(arxiv_urls(&h).is_none());
        h.arxiv_id = Some("2609.01481v2".into());
        assert_eq!(
            arxiv_urls(&h).unwrap(),
            [
                "https://arxiv.org/pdf/2609.01481",
                "https://arxiv.org/html/2609.01481",
                "https://export.arxiv.org/pdf/2609.01481"
            ]
        );
        h.arxiv_id = Some("hep-th/9901001".into());
        assert_eq!(
            arxiv_urls(&h).unwrap()[1],
            "https://arxiv.org/html/hep-th/9901001"
        );
        let para = format!("<p class='ltx_p'>{}</p>", "science ".repeat(60));
        let raw = format!("<article class='ltx_document'><h1>{}</h1><h2>1 Introduction</h2>{}<h2>2 Experiments</h2>{}<figure class='ltx_table'><table><tr><td>42</td></tr></table></figure><div class='ltx_bibliography'><p>excluded</p></div></article>", h.title, para.repeat(3), para.repeat(2));
        let text = import_html(&h, &raw).unwrap();
        assert_eq!(text.pages.len(), 6);
        assert_eq!(text.pages[5].lines[1], "42");
    }

    #[test]
    fn public_addresses_only() {
        for s in [
            "https://localhost/x",
            "http://127.0.0.1",
            "https://content.openalex.org./works/x",
            "file:///etc",
            "https://user@a.org",
            "http://a.org:1234/",
        ] {
            assert!(domain(&Url::parse(s).unwrap()).is_err());
        }
        for s in [
            "0.0.0.0",
            "::1",
            "::ffff:127.0.0.1",
            "10.0.0.2",
            "169.254.169.254",
            "100.64.0.1",
            "fc00::42",
        ] {
            assert!(!public_ip(s.parse().unwrap()));
        }
        assert!(public_ip("8.8.8.8".parse().unwrap()));
    }

    #[test]
    fn landing_page_proposes_pdf_but_never_abstract() {
        let url = Url::parse("https://journal.example/article/123").unwrap();
        let html=format!("<title>{}</title><meta name='citation_pdf_url' content='../a.pdf'><article><h2>Abstract</h2><p>{}</p></article>",hit().title,"A".repeat(3000));
        let (text, links) = parse_html(&hit(), &url, html.as_bytes());
        assert!(text.is_none());
        assert_eq!(links[0].as_str(), "https://journal.example/a.pdf");
        assert!(import_html(&hit(), "<title>Please wait</title>").is_err());
    }

    #[test]
    fn html_keeps_paragraph_ordinals_sections_and_table_rows() {
        let para = format!("<p>{}</p>", "Field observations. ".repeat(22));
        let html=format!("<meta name='citation_doi' content='10.1234/abc'><h1>{}</h1><article><h2>Methods</h2>{}<h2>Results</h2>{}<table><tr><td>12</td><td>items/L</td></tr></table><h2>References</h2>{}</article>",hit().title,para.repeat(2),para.repeat(3),para);
        let text = import_html(&hit(), &html).unwrap();
        assert_eq!(text.basis, "html");
        assert_eq!(text.pages.len(), 6);
        assert_eq!(text.pages[5].page, 6);
        assert_eq!(text.pages[5].lines, ["Results", "12 | items/L"]);
        assert!(import_html(&hit(), &html.replace("/abc", "/wrong")).is_err());
    }

    #[test]
    fn changing_link_skips_miss_and_other_papers_are_rejected() {
        let mut h = hit();
        let key = failure_key("doi:x", &h);
        h.oa_url = Some("https://university.example/full.pdf".into());
        assert_ne!(key, failure_key("doi:x", &h));
        let mut t = Text {
            pages: vec![PageLines {
                page: 1,
                lines: vec![h.title.clone(), "doi:10.1234/".into(), "abc".into()],
            }],
            basis: "fulltext".into(),
            source_id: String::new(),
            package_id: String::new(),
        };
        assert!(matches_pdf(&h, &t));
        t.pages[0].lines[2] = "other".into();
        assert!(!matches_pdf(&h, &t));
        t.pages[0].lines[0] = "Unrelated study".into();
        assert!(!matches_pdf(&h, &t));
    }

    #[test]
    fn repository_urls_ignore_identifiers_and_duplicates() {
        let mut links = vec![];
        repository_links(
            &serde_json::json!([{"$":"https://archive.example/paper.pdf"},{"$":"https://archive.example/paper.pdf"},{"$":"https://doi.org/10.123/abc"}]),
            &mut links,
        );
        assert_eq!(links, ["https://archive.example/paper.pdf"]);
    }
}
