//! HTTP client for the OpenResearch API.
//!
//! JSON field names use `serde(rename_all = "camelCase")` so the wire
//! format matches the API exactly. The `request` helper surfaces errors as:
//!   - network failure  -> `Could not reach the API at {url}: ...`
//!   - HTTP 401         -> `Unauthorized — your token is invalid or revoked. Run `orx login` again.`
//!   - other non-2xx    -> `Request to {path} failed ({status} {reason}): {body}`
//!
//! All endpoint fns are `async` and take `&Credentials` as the first argument,
//! matching how commands call them.

use std::collections::HashMap;
use std::sync::OnceLock;

use reqwest::{Client, Method};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::Credentials;
use crate::error::{anyhow, Result};

pub use msci_literature::*;

fn s2_retry_backoff(attempt: u64) -> std::time::Duration {
    let base_ms = match attempt {
        1 => 1500,
        2 => 2500,
        _ => 4000,
    };
    let jitter_ms = u64::try_from(uuid::Uuid::new_v4().as_u128() % 500).unwrap_or(0);
    std::time::Duration::from_millis(base_ms + jitter_ms)
}

fn s2_gate() -> &'static tokio::sync::Mutex<Option<tokio::time::Instant>> {
    static S2_GATE: OnceLock<tokio::sync::Mutex<Option<tokio::time::Instant>>> = OnceLock::new();
    S2_GATE.get_or_init(|| tokio::sync::Mutex::new(None))
}

// ---------------------------------------------------------------------------
// Response DTOs
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Org {
    pub id: String,
    pub name: String,
    pub created_by: String,
}

/// Disk pricing for an offer. Mirrors the backend `zDisk` discriminated union,
/// keyed on the `sizable` bool: when `true`, `per_gb_hour` is set and the disk
/// bills per GB/hour; when `false`, `included_gb` is set and the offer bundles a
/// fixed capacity. Modeled as a flat struct with optional payloads rather than an
/// enum because serde's tagged enums can't key on a bool discriminator, and an
/// untagged enum would not apply the container's `camelCase` rename to variant
/// fields. The unused payload is simply `None`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Disk {
    pub sizable: bool,
    pub per_gb_hour: Option<f64>,
    pub included_gb: Option<f64>,
}

/// A single GPU offer from the compute catalog (`GET /compute/catalog`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuOffer {
    pub provider: String,
    pub offer_id: String,
    pub gpu: String,
    pub gpu_count: i64,
    /// Effective vCPUs allocated to the instance.
    pub vcpus: f64,
    /// System RAM in GB.
    pub ram_gb: f64,
    pub price_per_hour: f64,
    pub disk: Disk,
    pub region: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ListCatalog {
    pub offers: Vec<GpuOffer>,
}

/// A single CPU-only offer from the CPU catalog (`GET /compute/catalog/cpu`).
/// Sibling to [`GpuOffer`]; CPU instances live in their own RunPod-only catalog.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CpuOffer {
    pub provider: String,
    pub offer_id: String,
    /// Flavor id: cpu5c (compute), cpu5g (general), or cpu5m (memory-optimized).
    pub cpu_flavor: String,
    /// Virtual CPUs allocated to the instance.
    pub vcpus: f64,
    /// System RAM in GB.
    pub ram_gb: f64,
    pub price_per_hour: f64,
    pub disk: Disk,
    pub region: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ListCpuCatalog {
    pub offers: Vec<CpuOffer>,
}

// Thin envelope DTOs for the list endpoints.

#[derive(Debug, Clone, Deserialize)]
pub struct ListOrgs {
    pub orgs: Vec<Org>,
}

// ---------------------------------------------------------------------------
// Request bodies (mirroring the inline TS body shapes)
// ---------------------------------------------------------------------------

/// The `target` of a standalone instance (`POST /sandboxes`). Mirrors
/// the provider catalog's GPU and CPU variants.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SandboxTarget {
    /// Provision a fresh GPU instance.
    New {
        gpu: String,
        #[serde(rename = "gpuCount")]
        gpu_count: i64,
        #[serde(rename = "diskGb")]
        disk_gb: i64,
        /// Single lowercase word — same under camelCase, so no rename needed.
        /// Omitted from the payload when `None`.
        #[serde(skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
    },
    /// Provision a fresh CPU-only instance.
    #[serde(rename = "new-cpu")]
    NewCpu {
        #[serde(rename = "cpuFlavor")]
        cpu_flavor: String,
        #[serde(rename = "vcpuCount")]
        vcpu_count: i64,
    },
}

/// Body of `POST /sandboxes`. `projectId` is intentionally omitted — the server
/// rejects it for `new`/`new-cpu` (those are org-level standalone only).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSandboxBody {
    pub organization_id: String,
    pub target: SandboxTarget,
}

/// A sandbox as returned by `POST /sandboxes`. Mirrors the API's `zSandbox`;
/// fields are nullable while a box is still provisioning.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Sandbox {
    pub id: String,
    pub organization_id: String,
    pub project_id: Option<String>,
    pub ssh_hostname: Option<String>,
    pub ssh_port: Option<i64>,
    pub ssh_username: Option<String>,
    pub status: String,
    pub machine_type: String,
    pub created_by: Option<String>,
    pub updated_at: String,
    pub provision_warnings: Option<String>,
    #[serde(default)]
    pub failure_code: Option<String>,
    #[serde(default)]
    pub failure_message: Option<String>,
    #[serde(default)]
    pub failed_at: Option<String>,
    pub provider_name: Option<String>,
    pub provider_instance_id: Option<String>,
    pub price_per_hour: Option<f64>,
    pub gpu: Option<String>,
    pub gpu_count: Option<i64>,
    pub vcpu_count: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SandboxEnvelope {
    pub sandbox: Sandbox,
}

/// `GET /sandboxes` — each row is a `Sandbox` (the extra `connections` the
/// dashboard renders is ignored on deserialize).
#[derive(Debug, Clone, Deserialize)]
pub struct ListSandboxes {
    pub sandboxes: Vec<Sandbox>,
}

/// A registered SSH public key (`zSshKey`, secrets-free). `public_key` is the
/// raw OpenSSH line, so the CLI can tell whether this machine holds the
/// matching private half.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshKey {
    pub id: String,
    pub name: String,
    pub public_key: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListSshKeys {
    pub ssh_keys: Vec<SshKey>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshKeyEnvelope {
    pub ssh_key: SshKey,
}

// ---------------------------------------------------------------------------
// Core request helper — preserves TS error semantics exactly.
// ---------------------------------------------------------------------------

/// Render a transport failure with its full `source()` chain.
///
/// `main` prints an error's `Display`, not its `{:#}` alternate form, so an
/// `anyhow` context layer alone would hide the cause. `reqwest`'s own
/// `Display` is just `error sending request for url (...)`; the actionable
/// part — `invalid peer certificate: UnknownIssuer`, a DNS failure, a refused
/// connection — only appears in the chain. Flatten it into the message so the
/// user sees it without a debug build.
fn service_transport_error(service: &str, base: &str, err: reqwest::Error) -> crate::error::Error {
    let detail = transport_error_detail(&err);
    anyhow!("Could not reach {service} at {}: {}", base, detail)
}

fn transport_error_detail(err: &reqwest::Error) -> String {
    let mut detail = err.to_string();
    let mut source: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(err);
    while let Some(cause) = source {
        let text = cause.to_string();
        if !detail.contains(&text) {
            detail.push_str(": ");
            detail.push_str(&text);
        }
        source = std::error::Error::source(cause);
    }
    detail
}

fn transport_error(base: &str, err: reqwest::Error) -> crate::error::Error {
    service_transport_error("alphaXiv", base, err)
}

pub(crate) fn http() -> &'static Client {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    CLIENT.get_or_init(|| crate::net::remote_client().build().expect("http client"))
}

/// Sends a request and returns the response after applying the shared error
/// semantics (network failure, 401, other non-2xx). Body decoding is left to
/// the caller so both JSON-decoding and no-content endpoints can share this.
///
/// `body` is `None` for GET requests (no `content-type` header sent), or
/// `Some(json)` for a JSON request body, matching the TS `init` shape.
async fn send_request(
    creds: &Credentials,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> Result<reqwest::Response> {
    let url = format!("{}{}", creds.api_url, path);
    let mut req = http().request(method, &url).bearer_auth(&creds.token);
    if let Some(ref b) = body {
        req = req.header("content-type", "application/json").json(b);
    }

    let res = match req.send().await {
        Ok(res) => res,
        Err(err) => {
            return Err(anyhow!(
                "Could not reach the API at {}: {}",
                creds.api_url,
                err
            ));
        }
    };

    let status = res.status();
    if status.as_u16() == 401 {
        return Err(anyhow!(
            "Unauthorized — your token is invalid or revoked. Run `orx login` again."
        ));
    }
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        let detail = res.text().await.unwrap_or_default();
        let suffix = if detail.is_empty() {
            String::new()
        } else {
            format!(": {}", detail)
        };
        return Err(anyhow!(
            "Request to {} failed ({} {}){}",
            path,
            status.as_u16(),
            reason,
            suffix
        ));
    }

    Ok(res)
}

/// Issues a request and decodes the JSON body into `T`.
async fn request<T: DeserializeOwned>(
    creds: &Credentials,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> Result<T> {
    let res = send_request(creds, method, path, body).await?;
    let parsed = res.json::<T>().await?;
    Ok(parsed)
}

/// Issues a request that returns no body (e.g. `204 No Content`).
async fn request_no_content(
    creds: &Credentials,
    method: Method,
    path: &str,
    body: Option<Value>,
) -> Result<()> {
    send_request(creds, method, path, body).await?;
    Ok(())
}

/// `POST /feedback`. Accepted without a login; a token only attributes it.
pub async fn submit_feedback(creds: Option<&Credentials>, body: &impl Serialize) -> Result<()> {
    let base = creds.map_or_else(crate::config::default_api_url, |c| c.api_url.clone());
    if base.is_empty() {
        return Err(anyhow!(
            "MobileSci API URL is not configured. Set MOBILESCI_API_URL to enable feedback submission."
        ));
    }
    let mut req = http()
        .post(format!("{base}/feedback"))
        .timeout(std::time::Duration::from_secs(10))
        .json(body);
    if let Some(creds) = creds {
        req = req.bearer_auth(&creds.token);
    }
    let res = req.send().await?;
    let status = res.status();
    if !status.is_success() {
        // The body names the rejected field so the agent can fix it and retry.
        let detail: String = res
            .text()
            .await
            .unwrap_or_default()
            .chars()
            .take(1000)
            .collect();
        return Err(anyhow!("Feedback rejected ({status}): {detail}"));
    }
    Ok(())
}

async fn api_get<T: DeserializeOwned>(creds: &Credentials, path: &str) -> Result<T> {
    request(creds, Method::GET, path, None).await
}

async fn api_post<T: DeserializeOwned>(creds: &Credentials, path: &str, body: Value) -> Result<T> {
    request(creds, Method::POST, path, Some(body)).await
}

// ---------------------------------------------------------------------------
// Endpoint fns (one per TS export, same path/method/shape)
// ---------------------------------------------------------------------------

pub async fn list_orgs(creds: &Credentials) -> Result<ListOrgs> {
    api_get(creds, "/orgs").await
}

pub async fn list_catalog(creds: &Credentials) -> Result<ListCatalog> {
    api_get(creds, "/compute/catalog").await
}

pub async fn list_cpu_catalog(creds: &Credentials) -> Result<ListCpuCatalog> {
    api_get(creds, "/compute/catalog/cpu").await
}

/// Spin up a standalone instance in an org (no experiment) — `POST /sandboxes`.
pub async fn create_sandbox(
    creds: &Credentials,
    body: &CreateSandboxBody,
) -> Result<SandboxEnvelope> {
    let body = serde_json::to_value(body)?;
    api_post(creds, "/sandboxes", body).await
}

/// One box's provisioning state / SSH target — `GET /sandboxes/{id}`. The
/// openresearch backend polls this while its box goes provisioning → online.
pub async fn get_sandbox(creds: &Credentials, sandbox_id: &str) -> Result<SandboxEnvelope> {
    api_get(creds, &format!("/sandboxes/{}", sandbox_id)).await
}

/// Tear a box down (destroys the provider instance) — `DELETE /sandboxes/{id}`.
pub async fn delete_sandbox(creds: &Credentials, sandbox_id: &str) -> Result<()> {
    request_no_content(
        creds,
        Method::DELETE,
        &format!("/sandboxes/{}", sandbox_id),
        None,
    )
    .await
}

/// Every sandbox in an org (project-scoped + standalone) — `GET /sandboxes`.
pub async fn list_sandboxes(creds: &Credentials, org_id: &str) -> Result<ListSandboxes> {
    api_get(creds, &format!("/sandboxes?organizationId={}", org_id)).await
}

/// The user's registered SSH public keys — `GET /ssh-keys`. Boxes authorize
/// org members' registered keys, so an empty list means an unreachable box.
pub async fn list_ssh_keys(creds: &Credentials) -> Result<ListSshKeys> {
    api_get(creds, "/ssh-keys").await
}

/// Register a public key on the account — `POST /ssh-keys`. The api pushes it to
/// every live box in the user's orgs, so an already-running box becomes
/// reachable without a restart.
pub async fn create_ssh_key(
    creds: &Credentials,
    name: &str,
    public_key: &str,
) -> Result<SshKeyEnvelope> {
    api_post(
        creds,
        "/ssh-keys",
        serde_json::json!({ "name": name, "publicKey": public_key }),
    )
    .await
}

// ---------------------------------------------------------------------------
// alphaXiv literature endpoints (public — no auth, different hosts).
//
// These do NOT go through `send_request`/`Credentials`: they hit alphaXiv's
// public API/web hosts and require no token, so discovery and paper reading work
// even without `orx login`. They keep their own (simpler) error semantics and
// translate a 404 into `Ok(None)` where "not generated yet" is a normal answer.
// ---------------------------------------------------------------------------

/// Sent on external requests — some CDNs reject the default (empty) UA.
const ALPHAXIV_UA: &str = concat!("openresearch-cli/", env!("CARGO_PKG_VERSION"));

/// Longest `Retry-After` worth waiting out in-process; a longer one fails fast with the wait.
const MAX_RETRY_WAIT_SECS: u64 = 5;

/// How long to wait before retrying a throttled request: the host's `Retry-After`,
/// else a growing backoff, plus jitter so concurrent `orx` processes don't retry in lockstep.
fn retry_delay(retry_after: Option<u64>, attempt: u64) -> std::time::Duration {
    let secs = retry_after.unwrap_or(attempt);
    let jitter_ms = u64::try_from(uuid::Uuid::new_v4().as_u128() % 500).unwrap_or(0);
    std::time::Duration::from_millis(secs * 1000 + jitter_ms)
}

/// `Retry-After` as seconds from now: delta-seconds, HTTP-date (RFC 9110), or ISO-8601.
fn retry_after_secs(value: &str) -> Option<u64> {
    let value = value.trim();
    if let Ok(secs) = value.parse::<u64>() {
        return Some(secs);
    }
    if let Ok(at) = httpdate::parse_http_date(value) {
        return Some(
            at.duration_since(std::time::SystemTime::now())
                .map_or(0, |d| d.as_secs()),
        );
    }
    let unix_secs = parse_iso8601_unix_secs(value)?;
    let now_secs = i64::try_from(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()?
            .as_secs(),
    )
    .ok()?;
    Some(u64::try_from(unix_secs.saturating_sub(now_secs).max(0)).unwrap_or(0))
}

fn parse_iso8601_unix_secs(value: &str) -> Option<i64> {
    let s = value.trim();
    let t_pos = s.find(['T', 't'])?;
    let date = &s[..t_pos];
    let rest = &s[t_pos + 1..];

    let mut dp = date.split('-');
    let year: i64 = dp.next()?.parse().ok()?;
    let month: i64 = dp.next()?.parse().ok()?;
    let day: i64 = dp.next()?.parse().ok()?;
    if dp.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    let (time_part, offset_secs) =
        if let Some(stripped) = rest.strip_suffix('Z').or_else(|| rest.strip_suffix('z')) {
            (stripped, 0i64)
        } else {
            let tz_pos = rest.rfind(['+', '-'])?;
            let tz = &rest[tz_pos..];
            let sign = if tz.starts_with('-') { -1i64 } else { 1i64 };
            let tz_digits = tz[1..].trim();
            let (tz_h, tz_m) = if let Some((h, m)) = tz_digits.split_once(':') {
                (h.parse::<i64>().ok()?, m.parse::<i64>().ok()?)
            } else if tz_digits.len() == 4 {
                (
                    tz_digits[..2].parse::<i64>().ok()?,
                    tz_digits[2..].parse::<i64>().ok()?,
                )
            } else if tz_digits.len() == 2 {
                (tz_digits.parse::<i64>().ok()?, 0)
            } else {
                return None;
            };
            if !(0..=23).contains(&tz_h) || !(0..=59).contains(&tz_m) {
                return None;
            }
            (&rest[..tz_pos], sign * (tz_h * 3600 + tz_m * 60))
        };

    let hms = time_part.split('.').next()?;
    let mut tp = hms.split(':');
    let hour: i64 = tp.next()?.parse().ok()?;
    let minute: i64 = tp.next()?.parse().ok()?;
    let second: i64 = tp.next()?.parse().ok()?;
    if tp.next().is_some()
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return None;
    }

    let y = year - if month <= 2 { 1 } else { 0 };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;

    Some(days * 86_400 + hour * 3600 + minute * 60 + second - offset_secs)
}

fn parse_retry_after_header(headers: &reqwest::header::HeaderMap) -> Option<u64> {
    headers
        .get(reqwest::header::RETRY_AFTER)
        .or_else(|| headers.get("x-ratelimit-retry-after"))
        .and_then(|v| v.to_str().ok())
        .and_then(retry_after_secs)
}

fn is_retryable_transport_error(err: &reqwest::Error) -> bool {
    if !(err.is_timeout() || err.is_connect() || err.is_request()) {
        return false;
    }
    let detail = transport_error_detail(err).to_ascii_lowercase();
    !detail.contains("unknownissuer")
        && !detail.contains("invalidcertificate")
        && !detail.contains("certificate")
}

fn transient_retry_delay() -> std::time::Duration {
    let jitter_ms = u64::try_from(uuid::Uuid::new_v4().as_u128() % 300).unwrap_or(0);
    std::time::Duration::from_millis(400 + jitter_ms)
}

async fn public_get_with_policy(
    request: impl Fn() -> reqwest::RequestBuilder,
    service: &str,
    unreachable: impl Fn(reqwest::Error) -> crate::error::Error,
    rate_limit_attempts: u64,
    transport_retries: u64,
    transport_retry_window: std::time::Duration,
) -> Result<reqwest::Response> {
    let mut rate_attempt = 1;
    let mut transport_retries_used = 0;
    loop {
        let started = tokio::time::Instant::now();
        let res = match request().header("user-agent", ALPHAXIV_UA).send().await {
            Ok(res) => res,
            Err(err) => {
                if transport_retries_used < transport_retries
                    && started.elapsed() < transport_retry_window
                    && is_retryable_transport_error(&err)
                {
                    transport_retries_used += 1;
                    tokio::time::sleep(transient_retry_delay()).await;
                    continue;
                }
                return Err(unreachable(err));
            }
        };
        if res.status() != reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Ok(res);
        }
        let retry_after = parse_retry_after_header(res.headers());
        drop(res);
        if rate_attempt >= rate_limit_attempts
            || retry_after.is_some_and(|secs| secs > MAX_RETRY_WAIT_SECS)
        {
            let wait = match retry_after {
                Some(secs) if secs > 0 => format!("retry in {secs}s"),
                _ => "wait a minute before retrying".to_string(),
            };
            return Err(anyhow!(
                "{service} is rate-limiting requests (429 Too Many Requests); {wait}"
            ));
        }
        tokio::time::sleep(retry_delay(retry_after, rate_attempt)).await;
        rate_attempt += 1;
    }
}

/// Send a keyless literature GET, retrying 429s and fast transient network errors:
/// parallel agent calls routinely burst past these hosts' per-IP limits, and cross-border
/// TLS/TCP handshakes occasionally drop mid-connect.
async fn public_get(
    request: impl Fn() -> reqwest::RequestBuilder,
    service: &str,
    unreachable: impl Fn(reqwest::Error) -> crate::error::Error,
) -> Result<reqwest::Response> {
    public_get_with_policy(
        request,
        service,
        unreachable,
        3,
        1,
        std::time::Duration::from_secs(8),
    )
    .await
}

/// Fast-fail keyless literature GET for background/radar refreshes:
/// fails immediately on HTTP 429 (no multi-second sleep) and only retries fast (<2s) drops once.
async fn public_get_fast(
    request: impl Fn() -> reqwest::RequestBuilder,
    service: &str,
    unreachable: impl Fn(reqwest::Error) -> crate::error::Error,
) -> Result<reqwest::Response> {
    public_get_with_policy(
        request,
        service,
        unreachable,
        1,
        1,
        std::time::Duration::from_secs(2),
    )
    .await
}

const RADAR_HTTP_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(7);

async fn discover_papers(
    strategy: &str,
    query: &str,
    options: PaperDiscoveryOptions<'_>,
) -> Result<Vec<PaperHit>> {
    let base = crate::config::alphaxiv_api_url();
    let url = paper_discovery_url(&base, strategy, query, options)?;
    let res = public_get(
        || {
            http()
                .get(url.clone())
                .timeout(std::time::Duration::from_secs(20))
        },
        "alphaXiv",
        |e| transport_error(&base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "alphaXiv {} retrieval failed ({} {})",
            strategy,
            status.as_u16(),
            reason
        ));
    }
    Ok(res.json::<Vec<PaperHit>>().await?)
}

pub async fn discover_papers_by_keyword(
    query: &str,
    options: PaperDiscoveryOptions<'_>,
) -> Result<Vec<PaperHit>> {
    discover_papers("keyword", query, options).await
}

pub async fn discover_papers_by_embedding(
    query: &str,
    options: PaperDiscoveryOptions<'_>,
) -> Result<Vec<PaperHit>> {
    discover_papers("embedding", query, options).await
}

/// Lean radar alphaXiv keyword search: 7s timeout, fail-fast on 429, no author backfill.
pub async fn discover_alphaxiv_radar(
    query: &str,
    limit: u32,
    published_after: Option<&str>,
) -> Result<Vec<LitHit>> {
    discover_alphaxiv_radar_page(query, limit, published_after, None).await
}

/// Paginated / date-windowed alphaXiv keyword search for radar infinite scroll.
pub async fn discover_alphaxiv_radar_page(
    query: &str,
    limit: u32,
    published_after: Option<&str>,
    published_before: Option<&str>,
) -> Result<Vec<LitHit>> {
    let base = crate::config::alphaxiv_api_url();
    let url = paper_discovery_url(
        &base,
        "keyword",
        query,
        PaperDiscoveryOptions {
            published_after,
            published_before,
            prioritize: "recency",
        },
    )?;
    let res = public_get_fast(
        || http().get(url.clone()).timeout(RADAR_HTTP_TIMEOUT),
        "alphaXiv",
        |e| transport_error(&base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "alphaXiv keyword retrieval failed ({} {})",
            status.as_u16(),
            reason
        ));
    }
    Ok(res
        .json::<Vec<PaperHit>>()
        .await?
        .into_iter()
        .filter(|h| !is_alphaxiv_exclusive_slug(&h.paper_id))
        .take(limit as usize)
        .map(LitHit::from)
        .collect())
}

/// Title/keyword paper search (`GET /search/v2/paper/fast`).
pub async fn search_papers_fast(query: &str) -> Result<Vec<FastPaperHit>> {
    let base = crate::config::alphaxiv_api_url();
    let url = format!(
        "{}/search/v2/paper/fast?q={}&includePrivate=false",
        base,
        urlencoding::encode(query)
    );
    let res = public_get(
        || http().get(&url),
        "alphaXiv",
        |e| transport_error(&base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "alphaXiv search failed ({} {})",
            status.as_u16(),
            reason
        ));
    }
    Ok(res.json::<Vec<FastPaperHit>>().await?)
}

/// Resolve an arXiv id to title + linked GitHub repo. `/papers/v3/{id}` scrapes
/// arXiv on a miss, so brand-new papers resolve too (their repo links may lag).
/// A missing or unparseable implementations answer just means no repo; a rate limit or
/// unreachable host fails the resolve rather than silently starting a blank project.
pub async fn resolve_paper(paper_id: &str) -> Result<ResolvedPaper> {
    let id = versionless_id(paper_id);
    let base = crate::config::alphaxiv_api_url();
    let url = format!("{}/papers/v3/{}", base, urlencoding::encode(id));
    let res = public_get(
        || http().get(&url),
        "alphaXiv",
        |e| transport_error(&base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        return Err(anyhow!(
            "Paper {} not found on alphaXiv/arXiv ({})",
            id,
            status.as_u16()
        ));
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Paper {
        group_id: Option<String>,
        universal_id: Option<String>,
        title: Option<String>,
    }
    let paper = res.json::<Paper>().await?;
    let mut resolved = ResolvedPaper {
        paper_id: paper.universal_id.unwrap_or_else(|| id.to_string()),
        title: paper.title,
        repo_url: None,
        repo_stars: None,
    };
    let Some(group_id) = paper.group_id.filter(|g| !g.is_empty()) else {
        return Ok(resolved);
    };

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Implementations {
        #[serde(default)]
        paper_resources: Vec<Resource>,
        #[serde(default)]
        alpha_xiv_implementations: Vec<Resource>,
    }
    #[derive(Deserialize)]
    struct Resource {
        #[serde(rename = "type")]
        kind: Option<String>,
        url: Option<String>,
        #[serde(default)]
        stars: Option<i64>,
        #[serde(default)]
        source: Option<String>,
    }
    let url = format!(
        "{}/papers/v3/{}/implementations",
        base,
        urlencoding::encode(&group_id)
    );
    let res = public_get(
        || http().get(&url),
        "alphaXiv",
        |e| transport_error(&base, e),
    )
    .await?;
    if !res.status().is_success() {
        return Ok(resolved);
    }
    let Ok(impls) = res.json::<Implementations>().await else {
        return Ok(resolved);
    };

    let is_github = |r: &&Resource| {
        r.kind.as_deref() == Some("github") && r.url.as_deref().is_some_and(|u| !u.is_empty())
    };
    let best = impls
        .paper_resources
        .iter()
        .filter(is_github)
        // Author repos beat community ones; stars break ties.
        .max_by_key(|r| (r.source.as_deref() == Some("author"), r.stars.unwrap_or(0)))
        .or_else(|| impls.alpha_xiv_implementations.iter().find(is_github));
    if let Some(repo) = best {
        resolved.repo_url = repo.url.clone();
        resolved.repo_stars = repo.stars;
    }
    Ok(resolved)
}

/// PDFs run to tens of MB, so the deadline is per read, not for the whole
/// download: a slow link must still finish the paper (OR-468).
fn paper_pdf_http() -> &'static Client {
    static CLIENT: OnceLock<Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::net::remote_client()
            .connect_timeout(std::time::Duration::from_secs(20))
            .read_timeout(std::time::Duration::from_secs(30))
            .build()
            .expect("http client")
    })
}

/// Download a paper's PDF, for paper projects that start blank because the
/// paper has no linked public code repository.
pub async fn fetch_paper_pdf(paper_id: &str) -> Result<Vec<u8>> {
    // The id reaches here straight from the request body; `..` would walk to
    // another paper's PDF on the same host.
    if paper_id
        .split('/')
        .any(|segment| segment == "." || segment == "..")
    {
        return Err(anyhow!("{} is not an arXiv id", paper_id));
    }
    let url = paper_pdf_url(paper_id);
    let res = public_get(
        || paper_pdf_http().get(&url),
        "arXiv",
        |e| service_transport_error("arXiv", &url, e),
    )
    .await?;
    pdf_body(res, &url).await
}

async fn pdf_body(res: reqwest::Response, url: &str) -> Result<Vec<u8>> {
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "PDF download from {} failed ({} {})",
            url,
            status.as_u16(),
            reason
        ));
    }
    let is_pdf = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/pdf"));
    if !is_pdf {
        return Err(anyhow!("{} did not return a PDF", url));
    }
    if res
        .content_length()
        .is_some_and(|len| len > MAX_PAPER_PDF_BYTES)
    {
        return Err(anyhow!("{} is too large to download", url));
    }
    capped_body(res, MAX_PAPER_PDF_BYTES, url).await
}

/// Reads the body while enforcing `max` live: a response that never declares
/// its length can't grow past the cap unchecked. A bare "error decoding
/// response body" says nothing about which download died; the error names the
/// URL so the failure is actionable.
pub(crate) async fn capped_body(res: reqwest::Response, max: u64, url: &str) -> Result<Vec<u8>> {
    use futures::StreamExt;
    let mut body = Vec::new();
    let mut stream = res.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| {
            let message = format!("arXiv PDF download from {url} was interrupted: {e}");
            crate::error::Error::new(e).context(message)
        })?;
        body.extend_from_slice(&chunk);
        if body.len() as u64 > max {
            return Err(anyhow!("{} is too large to download", url));
        }
    }
    Ok(body)
}

/// Look up a paper's linked GitHub repository (the most-starred repo associated
/// with it on alphaXiv). Returns `Ok(None)` when the paper has no linked repo or
/// isn't known to alphaXiv. Best-effort metadata — callers shouldn't fail on it.
pub async fn fetch_paper_github(paper_id: &str) -> Result<Option<String>> {
    // The feed lookup wants a versionless universal id (`2401.12345`, not `2401.12345v2`).
    let versionless = versionless_id(paper_id);
    let base = crate::config::alphaxiv_api_url();
    let url = format!(
        "{}/papers/v3/feed?universalId={}&pageNum=0&pageSize=1&sort=Hot&interval=All%20time",
        base,
        urlencoding::encode(versionless)
    );
    let res = public_get(
        || http().get(&url),
        "alphaXiv",
        |e| transport_error(&base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "alphaXiv paper lookup failed ({} {})",
            status.as_u16(),
            reason
        ));
    }

    #[derive(Deserialize)]
    struct FeedResponse {
        papers: Vec<FeedPaper>,
    }
    #[derive(Deserialize)]
    struct FeedPaper {
        github_url: Option<String>,
    }

    let body = res.json::<FeedResponse>().await?;
    Ok(body.papers.into_iter().next().and_then(|p| p.github_url))
}

/// Fetch one of a paper's markdown documents from the alphaXiv web app.
/// `kind` is `"overview"` (the machine-readable report) or `"abs"` (full text).
/// Returns `Ok(None)` on 404 — i.e. that document hasn't been generated yet.
pub async fn fetch_paper_markdown(kind: &str, paper_id: &str) -> Result<Option<String>> {
    let base = crate::config::alphaxiv_web_url();
    let url = format!("{}/{}/{}.md", base, kind, paper_id);
    let res = public_get(
        || http().get(&url),
        "alphaXiv",
        |e| transport_error(&base, e),
    )
    .await?;
    let status = res.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "alphaXiv request for {} failed ({} {})",
            url,
            status.as_u16(),
            reason
        ));
    }
    Ok(Some(res.text().await?))
}

/// Batch-fetch lead authors for arXiv papers that lack author metadata (single HTTP GET, 8s timeout).
pub async fn fetch_arxiv_authors_batch(
    arxiv_ids: &[String],
) -> Result<std::collections::HashMap<String, Vec<String>>> {
    let ids: Vec<String> = arxiv_ids
        .iter()
        .map(|id| versionless_id(id.trim()).to_string())
        .filter(|id| {
            !id.is_empty()
                && id
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '/' | '-'))
        })
        .take(25)
        .collect();
    if ids.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    let url = format!(
        "https://export.arxiv.org/api/query?id_list={}&max_results={}",
        urlencoding::encode(&ids.join(",")),
        ids.len()
    );
    let res = public_get(
        || {
            http()
                .get(&url)
                .header("user-agent", ALPHAXIV_UA)
                .timeout(std::time::Duration::from_secs(8))
        },
        "arXiv",
        |e| transport_error("https://export.arxiv.org", e),
    )
    .await?;
    if !res.status().is_success() {
        return Ok(std::collections::HashMap::new());
    }
    let body = res.text().await.unwrap_or_default();
    Ok(parse_arxiv_atom_authors(&body))
}

/// Fallback batch author lookup via OpenAlex DOI (`10.48550/arxiv.<id>`).
pub async fn fetch_arxiv_authors_via_openalex(
    arxiv_ids: &[String],
) -> Result<std::collections::HashMap<String, Vec<String>>> {
    let ids: Vec<String> = arxiv_ids
        .iter()
        .map(|id| versionless_id(id.trim()).to_ascii_lowercase())
        .filter(|id| !id.is_empty() && !id.contains('/'))
        .take(25)
        .collect();
    if ids.is_empty() {
        return Ok(std::collections::HashMap::new());
    }
    let doi_filter = ids
        .iter()
        .map(|id| format!("10.48550/arxiv.{id}"))
        .collect::<Vec<_>>()
        .join("|");
    let base = crate::config::openalex_api_url();
    let mut url = reqwest::Url::parse(&format!("{base}/works"))?;
    {
        let mut params = url.query_pairs_mut();
        params.append_pair("filter", &format!("ids.doi:{doi_filter}"));
        params.append_pair("per_page", &ids.len().clamp(1, 25).to_string());
        params.append_pair("select", "doi,authorships");
        if let Some(mailto) = crate::config::openalex_mailto() {
            params.append_pair("mailto", &mailto);
        }
    }
    let res = openalex_request(url.as_str())
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
        .map_err(|e| transport_error(&base, e))?;
    if !res.status().is_success() {
        return Ok(std::collections::HashMap::new());
    }
    #[derive(Deserialize)]
    struct Item {
        doi: Option<String>,
        #[serde(default)]
        authorships: Vec<OaAuthorship>,
    }
    #[derive(Deserialize)]
    struct Resp {
        #[serde(default)]
        results: Vec<Item>,
    }
    let body: Resp = res.json().await.unwrap_or(Resp {
        results: Vec::new(),
    });
    let mut out = std::collections::HashMap::new();
    for item in body.results {
        let Some(doi) = item.doi else {
            continue;
        };
        let bare = strip_doi_prefix(&doi).to_ascii_lowercase();
        let Some(aid) = bare.strip_prefix("10.48550/arxiv.") else {
            continue;
        };
        let aid = versionless_id(aid).to_string();
        let authors: Vec<String> = item
            .authorships
            .into_iter()
            .filter_map(|a| a.author.and_then(|au| au.display_name))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .take(6)
            .collect();
        if !authors.is_empty() {
            out.insert(aid, authors);
        }
    }
    Ok(out)
}

/// Fallback single-paper author lookup from alphaXiv `/papers/v3/{id}` when arXiv Atom & OpenAlex miss.
pub async fn fetch_alphaxiv_paper_authors(arxiv_id: &str) -> Option<Vec<String>> {
    let id = versionless_id(arxiv_id.trim());
    if id.is_empty() {
        return None;
    }
    let base = crate::config::alphaxiv_api_url();
    let url = format!("{}/papers/v3/{}", base, urlencoding::encode(id));
    let res = http()
        .get(&url)
        .header("user-agent", ALPHAXIV_UA)
        .timeout(std::time::Duration::from_secs(4))
        .send()
        .await
        .ok()?;
    if !res.status().is_success() {
        return None;
    }
    let val: serde_json::Value = res.json().await.ok()?;
    let authors = extract_author_names_from_json(&val["authors"]);
    (!authors.is_empty()).then_some(authors)
}

/// Minimal metadata lookup for old discovery snapshots. No content downloads.
pub(crate) async fn openalex_dois(ids: &[String]) -> Result<HashMap<String, String>> {
    #[derive(Deserialize)]
    struct Response {
        results: Vec<OpenAlexWork>,
    }
    let endpoint = format!("{}/works", crate::config::openalex_api_url());
    let response = openalex_request(&endpoint)
        .query(&[
            ("filter", format!("openalex_id:{}", ids.join("|"))),
            ("select", "id,doi".to_string()),
            ("per_page", ids.len().to_string()),
        ])
        .send()
        .await?
        .error_for_status()?
        .json::<Response>()
        .await?;
    Ok(response
        .results
        .into_iter()
        .filter_map(|w| Some((w.work_id()?, w.doi_bare()?)))
        .collect())
}

/// Apply server-side authentication and a bounded timeout to OpenAlex reads.
fn openalex_request(url: &str) -> reqwest::RequestBuilder {
    let request = http()
        .get(url)
        .header("user-agent", ALPHAXIV_UA)
        .timeout(std::time::Duration::from_secs(20));
    match crate::config::openalex_api_key() {
        Some(key) => request.bearer_auth(key.trim()),
        None => request,
    }
}

pub async fn discover_openalex(
    query: &str,
    options: OpenAlexDiscoveryOptions<'_>,
) -> Result<Vec<LitHit>> {
    let base = crate::config::openalex_api_url();
    let mailto = crate::config::openalex_mailto();
    let url = openalex_discovery_url(&base, query, mailto.as_deref(), options)?;
    let res = public_get(
        || openalex_request(url.as_str()),
        "OpenAlex",
        |e| service_transport_error("OpenAlex", &base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "OpenAlex search failed ({} {})",
            status.as_u16(),
            reason
        ));
    }

    #[derive(Deserialize)]
    struct WorksResponse {
        #[serde(default)]
        results: Vec<OpenAlexWork>,
    }
    let biorxiv = options.source_filter == Some(BIORXIV_SOURCE_ID);
    let mut body = res.json::<WorksResponse>().await?;
    rerank_openalex_works(&mut body.results, options.prioritize);
    Ok(body
        .results
        .into_iter()
        .take(options.limit as usize)
        .map(|w| w.into_lit_hit(biorxiv))
        .collect())
}

/// Lean radar OpenAlex (or bioRxiv via `source_filter`) query: 7s timeout, compact select, fail-fast on 429.
pub async fn discover_openalex_radar(
    query: &str,
    limit: u32,
    published_after: Option<&str>,
    source_filter: Option<&str>,
) -> Result<Vec<LitHit>> {
    discover_openalex_radar_page(query, limit, published_after, None, source_filter, 1).await
}

/// Paginated OpenAlex (or bioRxiv via `source_filter`) query for radar infinite scroll.
pub async fn discover_openalex_radar_page(
    query: &str,
    limit: u32,
    published_after: Option<&str>,
    published_before: Option<&str>,
    source_filter: Option<&str>,
    page: u32,
) -> Result<Vec<LitHit>> {
    let base = crate::config::openalex_api_url();
    let mailto = crate::config::openalex_mailto();
    let url = openalex_radar_url_paged(
        &base,
        query,
        mailto.as_deref(),
        limit,
        published_after,
        published_before,
        source_filter,
        page.max(1),
    )?;
    let res = public_get_fast(
        || openalex_request(url.as_str()).timeout(RADAR_HTTP_TIMEOUT),
        "OpenAlex",
        |e| service_transport_error("OpenAlex", &base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "OpenAlex search failed ({} {})",
            status.as_u16(),
            reason
        ));
    }

    #[derive(Deserialize)]
    struct WorksResponse {
        #[serde(default)]
        results: Vec<OpenAlexWork>,
    }
    let biorxiv = source_filter == Some(BIORXIV_SOURCE_ID);
    let mut body = res.json::<WorksResponse>().await?;
    rerank_openalex_works(&mut body.results, "recency");
    Ok(body
        .results
        .into_iter()
        .take(limit as usize)
        .map(|w| w.into_lit_hit(biorxiv))
        .collect())
}

/// Fetch a single OpenAlex work by its `W…` id or a DOI. Returns `Ok(None)` on
/// 404 (unknown id) — a normal "not found" answer.
pub async fn fetch_openalex_work(id_or_doi: &str) -> Result<Option<OpenAlexWork>> {
    let base = crate::config::openalex_api_url();
    let mut url = format!("{}/works/{}", base, openalex_selector(id_or_doi));
    if let Some(mailto) = crate::config::openalex_mailto() {
        url.push_str(&format!("?mailto={}", urlencoding::encode(&mailto)));
    }
    let res = public_get(
        || openalex_request(&url),
        "OpenAlex",
        |e| service_transport_error("OpenAlex", &base, e),
    )
    .await?;
    let status = res.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "OpenAlex lookup failed ({} {})",
            status.as_u16(),
            reason
        ));
    }
    Ok(Some(res.json::<OpenAlexWork>().await?))
}

pub async fn fetch_openalex_works_by_ids(work_ids: &[String]) -> Result<Vec<LitHit>> {
    if work_ids.is_empty() {
        return Ok(Vec::new());
    }
    let base = crate::config::openalex_api_url();
    let mailto = crate::config::openalex_mailto();
    let url = openalex_batch_url(&base, work_ids, mailto.as_deref())?;
    let res = public_get(
        || openalex_request(url.as_str()),
        "OpenAlex",
        |e| service_transport_error("OpenAlex", &base, e),
    )
    .await?;
    if !res.status().is_success() {
        return Ok(Vec::new());
    }
    #[derive(Deserialize)]
    struct WorksResponse {
        #[serde(default)]
        results: Vec<OpenAlexWork>,
    }
    let body = res.json::<WorksResponse>().await?;
    Ok(body
        .results
        .into_iter()
        .map(|w| w.into_lit_hit(false))
        .collect())
}

pub async fn fetch_openalex_citations(work_id: &str, limit: u32) -> Result<Vec<LitHit>> {
    let base = crate::config::openalex_api_url();
    let mailto = crate::config::openalex_mailto();
    let url = openalex_citations_url(&base, work_id, limit, mailto.as_deref())?;
    let res = public_get(
        || openalex_request(url.as_str()),
        "OpenAlex",
        |e| service_transport_error("OpenAlex", &base, e),
    )
    .await?;
    if !res.status().is_success() {
        return Ok(Vec::new());
    }
    #[derive(Deserialize)]
    struct WorksResponse {
        #[serde(default)]
        results: Vec<OpenAlexWork>,
    }
    let body = res.json::<WorksResponse>().await?;
    Ok(body
        .results
        .into_iter()
        .map(|w| w.into_lit_hit(false))
        .collect())
}

async fn resolve_openalex_work_for_snowball(
    id: Option<&str>,
    doi: Option<&str>,
    arxiv_id: Option<&str>,
    title: Option<&str>,
) -> Result<Option<OpenAlexWork>> {
    if let Some(raw_id) = id.map(str::trim).filter(|s| !s.is_empty()) {
        let bare = strip_openalex_prefix(raw_id);
        if bare.starts_with('W') && bare[1..].chars().all(|c| c.is_ascii_digit()) {
            if let Ok(Some(w)) = fetch_openalex_work(bare).await {
                return Ok(Some(w));
            }
        }
    }
    if let Some(d) = doi
        .map(strip_doi_prefix)
        .map(str::trim)
        .filter(|s| s.starts_with("10."))
    {
        if let Ok(Some(w)) = fetch_openalex_work(d).await {
            return Ok(Some(w));
        }
    }
    if let Some(ax) = arxiv_id.map(str::trim).filter(|s| !s.is_empty()) {
        let arxiv_doi = format!("10.48550/arXiv.{}", versionless_id(ax));
        if let Ok(Some(w)) = fetch_openalex_work(&arxiv_doi).await {
            return Ok(Some(w));
        }
    }
    if let Some(t) = title.map(str::trim).filter(|s| s.chars().count() >= 6) {
        let base = crate::config::openalex_api_url();
        let mailto = crate::config::openalex_mailto();
        let url = openalex_discovery_url(
            &base,
            t,
            mailto.as_deref(),
            OpenAlexDiscoveryOptions {
                limit: 1,
                published_after: None,
                published_before: None,
                prioritize: "default",
                source_filter: None,
            },
        )?;
        if let Ok(res) = public_get(
            || openalex_request(url.as_str()),
            "OpenAlex",
            |e| service_transport_error("OpenAlex", &base, e),
        )
        .await
        {
            if res.status().is_success() {
                #[derive(Deserialize)]
                struct WorksResponse {
                    #[serde(default)]
                    results: Vec<OpenAlexWork>,
                }
                if let Ok(body) = res.json::<WorksResponse>().await {
                    if let Some(first) = body.results.into_iter().next() {
                        return Ok(Some(first));
                    }
                }
            }
        }
    }
    Ok(None)
}

pub async fn fetch_paper_snowball(
    id: Option<&str>,
    doi: Option<&str>,
    arxiv_id: Option<&str>,
    title: Option<&str>,
    limit: u32,
) -> Result<SnowballResult> {
    let limit = limit.clamp(1, 15);
    let Some(seed) = resolve_openalex_work_for_snowball(id, doi, arxiv_id, title).await? else {
        return Ok(SnowballResult {
            work_id: None,
            citations: Vec::new(),
            references: Vec::new(),
            related: Vec::new(),
        });
    };
    let work_id = seed.work_id();
    let ref_ids: Vec<String> = seed
        .reference_ids()
        .into_iter()
        .take(limit as usize)
        .collect();
    let rel_ids: Vec<String> = seed
        .related_ids()
        .into_iter()
        .take(limit as usize)
        .collect();

    let cites_fut = async {
        match work_id.as_deref() {
            Some(wid) => fetch_openalex_citations(wid, limit)
                .await
                .unwrap_or_default(),
            None => Vec::new(),
        }
    };
    let refs_fut = async {
        fetch_openalex_works_by_ids(&ref_ids)
            .await
            .unwrap_or_default()
    };
    let rels_fut = async {
        fetch_openalex_works_by_ids(&rel_ids)
            .await
            .unwrap_or_default()
    };

    let (citations, references, related) = tokio::join!(cites_fut, refs_fut, rels_fut);
    Ok(SnowballResult {
        work_id,
        citations,
        references,
        related,
    })
}

/// Fetch a bioRxiv preprint's metadata by DOI (`10.1101/…`). The details
/// endpoint lists every version oldest→newest; this returns the latest, or
/// `Ok(None)` when bioRxiv knows no such preprint (200 with an empty collection).
pub async fn fetch_biorxiv(doi: &str) -> Result<Option<BiorxivDetail>> {
    let base = crate::config::biorxiv_api_url();
    let url = format!("{}/details/biorxiv/{}/na/json", base, doi.trim());
    let res = public_get(
        || http().get(&url),
        "bioRxiv",
        |e| service_transport_error("bioRxiv", &base, e),
    )
    .await?;
    let status = res.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "bioRxiv lookup failed ({} {})",
            status.as_u16(),
            reason
        ));
    }

    #[derive(Deserialize)]
    struct DetailsResponse {
        #[serde(default)]
        collection: Vec<BiorxivDetail>,
    }
    let body = res.json::<DetailsResponse>().await?;
    Ok(body.collection.into_iter().last())
}

async fn pubmed_get(base: &str, url: reqwest::Url, action: &str) -> Result<reqwest::Response> {
    let res = public_get(
        || {
            http()
                .get(url.clone())
                .timeout(std::time::Duration::from_secs(20))
        },
        "PubMed",
        |e| service_transport_error("PubMed", base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "PubMed {} failed ({} {})",
            action,
            status.as_u16(),
            reason
        ));
    }
    Ok(res)
}

async fn fetch_pubmed_articles(pmids: &[String]) -> Result<Vec<PubmedArticle>> {
    let base = crate::config::pubmed_api_url();
    let url = pubmed_fetch_url(&base, pmids, &crate::config::ncbi_email())?;
    let xml = pubmed_get(&base, url, "lookup").await?.text().await?;
    parse_pubmed_articles(&xml)
}

/// Search PubMed, keeping esearch's relevance order unless a date priority reranks it.
pub async fn discover_pubmed(
    query: &str,
    options: PubmedDiscoveryOptions<'_>,
) -> Result<Vec<LitHit>> {
    discover_pubmed_with_feedback(query, options)
        .await
        .map(|(hits, _)| hits)
}

/// Search PubMed, keeping esearch's relevance order unless a date priority reranks it.
/// Also returns esearch's query feedback (terms it did not find or ignored), which
/// does not make the search fail.
pub async fn discover_pubmed_with_feedback(
    query: &str,
    options: PubmedDiscoveryOptions<'_>,
) -> Result<(Vec<LitHit>, Vec<String>)> {
    let base = crate::config::pubmed_api_url();
    let url = pubmed_discovery_url(&base, query, &crate::config::ncbi_email(), options)?;

    #[derive(Deserialize, Default)]
    struct ErrorList {
        #[serde(default)]
        phrasesnotfound: Vec<String>,
        #[serde(default)]
        fieldsnotfound: Vec<String>,
    }
    #[derive(Deserialize, Default)]
    struct WarningList {
        #[serde(default)]
        quotedphrasesnotfound: Vec<String>,
        #[serde(default)]
        phrasesignored: Vec<String>,
    }
    #[derive(Deserialize)]
    struct SearchResult {
        #[serde(default)]
        idlist: Vec<String>,
        #[serde(rename = "ERROR")]
        error: Option<String>,
        #[serde(default)]
        errorlist: ErrorList,
        #[serde(default)]
        warninglist: WarningList,
    }
    #[derive(Deserialize)]
    struct SearchResponse {
        esearchresult: SearchResult,
    }
    let result = pubmed_get(&base, url, "search")
        .await?
        .json::<SearchResponse>()
        .await?
        .esearchresult;
    if let Some(error) = result.error {
        return Err(anyhow!("PubMed search failed: {error}"));
    }

    let feedback = [
        ("phrases not found", &result.errorlist.phrasesnotfound),
        ("fields not found", &result.errorlist.fieldsnotfound),
        (
            "quoted phrases not found",
            &result.warninglist.quotedphrasesnotfound,
        ),
        ("phrases ignored", &result.warninglist.phrasesignored),
    ]
    .into_iter()
    .filter(|(_, terms)| !terms.is_empty())
    .map(|(kind, terms)| format!("PubMed {kind}: {}", terms.join(", ")))
    .collect();

    if result.idlist.is_empty() {
        return Ok((Vec::new(), feedback));
    }

    // efetch returns records in the order of the requested ids.
    let mut articles = fetch_pubmed_articles(&result.idlist).await?;
    rerank_pubmed_articles(&mut articles, options.prioritize);
    let hits = articles
        .into_iter()
        .take(options.limit as usize)
        .map(PubmedArticle::into_lit_hit)
        .collect();
    Ok((hits, feedback))
}

/// Fetch one PubMed record by PMID. Returns `Ok(None)` when PubMed has no such
/// record (efetch answers 200 with an empty set).
pub async fn fetch_pubmed(pmid: &str) -> Result<Option<PubmedArticle>> {
    Ok(fetch_pubmed_articles(&[pmid.to_string()])
        .await?
        .into_iter()
        .next())
}

async fn semanticscholar_get_with(
    request: impl Fn() -> reqwest::RequestBuilder,
    base: &str,
    has_key: bool,
) -> Result<reqwest::Response> {
    let max_rate_attempts: u64 = if has_key { 4 } else { 3 };
    const TRANSPORT_RETRIES: u64 = 1;
    let mut rate_attempt = 1;
    let mut transport_retries_used = 0;

    loop {
        let send_outcome = {
            let mut guard = s2_gate().lock().await;
            if let Some(last) = *guard {
                let elapsed = last.elapsed();
                if elapsed < S2_MIN_INTERVAL {
                    tokio::time::sleep(S2_MIN_INTERVAL - elapsed).await;
                }
            }
            let started = tokio::time::Instant::now();
            let outcome = request().header("user-agent", ALPHAXIV_UA).send().await;
            *guard = Some(tokio::time::Instant::now());
            (outcome, started.elapsed())
        };

        let res = match send_outcome {
            (Ok(res), _) => res,
            (Err(err), elapsed) => {
                if transport_retries_used < TRANSPORT_RETRIES
                    && elapsed < std::time::Duration::from_secs(8)
                    && is_retryable_transport_error(&err)
                {
                    transport_retries_used += 1;
                    tokio::time::sleep(transient_retry_delay()).await;
                    continue;
                }
                return Err(service_transport_error("Semantic Scholar", base, err));
            }
        };

        if res.status() != reqwest::StatusCode::TOO_MANY_REQUESTS {
            return Ok(res);
        }

        let retry_after = parse_retry_after_header(res.headers());
        drop(res);
        if rate_attempt == max_rate_attempts
            || retry_after.is_some_and(|secs| secs > MAX_RETRY_WAIT_SECS)
        {
            let wait = match retry_after {
                Some(secs) if secs > 0 => format!("retry in {secs}s"),
                _ => "wait a minute before retrying".to_string(),
            };
            return Err(anyhow!(
                "Semantic Scholar is rate-limiting requests (429 Too Many Requests); {wait}"
            ));
        }

        let wait_dur = match retry_after {
            Some(secs) => retry_delay(Some(secs), rate_attempt),
            None => s2_retry_backoff(rate_attempt),
        };
        tokio::time::sleep(wait_dur).await;
        rate_attempt += 1;
    }
}

async fn semanticscholar_get(url: &str, base: &str) -> Result<reqwest::Response> {
    let has_key = crate::config::semanticscholar_api_key().is_some();
    semanticscholar_get_with(|| semanticscholar_request(url), base, has_key).await
}

fn semanticscholar_request(url: &str) -> reqwest::RequestBuilder {
    let request = http()
        .get(url)
        .header("user-agent", ALPHAXIV_UA)
        .timeout(std::time::Duration::from_secs(20));
    match crate::config::semanticscholar_api_key() {
        Some(key) => request.header("x-api-key", key),
        None => request,
    }
}

pub async fn discover_semanticscholar(
    query: &str,
    options: SemanticScholarDiscoveryOptions<'_>,
) -> Result<Vec<LitHit>> {
    let base = crate::config::semanticscholar_api_url();
    let url = semanticscholar_discovery_url(&base, query, options)?;
    let res = semanticscholar_get(url.as_str(), &base).await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "Semantic Scholar search failed ({} {})",
            status.as_u16(),
            reason
        ));
    }

    #[derive(Deserialize)]
    struct SearchResponse {
        #[serde(default, deserialize_with = "deserialize_null_default")]
        data: Vec<S2SearchPaper>,
    }
    let body = res.json::<SearchResponse>().await?;
    Ok(finalize_s2_papers(body.data, options))
}

pub async fn fetch_semanticscholar_paper(id: &str) -> Result<Option<SemanticScholarPaperDetail>> {
    let base = crate::config::semanticscholar_api_url();
    let selector = semanticscholar_selector(id);
    let mut url = reqwest::Url::parse(&format!("{base}/paper/{}", urlencoding::encode(&selector)))?;
    url.query_pairs_mut()
        .append_pair("fields", S2_DETAIL_FIELDS);
    let res = semanticscholar_get(url.as_str(), &base).await?;
    let status = res.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "Semantic Scholar lookup failed ({} {})",
            status.as_u16(),
            reason
        ));
    }
    Ok(Some(res.json::<SemanticScholarPaperDetail>().await?))
}

fn huggingface_request(url: &str) -> reqwest::RequestBuilder {
    let request = http()
        .get(url)
        .header("user-agent", ALPHAXIV_UA)
        .timeout(std::time::Duration::from_secs(20));
    match crate::config::huggingface_token() {
        Some(token) => request.bearer_auth(token),
        None => request,
    }
}

pub async fn discover_huggingface(
    query: &str,
    options: HuggingFaceDiscoveryOptions<'_>,
) -> Result<Vec<LitHit>> {
    let base = crate::config::huggingface_api_url();
    let url = huggingface_discovery_url(&base, query)?;
    let res = public_get(
        || huggingface_request(url.as_str()),
        "Hugging Face Papers",
        |e| service_transport_error("Hugging Face Papers", &base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "Hugging Face Papers search failed ({} {})",
            status.as_u16(),
            reason
        ));
    }
    let items = res.json::<Vec<HfPaperSearchItem>>().await?;
    Ok(finalize_hf_items(items, options))
}

/// Lean radar Hugging Face Papers query: 7s timeout, fail-fast on 429.
pub async fn discover_huggingface_radar(
    query: &str,
    limit: u32,
    published_after: Option<&str>,
) -> Result<Vec<LitHit>> {
    discover_huggingface_radar_page(query, limit, published_after, None).await
}

/// Date-windowed Hugging Face Papers query for radar infinite scroll.
pub async fn discover_huggingface_radar_page(
    query: &str,
    limit: u32,
    published_after: Option<&str>,
    published_before: Option<&str>,
) -> Result<Vec<LitHit>> {
    let base = crate::config::huggingface_api_url();
    let url = huggingface_discovery_url(&base, query)?;
    let res = public_get_fast(
        || huggingface_request(url.as_str()).timeout(RADAR_HTTP_TIMEOUT),
        "Hugging Face Papers",
        |e| service_transport_error("Hugging Face Papers", &base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "Hugging Face Papers search failed ({} {})",
            status.as_u16(),
            reason
        ));
    }
    let items = res.json::<Vec<HfPaperSearchItem>>().await?;
    Ok(finalize_hf_items(
        items,
        HuggingFaceDiscoveryOptions {
            limit,
            published_after,
            published_before,
            prioritize: "recency",
        },
    ))
}

pub async fn fetch_huggingface_paper(id: &str) -> Result<Option<HfPaper>> {
    let base = crate::config::huggingface_api_url();
    let arxiv_id = versionless_id(id.trim());
    let url = format!("{base}/api/papers/{}", urlencoding::encode(arxiv_id));
    let res = public_get(
        || huggingface_request(&url),
        "Hugging Face Papers",
        |e| service_transport_error("Hugging Face Papers", &base, e),
    )
    .await?;
    let status = res.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "Hugging Face Papers lookup failed ({} {})",
            status.as_u16(),
            reason
        ));
    }
    Ok(Some(res.json::<HfPaper>().await?))
}

pub async fn discover_europepmc(
    query: &str,
    options: LitDiscoveryOptions<'_>,
) -> Result<Vec<LitHit>> {
    let base = crate::config::europepmc_api_url();
    let url = europepmc_discovery_url(&base, query, options)?;
    let res = public_get(
        || {
            http()
                .get(url.as_str())
                .timeout(std::time::Duration::from_secs(20))
        },
        "Europe PMC",
        |e| service_transport_error("Europe PMC", &base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "Europe PMC search failed ({} {})",
            status.as_u16(),
            reason
        ));
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ResultList {
        #[serde(default)]
        result: Vec<EuropePmcPaper>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SearchResponse {
        #[serde(default)]
        result_list: Option<ResultList>,
    }
    let body = res.json::<SearchResponse>().await?;
    let records = body.result_list.map(|r| r.result).unwrap_or_default();
    let mut hits: Vec<LitHit> = records
        .into_iter()
        .map(EuropePmcPaper::into_lit_hit)
        .collect();
    rerank_lit_hits(&mut hits, options.prioritize);
    hits.truncate(options.limit as usize);
    Ok(hits)
}

/// Lean radar Europe PMC query: compact pageSize (12..=24), 7s timeout, fail-fast on 429.
pub async fn discover_europepmc_radar(
    query: &str,
    limit: u32,
    published_after: Option<&str>,
) -> Result<Vec<LitHit>> {
    discover_europepmc_radar_page(query, limit, published_after, None, 1).await
}

/// Paginated / date-windowed Europe PMC query for radar infinite scroll.
pub async fn discover_europepmc_radar_page(
    query: &str,
    limit: u32,
    published_after: Option<&str>,
    published_before: Option<&str>,
    page: u32,
) -> Result<Vec<LitHit>> {
    let base = crate::config::europepmc_api_url();
    let fetch_limit = limit.saturating_mul(3).clamp(12, 24);
    let effective_query = match (published_after, published_before) {
        (Some(after), Some(before)) => {
            format!("({query}) AND (FIRST_PDATE:[{after} TO {before}])")
        }
        (Some(after), None) => format!("({query}) AND (FIRST_PDATE:[{after} TO 3000-12-31])"),
        (None, Some(before)) => format!("({query}) AND (FIRST_PDATE:[1900-01-01 TO {before}])"),
        (None, None) => query.to_string(),
    };
    let mut url = reqwest::Url::parse(&format!("{base}/search"))?;
    {
        let mut params = url.query_pairs_mut();
        params
            .append_pair("query", &effective_query)
            .append_pair("format", "json")
            .append_pair("resultType", "core")
            .append_pair("pageSize", &fetch_limit.to_string());
        if page > 1 {
            params.append_pair("page", &page.to_string());
        }
    }
    let res = public_get_fast(
        || http().get(url.as_str()).timeout(RADAR_HTTP_TIMEOUT),
        "Europe PMC",
        |e| service_transport_error("Europe PMC", &base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "Europe PMC search failed ({} {})",
            status.as_u16(),
            reason
        ));
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ResultList {
        #[serde(default)]
        result: Vec<EuropePmcPaper>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SearchResponse {
        #[serde(default)]
        result_list: Option<ResultList>,
    }
    let body = res.json::<SearchResponse>().await?;
    let records = body.result_list.map(|r| r.result).unwrap_or_default();
    let mut hits: Vec<LitHit> = records
        .into_iter()
        .map(EuropePmcPaper::into_lit_hit)
        .collect();
    rerank_lit_hits(&mut hits, "recency");
    hits.truncate(limit as usize);
    Ok(hits)
}

pub async fn fetch_europepmc_paper(id: &str) -> Result<Option<EuropePmcPaper>> {
    let trimmed = id.trim();
    let query = if let Some(doi) = clean_bare_doi(Some(trimmed)).filter(|d| d.starts_with("10.")) {
        format!("DOI:\"{doi}\"")
    } else if trimmed.to_ascii_uppercase().starts_with("PMC") {
        format!("PMCID:{}", trimmed.to_ascii_uppercase())
    } else if trimmed.chars().all(|c| c.is_ascii_digit()) {
        format!("EXT_ID:{trimmed}")
    } else {
        trimmed.to_string()
    };
    let base = crate::config::europepmc_api_url();
    let url = europepmc_discovery_url(
        &base,
        &query,
        LitDiscoveryOptions {
            limit: 1,
            published_after: None,
            published_before: None,
            prioritize: "default",
        },
    )?;
    let res = public_get(
        || {
            http()
                .get(url.as_str())
                .timeout(std::time::Duration::from_secs(20))
        },
        "Europe PMC",
        |e| service_transport_error("Europe PMC", &base, e),
    )
    .await?;
    if !res.status().is_success() {
        return Ok(None);
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct ResultList {
        #[serde(default)]
        result: Vec<EuropePmcPaper>,
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct SearchResponse {
        #[serde(default)]
        result_list: Option<ResultList>,
    }
    let body = res.json::<SearchResponse>().await?;
    Ok(body.result_list.and_then(|r| r.result.into_iter().next()))
}

pub async fn discover_dblp(query: &str, options: LitDiscoveryOptions<'_>) -> Result<Vec<LitHit>> {
    let base = crate::config::dblp_api_url();
    let url = dblp_discovery_url(&base, query, options)?;
    let res = public_get(
        || {
            http()
                .get(url.as_str())
                .timeout(std::time::Duration::from_secs(20))
        },
        "DBLP",
        |e| service_transport_error("DBLP", &base, e),
    )
    .await?;
    let status = res.status();
    if status.as_u16() == 202 {
        return Err(anyhow!(
            "DBLP API returned an anti-bot challenge (HTTP 202); try again later or configure DBLP_API_URL"
        ));
    }
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "DBLP search failed ({} {})",
            status.as_u16(),
            reason
        ));
    }
    let is_html = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.contains("text/html"));
    if is_html {
        return Err(anyhow!(
            "DBLP API returned an HTML anti-bot page; try again later or configure DBLP_API_URL"
        ));
    }
    let text = res.text().await?;
    parse_dblp_hits(&text, options)
}

pub async fn fetch_dblp_paper(id: &str) -> Result<Option<DblpInfo>> {
    let base = crate::config::dblp_api_url();
    let trimmed = id.trim();
    let query = clean_bare_doi(Some(trimmed))
        .filter(|d| d.starts_with("10."))
        .unwrap_or_else(|| trimmed.to_string());
    let url = dblp_discovery_url(
        &base,
        &query,
        LitDiscoveryOptions {
            limit: 1,
            published_after: None,
            published_before: None,
            prioritize: "default",
        },
    )?;
    let res = public_get(
        || {
            http()
                .get(url.as_str())
                .timeout(std::time::Duration::from_secs(20))
        },
        "DBLP",
        |e| service_transport_error("DBLP", &base, e),
    )
    .await?;
    if res.status().as_u16() != 200 {
        return Err(anyhow!(
            "DBLP lookup unavailable ({})",
            res.status().as_u16()
        ));
    }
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
    let body = res.json::<Resp>().await?;
    Ok(body
        .result
        .hits
        .and_then(|h| h.hit.into_iter().next())
        .map(|h| h.info))
}

pub async fn discover_crossref(
    query: &str,
    options: LitDiscoveryOptions<'_>,
) -> Result<Vec<LitHit>> {
    let base = crate::config::crossref_api_url();
    let mailto = crate::config::crossref_mailto();
    let ua = crossref_user_agent(mailto.as_deref());
    let url = crossref_discovery_url(&base, query, mailto.as_deref(), options)?;
    let res = public_get(
        || {
            http()
                .get(url.as_str())
                .header(reqwest::header::USER_AGENT, ua.as_str())
                .timeout(std::time::Duration::from_secs(20))
        },
        "Crossref",
        |e| service_transport_error("Crossref", &base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "Crossref search failed ({} {})",
            status.as_u16(),
            reason
        ));
    }

    #[derive(Deserialize)]
    struct Message {
        #[serde(default, deserialize_with = "deserialize_null_default")]
        items: Vec<serde_json::Value>,
    }
    #[derive(Deserialize)]
    struct Resp {
        message: Message,
    }
    let raw = res
        .text()
        .await
        .map_err(|e| anyhow!("reading Crossref search response body: {e}"))?;
    let body: Resp = serde_json::from_str(&raw).map_err(|e| {
        let preview: String = raw.chars().take(160).collect();
        anyhow!("Crossref response decode failed: {e} (body: {preview:?})")
    })?;
    let mut hits: Vec<LitHit> = body
        .message
        .items
        .into_iter()
        .filter_map(|item| serde_json::from_value::<CrossrefWork>(item).ok())
        .filter(|work| is_acceptable_crossref_work(work, query))
        .map(CrossrefWork::into_lit_hit)
        .collect();
    rerank_lit_hits(&mut hits, options.prioritize);
    hits.truncate(options.limit as usize);
    Ok(hits)
}

/// Lean radar Crossref query: compact rows (12..=24), 7s timeout, fail-fast on 429.
pub async fn discover_crossref_radar(
    query: &str,
    limit: u32,
    published_after: Option<&str>,
) -> Result<Vec<LitHit>> {
    discover_crossref_radar_page(query, limit, published_after, None, 1).await
}

/// Paginated Crossref query for radar infinite scroll.
pub async fn discover_crossref_radar_page(
    query: &str,
    limit: u32,
    published_after: Option<&str>,
    published_before: Option<&str>,
    page: u32,
) -> Result<Vec<LitHit>> {
    let base = crate::config::crossref_api_url();
    let mailto = crate::config::crossref_mailto();
    let ua = crossref_user_agent(mailto.as_deref());
    let fetch_limit = limit.saturating_mul(3).clamp(12, 24);
    let mut url = reqwest::Url::parse(&format!("{base}/works"))?;
    {
        let mut params = url.query_pairs_mut();
        params.append_pair("query.bibliographic", query);
        params.append_pair("rows", &fetch_limit.to_string());
        if page > 1 {
            let offset = (page - 1).saturating_mul(fetch_limit);
            params.append_pair("offset", &offset.to_string());
        }
        if let Some(mailto) = mailto.as_deref() {
            params.append_pair("mailto", mailto);
        }
        let mut filters = vec![
            "type:journal-article".to_string(),
            "type:proceedings-article".to_string(),
            "type:posted-content".to_string(),
        ];
        if let Some(after) = published_after {
            filters.push(format!("from-pub-date:{after}"));
        }
        if let Some(before) = published_before {
            filters.push(format!("until-pub-date:{before}"));
        }
        params.append_pair("filter", &filters.join(","));
    }
    let res = public_get_fast(
        || {
            http()
                .get(url.as_str())
                .header(reqwest::header::USER_AGENT, ua.as_str())
                .timeout(RADAR_HTTP_TIMEOUT)
        },
        "Crossref",
        |e| service_transport_error("Crossref", &base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "Crossref search failed ({} {})",
            status.as_u16(),
            reason
        ));
    }

    #[derive(Deserialize)]
    struct Message {
        #[serde(default, deserialize_with = "deserialize_null_default")]
        items: Vec<serde_json::Value>,
    }
    #[derive(Deserialize)]
    struct Resp {
        message: Message,
    }
    let raw = res
        .text()
        .await
        .map_err(|e| anyhow!("reading Crossref search response body: {e}"))?;
    let body: Resp = serde_json::from_str(&raw).map_err(|e| {
        let preview: String = raw.chars().take(160).collect();
        anyhow!("Crossref response decode failed: {e} (body: {preview:?})")
    })?;
    let mut hits: Vec<LitHit> = body
        .message
        .items
        .into_iter()
        .filter_map(|item| serde_json::from_value::<CrossrefWork>(item).ok())
        .filter(|work| is_acceptable_crossref_work(work, query))
        .map(CrossrefWork::into_lit_hit)
        .collect();
    rerank_lit_hits(&mut hits, "recency");
    hits.truncate(limit as usize);
    Ok(hits)
}

pub async fn fetch_crossref_work(doi_or_id: &str) -> Result<Option<CrossrefWork>> {
    let base = crate::config::crossref_api_url();
    let bare = strip_doi_prefix(doi_or_id.trim());
    let mut url = reqwest::Url::parse(&format!("{base}/works/{}", urlencoding::encode(bare)))?;
    let mailto = crate::config::crossref_mailto();
    let ua = crossref_user_agent(mailto.as_deref());
    if let Some(mailto) = mailto {
        url.query_pairs_mut().append_pair("mailto", &mailto);
    }
    let res = public_get(
        || {
            http()
                .get(url.as_str())
                .header(reqwest::header::USER_AGENT, ua.as_str())
                .timeout(std::time::Duration::from_secs(20))
        },
        "Crossref",
        |e| service_transport_error("Crossref", &base, e),
    )
    .await?;
    let status = res.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "Crossref lookup failed ({} {})",
            status.as_u16(),
            reason
        ));
    }
    #[derive(Deserialize)]
    struct Resp {
        message: CrossrefWork,
    }
    let raw = res
        .text()
        .await
        .map_err(|e| anyhow!("reading Crossref work response body: {e}"))?;
    let body: Resp = serde_json::from_str(&raw).map_err(|e| {
        let preview: String = raw.chars().take(160).collect();
        anyhow!("Crossref work decode failed: {e} (body: {preview:?})")
    })?;
    Ok(Some(body.message))
}

fn core_request(url: &str) -> reqwest::RequestBuilder {
    let request = http()
        .get(url)
        .header("user-agent", ALPHAXIV_UA)
        .timeout(std::time::Duration::from_secs(20));
    match crate::config::core_api_key() {
        Some(key) => request.bearer_auth(key),
        None => request,
    }
}

pub async fn discover_core(query: &str, options: LitDiscoveryOptions<'_>) -> Result<Vec<LitHit>> {
    let base = crate::config::core_api_url();
    let url = core_discovery_url(&base, query, options)?;
    let res = public_get(
        || core_request(url.as_str()),
        "CORE",
        |e| service_transport_error("CORE", &base, e),
    )
    .await?;
    let status = res.status();
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "CORE search failed ({} {})",
            status.as_u16(),
            reason
        ));
    }
    #[derive(Deserialize)]
    struct Resp {
        #[serde(default)]
        results: Vec<CoreWork>,
    }
    let body = res.json::<Resp>().await?;
    Ok(finalize_core_works(body.results, options))
}

pub async fn fetch_core_work(id: &str) -> Result<Option<CoreWork>> {
    let base = crate::config::core_api_url();
    let trimmed = id.trim().trim_end_matches('/');
    let work_id = trimmed.rsplit('/').next().unwrap_or(trimmed);
    let url = format!("{base}/works/{}", urlencoding::encode(work_id));
    let res = public_get(
        || core_request(&url),
        "CORE",
        |e| service_transport_error("CORE", &base, e),
    )
    .await?;
    let status = res.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "CORE lookup failed ({} {})",
            status.as_u16(),
            reason
        ));
    }
    Ok(Some(res.json::<CoreWork>().await?))
}

pub async fn fetch_unpaywall_work(doi: &str) -> Result<Option<UnpaywallWork>> {
    let base = crate::config::unpaywall_api_url();
    let email = crate::config::unpaywall_email();
    let url = unpaywall_lookup_url(&base, doi, &email)?;
    let res = public_get(
        || {
            http()
                .get(url.as_str())
                .timeout(std::time::Duration::from_secs(20))
        },
        "Unpaywall",
        |e| service_transport_error("Unpaywall", &base, e),
    )
    .await?;
    let status = res.status();
    if status.as_u16() == 404 {
        return Ok(None);
    }
    if !status.is_success() {
        let reason = status.canonical_reason().unwrap_or("");
        return Err(anyhow!(
            "Unpaywall lookup failed ({} {})",
            status.as_u16(),
            reason
        ));
    }
    Ok(Some(res.json::<UnpaywallWork>().await?))
}

/// Unpaywall retired `/v2/search` (410 Gone); for keyword queries we resolve candidate
/// DOIs via Crossref and enrich open-access locations concurrently via Unpaywall.
pub async fn discover_unpaywall(
    query: &str,
    options: LitDiscoveryOptions<'_>,
) -> Result<Vec<LitHit>> {
    if let Some(doi) = extract_inline_doi(query) {
        return Ok(fetch_unpaywall_work(&doi)
            .await?
            .into_iter()
            .map(UnpaywallWork::into_lit_hit)
            .collect());
    }
    let candidate_limit = options.limit.clamp(1, 8);
    let crossref_hits = discover_crossref(
        query,
        LitDiscoveryOptions {
            limit: candidate_limit,
            published_after: options.published_after,
            published_before: options.published_before,
            prioritize: options.prioritize,
        },
    )
    .await?;

    let mut set = tokio::task::JoinSet::new();
    for hit in crossref_hits {
        let Some(doi) = hit.doi.clone() else {
            continue;
        };
        set.spawn(async move {
            let work = fetch_unpaywall_work(&doi).await.ok().flatten()?;
            (work.is_oa || work.oa_url().is_some()).then(|| {
                let mut unpaywall_hit = work.into_lit_hit();
                if !hit.abstract_.is_empty() {
                    unpaywall_hit.abstract_ = hit.abstract_;
                }
                if unpaywall_hit.citations.is_none() {
                    unpaywall_hit.citations = hit.citations;
                }
                unpaywall_hit
            })
        });
    }

    let mut hits = Vec::new();
    while let Some(res) = set.join_next().await {
        if let Ok(Some(hit)) = res {
            hits.push(hit);
        }
    }
    rerank_lit_hits(&mut hits, options.prioritize);
    hits.truncate(options.limit as usize);
    Ok(hits)
}

#[cfg(test)]
mod tests {
    use super::{
        openalex_discovery_url, openalex_selector, paper_discovery_url, reconstruct_abstract,
        rerank_openalex_works, CreateSandboxBody, ListCatalog, ListCpuCatalog, LitHit,
        OpenAlexDiscoveryOptions, OpenAlexWork, PaperDiscoveryOptions, PaperHit, SandboxEnvelope,
        SandboxTarget, BIORXIV_SOURCE_ID,
    };
    use super::{
        parse_pubmed_articles, public_get, pubmed_discovery_url, pubmed_fetch_url,
        rerank_pubmed_articles, retry_after_secs, retry_delay, PubmedArticle,
        PubmedDiscoveryOptions,
    };
    use serde_json::json;

    #[test]
    fn pubmed_discovery_url_fills_the_open_date_bound_and_widens_date_priorities() {
        let url = pubmed_discovery_url(
            "https://eutils.example/entrez/eutils",
            "crispr base editing",
            "orx@example.com",
            PubmedDiscoveryOptions {
                limit: 10,
                published_after: Some("2024-01-01"),
                published_before: None,
                prioritize: "recency",
            },
        )
        .expect("valid PubMed URL");
        let params: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(url.path(), "/entrez/eutils/esearch.fcgi");
        assert_eq!(params["term"], "crispr base editing");
        assert_eq!(params["retmax"], "50");
        assert_eq!(params["sort"], "relevance");
        assert_eq!(params["datetype"], "pdat");
        assert_eq!(params["mindate"], "2024/01/01");
        assert_eq!(params["maxdate"], "3000/12/31");
        assert_eq!(params["tool"], "orx");
        assert_eq!(params["email"], "orx@example.com");

        let url = pubmed_discovery_url(
            "https://eutils.example",
            "q",
            "e",
            PubmedDiscoveryOptions {
                limit: 10,
                published_after: None,
                published_before: None,
                prioritize: "popular",
            },
        )
        .unwrap();
        let params: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(params["retmax"], "10");
        assert!(!params.contains_key("mindate"));
    }

    #[test]
    fn pubmed_fetch_url_joins_pmids() {
        let url =
            pubmed_fetch_url("https://eutils.example", &["1".into(), "2".into()], "e").unwrap();
        assert_eq!(url.path(), "/efetch.fcgi");
        assert!(url.query().unwrap().contains("id=1%2C2"));
    }

    /// Trimmed from a real efetch response: DTD header, inline markup, structured
    /// abstract, collective author, and a reference whose DOI must be ignored.
    #[test]
    fn parses_pubmed_efetch_records() {
        let xml = r#"<?xml version="1.0" ?>
<!DOCTYPE PubmedArticleSet PUBLIC "-//NLM//DTD PubMedArticle, 1st January 2025//EN" "https://dtd.nlm.nih.gov/ncbi/pubmed/out/pubmed_250101.dtd">
<PubmedArticleSet>
<PubmedArticle><MedlineCitation><PMID Version="1">111</PMID><Article>
<Journal><JournalIssue><PubDate><Year>2024</Year><Month>Jun</Month></PubDate></JournalIssue><Title>Nature reviews</Title></Journal>
<ArticleTitle>CRISPR in <i>E. coli</i>.</ArticleTitle>
<ELocationID EIdType="doi" ValidYN="Y">10.1/eloc</ELocationID>
<Abstract><AbstractText Label="BACKGROUND">Why.</AbstractText><AbstractText Label="RESULTS">What.</AbstractText></Abstract>
<AuthorList><Author><LastName>Villiger</LastName><ForeName>Lukas</ForeName></Author><Author><CollectiveName>CRISPR Consortium</CollectiveName></Author></AuthorList>
<ArticleDate DateType="Electronic"><Year>2024</Year><Month>02</Month><Day>02</Day></ArticleDate>
</Article></MedlineCitation>
<PubmedData><ArticleIdList><ArticleId IdType="pubmed">111</ArticleId><ArticleId IdType="doi">10.1/own</ArticleId><ArticleId IdType="pmc">PMC123</ArticleId></ArticleIdList>
<ReferenceList><Reference><ArticleIdList><ArticleId IdType="doi">10.1/ref</ArticleId></ArticleIdList></Reference></ReferenceList></PubmedData>
</PubmedArticle>
<PubmedArticle><MedlineCitation><PMID>222</PMID><Article>
<Journal><JournalIssue><PubDate><MedlineDate>1998 Jan-Feb</MedlineDate></PubDate></JournalIssue><Title>J</Title></Journal>
<ArticleTitle>Old</ArticleTitle><ELocationID EIdType="doi">10.1/eloc2</ELocationID>
<Abstract><AbstractText Label="UNLABELLED">Plain.</AbstractText></Abstract>
</Article></MedlineCitation><PubmedData><ArticleIdList><ArticleId IdType="pubmed">222</ArticleId></ArticleIdList></PubmedData></PubmedArticle>
<PubmedBookArticle><BookDocument><PMID Version="1">333</PMID>
<Book><BookTitle book="statpearls">StatPearls</BookTitle><PubDate><Year>2026</Year><Month>01</Month></PubDate>
</Book>
<ArticleTitle>Splenectomy</ArticleTitle>
<AuthorList Type="authors"><Author><LastName>Menon</LastName><ForeName>Gopal</ForeName></Author></AuthorList>
<Abstract><AbstractText>Removal of the spleen.</AbstractText><CopyrightInformation>Copyright</CopyrightInformation></Abstract>
</BookDocument><PubmedBookData><ArticleIdList><ArticleId IdType="pubmed">333</ArticleId></ArticleIdList></PubmedBookData></PubmedBookArticle>
</PubmedArticleSet>"#;
        let articles = parse_pubmed_articles(xml).expect("valid PubMed XML");
        assert_eq!(
            articles[0],
            PubmedArticle {
                pmid: "111".into(),
                title: "CRISPR in E. coli.".into(),
                abstract_: "BACKGROUND: Why.\n\nRESULTS: What.".into(),
                authors: vec!["Lukas Villiger".into(), "CRISPR Consortium".into()],
                journal: "Nature reviews".into(),
                publication_date: Some("2024-02-02".into()),
                doi: Some("10.1/own".into()),
                pmcid: Some("PMC123".into()),
            }
        );
        assert_eq!(articles[1].publication_date.as_deref(), Some("1998"));
        assert_eq!(articles[1].doi.as_deref(), Some("10.1/eloc2"));
        assert_eq!(articles[1].pmcid, None);
        assert_eq!(articles[1].abstract_, "Plain.");
        assert_eq!(
            articles[2],
            PubmedArticle {
                pmid: "333".into(),
                title: "Splenectomy".into(),
                abstract_: "Removal of the spleen.".into(),
                authors: vec!["Gopal Menon".into()],
                journal: "StatPearls".into(),
                publication_date: Some("2026-01".into()),
                doi: None,
                pmcid: None,
            }
        );

        let empty = r#"<?xml version="1.0" ?><PubmedArticleSet></PubmedArticleSet>"#;
        assert!(parse_pubmed_articles(empty).unwrap().is_empty());
    }

    #[test]
    fn retry_delay_prefers_retry_after_over_backoff() {
        let ms = |retry_after, attempt| retry_delay(retry_after, attempt).as_millis();
        assert!((2000..2500).contains(&ms(Some(2), 1)));
        assert!((1000..1500).contains(&ms(None, 1)));
        assert!((2000..2500).contains(&ms(None, 2)));
    }

    #[test]
    fn retry_after_accepts_seconds_or_an_http_date() {
        assert_eq!(retry_after_secs(" 30 "), Some(30));
        assert_eq!(retry_after_secs("Wed, 21 Oct 2015 07:28:00 GMT"), Some(0));
        let later = std::time::SystemTime::now() + std::time::Duration::from_secs(120);
        let secs = retry_after_secs(&httpdate::fmt_http_date(later)).unwrap();
        assert!((118..=120).contains(&secs));
        assert_eq!(retry_after_secs("soon"), None);
    }

    #[test]
    fn reranks_pubmed_by_date_with_undated_last() {
        let article = |pmid: &str, date: Option<&str>| PubmedArticle {
            pmid: pmid.into(),
            publication_date: date.map(Into::into),
            ..Default::default()
        };
        let articles = || {
            vec![
                article("a", Some("2020-05")),
                article("b", None),
                article("c", Some("2024-01-01")),
            ]
        };
        let order = |a: &[PubmedArticle]| a.iter().map(|a| a.pmid.clone()).collect::<Vec<_>>();
        let mut recency = articles();
        rerank_pubmed_articles(&mut recency, "recency");
        assert_eq!(order(&recency), ["c", "a", "b"]);
        let mut historical = articles();
        rerank_pubmed_articles(&mut historical, "historical");
        assert_eq!(order(&historical), ["a", "c", "b"]);
        let mut popular = articles();
        rerank_pubmed_articles(&mut popular, "popular");
        assert_eq!(order(&popular), ["a", "b", "c"]);
    }

    #[test]
    fn paper_pdf_url_drops_the_version_and_keeps_legacy_id_slashes() {
        assert_eq!(
            super::paper_pdf_url("2401.12345v2"),
            "https://export.arxiv.org/pdf/2401.12345"
        );
        assert_eq!(
            super::paper_pdf_url("hep-th/9901001"),
            "https://export.arxiv.org/pdf/hep-th/9901001"
        );
    }

    #[test]
    fn paper_discovery_url_encodes_strategy_and_controls() {
        let url = paper_discovery_url(
            "https://api.alphaxiv.org",
            "keyword",
            "attention & memory",
            PaperDiscoveryOptions {
                published_after: Some("2024-01-01"),
                published_before: Some("2025-12-31"),
                prioritize: "historical",
            },
        )
        .expect("valid discovery URL");
        let params = url
            .query_pairs()
            .collect::<std::collections::HashMap<_, _>>();

        assert_eq!(url.path(), "/search/v2/paper/discover/keyword");
        assert_eq!(
            params.get("q").map(|value| value.as_ref()),
            Some("attention & memory")
        );
        assert_eq!(
            params.get("publishedAfter").map(|value| value.as_ref()),
            Some("2024-01-01")
        );
        assert_eq!(
            params.get("publishedBefore").map(|value| value.as_ref()),
            Some("2025-12-31")
        );
        assert_eq!(
            params.get("prioritize").map(|value| value.as_ref()),
            Some("historical")
        );
    }

    #[test]
    fn openalex_discovery_url_encodes_source_dates_and_priority() {
        let url = openalex_discovery_url(
            "https://api.openalex.org",
            "protein folding & agents",
            Some("dev@example.org"),
            OpenAlexDiscoveryOptions {
                limit: 15,
                published_after: Some("2024-01-01"),
                published_before: Some("2026-01-31"),
                prioritize: "popular",
                source_filter: Some(BIORXIV_SOURCE_ID),
            },
        )
        .expect("valid OpenAlex URL");
        let params = url
            .query_pairs()
            .collect::<std::collections::HashMap<_, _>>();

        assert_eq!(
            params.get("search").map(|value| value.as_ref()),
            Some("protein folding & agents")
        );
        assert_eq!(
            params.get("per_page").map(|value| value.as_ref()),
            Some("60")
        );
        assert_eq!(
            params.get("mailto").map(|value| value.as_ref()),
            Some("dev@example.org")
        );
        assert_eq!(params.get("sort"), None);
        assert_eq!(
            params.get("filter").map(|value| value.as_ref()),
            Some("primary_location.source.id:S4306402567,from_publication_date:2024-01-01,to_publication_date:2026-01-31")
        );
    }

    #[test]
    fn openalex_discovery_respects_current_page_limit() {
        let url = openalex_discovery_url(
            "https://api.openalex.org",
            "science",
            None,
            OpenAlexDiscoveryOptions {
                limit: u32::MAX,
                published_after: None,
                published_before: None,
                prioritize: "recency",
                source_filter: None,
            },
        )
        .unwrap();
        assert_eq!(
            url.query_pairs()
                .find(|(key, _)| key == "per_page")
                .unwrap()
                .1,
            "100"
        );
        assert!(!url.as_str().contains("api_key"));
        assert!(!url.as_str().contains("mailto"));
    }

    #[test]
    fn reranks_only_the_relevant_openalex_result_pool() {
        let json = r#"[
            {"title":"middle","publication_date":"2020-01-01","cited_by_count":5},
            {"title":"new","publication_date":"2025-01-01","cited_by_count":1},
            {"title":"old","publication_date":"2010-01-01","cited_by_count":20},
            {"title":"unknown","publication_date":null,"cited_by_count":2}
        ]"#;
        let works = || serde_json::from_str::<Vec<OpenAlexWork>>(json).expect("valid works");

        let mut recency = works();
        rerank_openalex_works(&mut recency, "recency");
        assert_eq!(recency[0].title.as_deref(), Some("new"));

        let mut historical = works();
        rerank_openalex_works(&mut historical, "historical");
        assert_eq!(historical[0].title.as_deref(), Some("old"));
        assert_eq!(historical[3].title.as_deref(), Some("unknown"));

        let mut popular = works();
        rerank_openalex_works(&mut popular, "popular");
        assert_eq!(popular[0].title.as_deref(), Some("old"));
    }

    #[test]
    fn openresearch_client_contains_only_account_and_compute_paths() {
        let source = include_str!("client.rs");
        let production = source
            .split("#[cfg(test)]")
            .next()
            .expect("client source has a production section");
        for forbidden in ["\"/projects", "\"/experiments", "\"/runs", "\"/skills"] {
            assert!(
                !production.contains(forbidden),
                "research-state endpoint remains in client.rs: {forbidden}"
            );
        }
        for retained in [
            "\"/orgs\"",
            "\"/compute/catalog",
            "\"/sandboxes",
            "\"/ssh-keys",
        ] {
            assert!(
                production.contains(retained),
                "missing infrastructure endpoint: {retained}"
            );
        }
    }

    /// The GPU catalog wire format carries `disk` as a discriminated union and an
    /// optional `region`, plus `bandwidth*` fields the CLI ignores. Pin that we
    /// decode both disk shapes, treat a missing region as `None`, and tolerate the
    /// extra fields — this is exactly the drift that previously broke `orx compute`.
    #[test]
    fn deserializes_gpu_catalog_with_disk_union_and_optional_region() {
        let json = r#"{
            "offers": [
                {
                    "provider": "runpod",
                    "offerId": "a",
                    "gpu": "H100_SXM",
                    "gpuCount": 1,
                    "vcpus": 16,
                    "ramGb": 188,
                    "pricePerHour": 2.5,
                    "disk": { "sizable": true, "perGbHour": 0.0001 },
                    "bandwidthInPerGb": 0,
                    "bandwidthOutPerGb": 0,
                    "region": "US_CA"
                },
                {
                    "provider": "lambda",
                    "offerId": "b",
                    "gpu": "A100_SXM_80GB",
                    "gpuCount": 8,
                    "vcpus": 124,
                    "ramGb": 1800,
                    "pricePerHour": 14.0,
                    "disk": { "sizable": false, "includedGb": 1024 },
                    "bandwidthInPerGb": 0,
                    "bandwidthOutPerGb": 0
                }
            ]
        }"#;

        let parsed: ListCatalog = serde_json::from_str(json).expect("should deserialize");
        assert_eq!(parsed.offers.len(), 2);

        let sizable = &parsed.offers[0];
        assert_eq!(sizable.region.as_deref(), Some("US_CA"));
        assert!(sizable.disk.sizable);
        assert_eq!(sizable.disk.per_gb_hour, Some(0.0001));
        assert_eq!(sizable.disk.included_gb, None);

        let fixed = &parsed.offers[1];
        // `region` absent on the wire must decode to `None`.
        assert_eq!(fixed.region, None);
        assert!(!fixed.disk.sizable);
        assert_eq!(fixed.disk.included_gb, Some(1024.0));
        assert_eq!(fixed.disk.per_gb_hour, None);
    }

    /// CPU offers share the same `disk` union; pin that the CPU catalog decodes too.
    #[test]
    fn deserializes_cpu_catalog_with_disk_union() {
        let json = r#"{
            "offers": [
                {
                    "provider": "runpod",
                    "offerId": "c",
                    "cpuFlavor": "cpu5c",
                    "vcpus": 4,
                    "ramGb": 16,
                    "pricePerHour": 0.1,
                    "disk": { "sizable": true, "perGbHour": 0.0001 }
                }
            ]
        }"#;

        let parsed: ListCpuCatalog = serde_json::from_str(json).expect("should deserialize");
        assert_eq!(parsed.offers.len(), 1);
        assert!(parsed.offers[0].disk.sizable);
        assert_eq!(parsed.offers[0].disk.per_gb_hour, Some(0.0001));
    }

    /// The standalone GPU sandbox target mirrors the run target's wire shape.
    #[test]
    fn serializes_sandbox_target_new() {
        let target = SandboxTarget::New {
            gpu: "H100_SXM".into(),
            gpu_count: 2,
            disk_gb: 100,
            provider: Some("vast".into()),
        };
        assert_eq!(
            serde_json::to_value(&target).unwrap(),
            json!({"type": "new", "gpu": "H100_SXM", "gpuCount": 2, "diskGb": 100, "provider": "vast"}),
        );
    }

    /// Omitting the provider must drop the key entirely — that's what lets the
    /// server pick the cheapest offer across providers for `instance create`.
    #[test]
    fn serializes_sandbox_target_new_without_provider() {
        let target = SandboxTarget::New {
            gpu: "H100_SXM".into(),
            gpu_count: 1,
            disk_gb: 100,
            provider: None,
        };
        let value = serde_json::to_value(&target).unwrap();
        assert_eq!(
            value,
            json!({"type": "new", "gpu": "H100_SXM", "gpuCount": 1, "diskGb": 100}),
        );
        assert!(value.get("provider").is_none());
    }

    /// The CPU sandbox target uses the `new-cpu` discriminant and camelCase keys.
    #[test]
    fn serializes_sandbox_target_new_cpu() {
        let target = SandboxTarget::NewCpu {
            cpu_flavor: "cpu5g".into(),
            vcpu_count: 8,
        };
        assert_eq!(
            serde_json::to_value(&target).unwrap(),
            json!({"type": "new-cpu", "cpuFlavor": "cpu5g", "vcpuCount": 8}),
        );
    }

    /// The create-sandbox body sends `organizationId` and never a `projectId`
    /// (the server rejects a project-scoped `new`/`new-cpu`).
    #[test]
    fn serializes_create_sandbox_body_without_project() {
        let body = CreateSandboxBody {
            organization_id: "org_123".into(),
            target: SandboxTarget::NewCpu {
                cpu_flavor: "cpu5c".into(),
                vcpu_count: 2,
            },
        };
        let value = serde_json::to_value(&body).unwrap();
        assert_eq!(value.get("organizationId"), Some(&json!("org_123")));
        assert!(value.get("projectId").is_none());
    }

    /// `POST /sandboxes` returns a freshly-provisioning box: ssh fields are still
    /// `null` while the GPU/provider/price fields are already populated from the
    /// offer. Pin that we decode that shape (camelCase keys, nulls → `None`).
    #[test]
    fn deserializes_sandbox_envelope_while_provisioning() {
        let json = r#"{
            "sandbox": {
                "id": "sb_1",
                "organizationId": "org_1",
                "projectId": null,
                "sshHostname": null,
                "sshPort": null,
                "sshUsername": null,
                "status": "provisioning",
                "machineType": "persistent",
                "createdBy": "user_1",
                "updatedAt": "2026-06-18T00:00:00Z",
                "provisionWarnings": null,
                "providerName": "runpod",
                "providerInstanceId": null,
                "pricePerHour": 2.5,
                "gpu": "H100_SXM",
                "gpuCount": 1,
                "vcpuCount": null
            }
        }"#;

        let parsed: SandboxEnvelope = serde_json::from_str(json).expect("should deserialize");
        let sb = parsed.sandbox;
        assert_eq!(sb.id, "sb_1");
        assert_eq!(sb.status, "provisioning");
        assert_eq!(sb.project_id, None);
        assert_eq!(sb.ssh_hostname, None);
        assert_eq!(sb.provider_name.as_deref(), Some("runpod"));
        assert_eq!(sb.gpu.as_deref(), Some("H100_SXM"));
        assert_eq!(sb.gpu_count, Some(1));
        assert_eq!(sb.vcpu_count, None);
        assert_eq!(sb.price_per_hour, Some(2.5));
    }

    /// `GET /sandboxes/{id}` on an online box: ssh fields populated — this is
    /// the shape the openresearch backend's provisioning wait consumes. Extra
    /// keys (the list endpoint adds `connections`) must be tolerated.
    #[test]
    fn deserializes_sandbox_envelope_when_online() {
        let json = r#"{
            "sandbox": {
                "id": "sb_1",
                "organizationId": "org_1",
                "projectId": null,
                "sshHostname": "203.0.113.7",
                "sshPort": 22022,
                "sshUsername": "root",
                "status": "online",
                "machineType": "persistent",
                "createdBy": "user_1",
                "updatedAt": "2026-06-18T00:00:00Z",
                "provisionWarnings": null,
                "providerName": "runpod",
                "providerInstanceId": "pod-abc",
                "pricePerHour": 2.5,
                "gpu": "H100_SXM",
                "gpuCount": 1,
                "vcpuCount": null,
                "connections": []
            }
        }"#;

        let parsed: SandboxEnvelope = serde_json::from_str(json).expect("should deserialize");
        let sb = parsed.sandbox;
        assert_eq!(sb.status, "online");
        assert_eq!(sb.ssh_hostname.as_deref(), Some("203.0.113.7"));
        assert_eq!(sb.ssh_port, Some(22022));
        assert_eq!(sb.ssh_username.as_deref(), Some("root"));
    }

    #[test]
    fn deserializes_retained_sandbox_failure() {
        let json = r#"{
            "sandbox": {
                "id": "sb_1",
                "organizationId": "org_1",
                "projectId": null,
                "sshHostname": null,
                "sshPort": null,
                "sshUsername": null,
                "status": "failed",
                "machineType": "persistent",
                "createdBy": "user_1",
                "updatedAt": "2026-06-18T00:05:00Z",
                "provisionWarnings": null,
                "failureCode": "capacity_unavailable",
                "failureMessage": "No capacity is available.",
                "failedAt": "2026-06-18T00:05:00Z",
                "providerName": "runpod",
                "providerInstanceId": null,
                "pricePerHour": 2.5,
                "gpu": "RTX_4090",
                "gpuCount": 2,
                "vcpuCount": null
            }
        }"#;

        let sandbox = serde_json::from_str::<SandboxEnvelope>(json)
            .expect("failed sandbox should deserialize")
            .sandbox;
        assert_eq!(sandbox.status, "failed");
        assert_eq!(
            sandbox.failure_code.as_deref(),
            Some("capacity_unavailable")
        );
        assert_eq!(
            sandbox.failure_message.as_deref(),
            Some("No capacity is available.")
        );
        assert_eq!(sandbox.failed_at.as_deref(), Some("2026-06-18T00:05:00Z"));
    }

    /// The inverted index maps token → positions; reconstruction must restore the
    /// original word order, and a missing index yields an empty string.
    #[test]
    fn reconstructs_openalex_abstract() {
        let work: OpenAlexWork = serde_json::from_str(
            r#"{ "abstract_inverted_index": { "Deep": [0], "learning": [1], "works": [2] } }"#,
        )
        .expect("should deserialize");
        assert_eq!(work.abstract_text(), "Deep learning works");
        assert_eq!(reconstruct_abstract(&None), "");
    }

    /// A DOI (bare, `doi:`-prefixed, or a `doi.org` URL) becomes the `doi:` form
    /// with slashes kept literal; anything else resolves to a bare `W…` work id.
    #[test]
    fn openalex_selector_routes_doi_vs_work_id() {
        assert_eq!(
            openalex_selector("10.1038/nature14539"),
            "doi:10.1038/nature14539"
        );
        assert_eq!(openalex_selector("doi:10.1038/x"), "doi:10.1038/x");
        assert_eq!(
            openalex_selector("https://doi.org/10.1101/2020.09.09.20191205"),
            "doi:10.1101/2020.09.09.20191205"
        );
        assert_eq!(openalex_selector("W2919115771"), "W2919115771");
        assert_eq!(
            openalex_selector("https://openalex.org/W2919115771"),
            "W2919115771"
        );
        for url in [
            "https://openalex.org/W2919115771/",
            "https://openalex.org/W2919115771?foo=bar",
            "https://openalex.org/W2919115771/#abstract",
        ] {
            assert_eq!(openalex_selector(url), "W2919115771", "{url}");
        }
    }

    /// An OpenAlex `/works` row (id + doi as URLs, citations, inverted-index
    /// abstract, plus unselected extra fields) maps to a `LitHit`: DOI preferred
    /// as the routing id, `citations` set, `votes`/`snippets` empty.
    #[test]
    fn maps_openalex_work_to_lit_hit() {
        let work: OpenAlexWork = serde_json::from_str(
            r#"{
                "id": "https://openalex.org/W2919115771",
                "doi": "https://doi.org/10.1038/nature14539",
                "title": "Deep learning",
                "publication_date": "2015-05-26",
                "cited_by_count": 82932,
                "abstract_inverted_index": { "A": [0], "review.": [1] },
                "authorships": [{ "author": { "display_name": "Yann LeCun" } }],
                "some_unknown_field": true
            }"#,
        )
        .expect("should deserialize");

        assert_eq!(work.author_names(), vec!["Yann LeCun".to_string()]);
        assert_eq!(work.work_id().as_deref(), Some("W2919115771"));

        let hit = work.into_lit_hit(false);
        assert_eq!(hit.source, "openalex");
        assert_eq!(hit.id, "10.1038/nature14539");
        assert_eq!(hit.title, "Deep learning");
        assert_eq!(hit.abstract_, "A review.");
        assert_eq!(hit.citations, Some(82932));
        assert_eq!(hit.votes, None);
        assert!(hit.snippets.is_empty());
    }

    /// A bioRxiv-filtered OpenAlex hit routes through its `10.1101/…` DOI (so
    /// `orx paper` hits the richer bioRxiv fetch) and is labeled `biorxiv`.
    #[test]
    fn maps_biorxiv_filtered_hit_by_doi() {
        assert_eq!(BIORXIV_SOURCE_ID, "S4306402567");
        let work: OpenAlexWork = serde_json::from_str(
            r#"{
                "id": "https://openalex.org/W123",
                "doi": "https://doi.org/10.1101/2020.09.09.20191205",
                "title": "A preprint",
                "cited_by_count": 3
            }"#,
        )
        .expect("should deserialize");
        let hit = work.into_lit_hit(true);
        assert_eq!(hit.source, "biorxiv");
        assert_eq!(hit.id, "10.1101/2020.09.09.20191205");
        assert_eq!(hit.citations, Some(3));
    }

    /// An alphaXiv `PaperHit` maps to `LitHit` keeping `votes` and `snippets`;
    /// the JSON stays uniform, omitting the `None`/empty per-source fields.
    #[test]
    fn maps_paper_hit_and_serializes_uniform_json() {
        let ph: PaperHit = serde_json::from_str(
            r#"{
                "paperId": "2401.12345",
                "title": "A paper",
                "abstract": "Body.",
                "publicationDate": "2024-01-01T00:00:00Z",
                "votes": 7,
                "snippets": [{ "pageNumber": 2, "snippet": "hit" }]
            }"#,
        )
        .expect("should deserialize");

        let hit = LitHit::from(ph);
        assert_eq!(hit.source, "alphaxiv");
        assert_eq!(hit.id, "2401.12345");
        assert_eq!(hit.votes, Some(7));
        assert_eq!(hit.snippets.len(), 1);

        let value = serde_json::to_value(&hit).unwrap();
        assert_eq!(value.get("source"), Some(&json!("alphaxiv")));
        assert_eq!(value.get("votes"), Some(&json!(7)));
        // Per-source-only fields are omitted when empty.
        assert!(value.get("citations").is_none());

        // Non-arXiv ids returned by alphaXiv (custom slugs / federated preprints)
        // must not populate arxiv_id, arxiv.org oa_url, or venue="arXiv".
        for non_arxiv_id in [
            "2612.diffusion-transformer-kv-quantization",
            "psyarxiv:2u7h4",
            "socarxiv:wbfqd",
        ] {
            let ph = PaperHit {
                paper_id: non_arxiv_id.to_string(),
                title: "Non-arXiv".to_string(),
                abstract_: String::new(),
                publication_date: None,
                votes: 0,
                snippets: Vec::new(),
                authors: Vec::new(),
            };
            let hit = LitHit::from(ph);
            assert_eq!(hit.id, non_arxiv_id);
            assert_eq!(hit.arxiv_id, None);
            assert_eq!(hit.oa_url, None);
            assert_eq!(hit.venue.as_deref(), Some("alphaXiv"));
        }

        assert!(super::is_standard_arxiv_id("2401.12345"));
        assert!(super::is_standard_arxiv_id("2611.40368v2"));
        assert!(super::is_standard_arxiv_id("hep-th/9901001"));
        assert!(super::is_standard_arxiv_id("math.GT/0309136v1"));
        assert!(!super::is_standard_arxiv_id(
            "2612.diffusion-transformer-kv-quantization"
        ));
        assert!(!super::is_standard_arxiv_id("psyarxiv:2u7h4"));
        assert!(!super::is_standard_arxiv_id("socarxiv:wbfqd"));

        assert!(super::is_alphaxiv_exclusive_slug(
            "2612.diffusion-transformer-kv-quantization"
        ));
        assert!(super::is_alphaxiv_exclusive_slug(
            "2611.ai-thinking-style-job-competency"
        ));
        assert!(!super::is_alphaxiv_exclusive_slug("2401.12345"));
        assert!(!super::is_alphaxiv_exclusive_slug("hep-th/9901001"));
        assert!(!super::is_alphaxiv_exclusive_slug("psyarxiv:2u7h4"));
        assert!(!super::is_alphaxiv_exclusive_slug("socarxiv:wbfqd"));

        let openalex = LitHit {
            source: "openalex".to_string(),
            id: "10.1/x".to_string(),
            title: "T".to_string(),
            abstract_: String::new(),
            publication_date: None,
            votes: None,
            citations: Some(5),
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
            project_url: None,
            relevance_score: None,
            low_relevance: None,
        };
        let value = serde_json::to_value(&openalex).unwrap();
        assert_eq!(value.get("citations"), Some(&json!(5)));
        assert!(value.get("votes").is_none());
        assert!(value.get("snippets").is_none());
    }

    #[test]
    fn normalizes_pub_dates_and_parses_arxiv_atom_authors() {
        assert_eq!(
            super::normalize_pub_date(Some("2026-12-03T13:15:15.000Z".into())),
            Some("2026-12-03".into())
        );
        assert_eq!(
            super::normalize_pub_date(Some("2026/05/09".into())),
            Some("2026-05-09".into())
        );
        assert_eq!(
            super::normalize_pub_date(Some("2025".into())),
            Some("2025".into())
        );
        let (fy, fm, fd) = super::civil_from_days(super::today_epoch_days_utc() + 30);
        assert_eq!(
            super::normalize_pub_date(Some(format!("{fy:04}-{fm:02}-{fd:02}"))),
            None
        );
        let xml = r#"<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/2611.40368v1</id><author><name>Alice Zhang</name></author><author><name>Bob &amp; Carol</name></author></entry></feed>"#;
        let map = super::parse_arxiv_atom_authors(xml);
        assert_eq!(
            map.get("2611.40368").cloned(),
            Some(vec!["Alice Zhang".to_string(), "Bob & Carol".to_string()])
        );
    }

    /// The bioRxiv details API wraps versions in a `collection`; we take the last
    /// (latest) and tolerate the extra top-level `messages` block.
    #[test]
    fn parses_biorxiv_latest_version() {
        #[derive(serde::Deserialize)]
        struct DetailsResponse {
            #[serde(default)]
            collection: Vec<super::BiorxivDetail>,
        }
        let body: DetailsResponse = serde_json::from_str(
            r#"{
                "messages": [{ "status": "ok" }],
                "collection": [
                    { "doi": "10.1101/2020.09.09.20191205", "title": "T", "version": "1",
                      "authors": "A; B", "abstract": "old", "date": "2020-09-09",
                      "category": "cell_biology", "published": "NA" },
                    { "doi": "10.1101/2020.09.09.20191205", "title": "T", "version": "2",
                      "authors": "A; B", "abstract": "new", "date": "2020-09-15",
                      "category": "cell_biology", "published": "10.1000/j.x" }
                ]
            }"#,
        )
        .expect("should deserialize");
        let latest = body.collection.into_iter().last().expect("has a version");
        assert_eq!(latest.version, "2");
        assert_eq!(latest.abstract_, "new");
        assert_eq!(latest.published, "10.1000/j.x");
    }

    const LIMITED: &str = "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 0\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

    async fn serve_statuses(
        responses: &'static [&'static str],
    ) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for response in responses {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await.unwrap();
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });
        (url, server)
    }

    async fn loopback_public_get(url: &str) -> anyhow::Result<reqwest::Response> {
        let client = crate::net::loopback_client().build().unwrap();
        public_get(|| client.get(url), "Test", |e| anyhow::anyhow!("{e}")).await
    }

    #[tokio::test]
    async fn public_get_retries_a_rate_limit_then_succeeds() {
        let (url, server) = serve_statuses(&[
            LIMITED,
            "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
        ])
        .await;
        let res = loopback_public_get(&url).await.unwrap();
        assert_eq!(res.status(), 200);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn public_get_gives_up_after_persistent_rate_limits() {
        let (url, server) = serve_statuses(&[LIMITED, LIMITED, LIMITED]).await;
        let err = loopback_public_get(&url).await.unwrap_err().to_string();
        assert_eq!(
            err,
            "Test is rate-limiting requests (429 Too Many Requests); wait a minute before retrying"
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn public_get_fails_fast_when_the_wait_is_long() {
        let (url, server) = serve_statuses(&[
            "HTTP/1.1 429 Too Many Requests\r\nRetry-After: 60\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        ])
        .await;
        let err = loopback_public_get(&url).await.unwrap_err().to_string();
        assert_eq!(
            err,
            "Test is rate-limiting requests (429 Too Many Requests); retry in 60s"
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn transport_error_includes_the_source_chain() {
        let err = crate::net::loopback_client()
            .build()
            .expect("build loopback client")
            .get("http://127.0.0.1:1/unreachable")
            .send()
            .await
            .expect_err("connection to port 1 must fail");

        let mut cause = std::error::Error::source(&err).expect("transport error has a cause");
        while let Some(next) = std::error::Error::source(cause) {
            cause = next;
        }
        let deepest_cause = cause.to_string();
        assert!(!err.to_string().contains(&deepest_cause));

        let rendered = super::transport_error("https://api.example.test", err).to_string();

        assert!(
            rendered.starts_with("Could not reach alphaXiv at https://api.example.test: "),
            "prefix preserved: {rendered}"
        );
        assert!(
            rendered.contains(&deepest_cause),
            "deepest cause {deepest_cause:?} missing: {rendered}"
        );
    }

    /// Trickles `body` out in `parts` writes at `pace`; `Content-Length` is
    /// declared only when asked, so tests can cover undeclared lengths too.
    async fn serve_paced_body(
        body: &'static [u8],
        parts: usize,
        pace: std::time::Duration,
        declare_length: bool,
    ) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf).await.unwrap();
            let length = if declare_length {
                format!("Content-Length: {}\r\n", body.len())
            } else {
                String::new()
            };
            stream
                .write_all(
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\n{length}Connection: close\r\n\r\n"
                    )
                    .as_bytes(),
                )
                .await
                .unwrap();
            for part in body.chunks((body.len() / parts).max(1)) {
                tokio::time::sleep(pace).await;
                stream.write_all(part).await.unwrap();
            }
        });
        (url, server)
    }

    /// Sends the response head then holds the body open forever.
    async fn serve_stalled_body() -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf).await.unwrap();
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/pdf\r\nContent-Length: 10\r\n\r\n",
                )
                .await
                .unwrap();
            std::future::pending::<()>().await;
        });
        (url, server)
    }

    /// The PDF client's contract, shrunk to test scale: a read may take no
    /// longer than 500ms, however long the whole download runs.
    fn short_read_client() -> reqwest::Client {
        crate::net::loopback_client()
            .read_timeout(std::time::Duration::from_millis(500))
            .build()
            .unwrap()
    }

    #[tokio::test]
    async fn paper_pdf_download_finishes_a_slow_but_progressing_body() {
        static BODY: &[u8] = &[b'%'; 8];
        // The whole body takes ~1.2s — past a 500ms whole-request deadline —
        // but every part lands inside the per-read timeout (OR-468).
        let (url, server) =
            serve_paced_body(BODY, 4, std::time::Duration::from_millis(300), true).await;
        let res = short_read_client().get(&url).send().await.unwrap();
        let body = super::capped_body(res, 64, &url).await.unwrap();
        assert_eq!(body, BODY);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn paper_pdf_download_times_out_a_stalled_read() {
        let (url, server) = serve_stalled_body().await;
        let res = short_read_client().get(&url).send().await.unwrap();
        let err = super::capped_body(res, 64, &url)
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("was interrupted"), "{err}");
        assert!(err.contains(&url), "{err}");
        server.abort();
    }

    #[tokio::test]
    async fn paper_pdf_download_stops_past_the_size_cap() {
        static BODY: &[u8] = &[b'x'; 100];
        // No declared length: the cap has to bite mid-stream.
        let (url, server) = serve_paced_body(BODY, 1, std::time::Duration::ZERO, false).await;
        let res = short_read_client().get(&url).send().await.unwrap();
        let err = super::capped_body(res, 10, &url)
            .await
            .unwrap_err()
            .to_string();
        assert_eq!(err, format!("{url} is too large to download"));
        server.await.unwrap();
    }

    #[tokio::test]
    async fn discover_pubmed_returns_query_feedback() {
        if crate::test_support::run_isolated(
            "client::tests::discover_pubmed_returns_query_feedback",
            &[
                "HTTP_PROXY",
                "HTTPS_PROXY",
                "ALL_PROXY",
                "http_proxy",
                "https_proxy",
                "all_proxy",
            ],
        ) {
            return;
        }
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        std::env::set_var(
            "PUBMED_API_URL",
            format!("http://{}", listener.local_addr().unwrap()),
        );
        let server = tokio::spawn(async move {
            loop {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut buf = [0u8; 4096];
                let read = stream.read(&mut buf).await.unwrap();
                let request = String::from_utf8_lossy(&buf[..read]);
                let (kind, body) = if request.starts_with("GET /esearch") {
                    (
                        "json",
                        r#"{"esearchresult":{"idlist":["111"],"errorlist":{"phrasesnotfound":["zzqqxxyy"],"fieldsnotfound":[]},"warninglist":{"quotedphrasesnotfound":[],"phrasesignored":["the"]}}}"#,
                    )
                } else {
                    ("xml", "<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>111</PMID><Article><ArticleTitle>T</ArticleTitle></Article></MedlineCitation></PubmedArticle></PubmedArticleSet>")
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/{kind}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });

        let (hits, feedback) = super::discover_pubmed_with_feedback(
            "crispr[tiab] OR zzqqxxyy[tiab]",
            PubmedDiscoveryOptions {
                limit: 10,
                published_after: None,
                published_before: None,
                prioritize: "popular",
            },
        )
        .await
        .unwrap();

        server.abort();
        assert_eq!(hits.len(), 1);
        assert_eq!(
            feedback,
            [
                "PubMed phrases not found: zzqqxxyy",
                "PubMed phrases ignored: the"
            ]
        );
    }

    #[test]
    fn semanticscholar_url_encodes_fields_year_range_and_rerank_limit() {
        let url = super::semanticscholar_discovery_url(
            "https://api.semanticscholar.org/graph/v1",
            "diffusion policy",
            super::SemanticScholarDiscoveryOptions {
                limit: 8,
                published_after: Some("2023-01-01"),
                published_before: Some("2025-12-31"),
                prioritize: "popular",
            },
        )
        .expect("valid S2 URL");
        let params: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(url.path(), "/graph/v1/paper/search");
        assert_eq!(params["query"], "diffusion policy");
        assert_eq!(params["limit"], "50");
        assert_eq!(params["year"], "2023-2025");
        assert!(params["fields"].contains("tldr"));
        assert!(params["fields"].contains("externalIds"));
    }

    #[test]
    fn semanticscholar_deserializes_filters_and_reranks() {
        let raw = json!({
            "data": [
                {
                    "paperId": "s2-1",
                    "title": "Older Classic",
                    "abstract": "Abs 1",
                    "publicationDate": "2021-05-01",
                    "year": 2021,
                    "citationCount": 200,
                    "externalIds": { "DOI": "10.1000/old" },
                    "tldr": { "text": "Classic summary" }
                },
                {
                    "paperId": "s2-2",
                    "title": "Newer Hit",
                    "abstract": "Abs 2",
                    "publicationDate": "2024-06-15",
                    "year": 2024,
                    "citationCount": 42,
                    "externalIds": { "ArXiv": "2406.00001v2", "DOI": "https://doi.org/10.48550/arXiv.2406.00001" },
                    "tldr": { "text": "Newer summary" }
                },
                {
                    "paperId": "s2-3",
                    "title": "Latest Low Cites",
                    "abstract": "Abs 3",
                    "publicationDate": "2024-09-01",
                    "year": 2024,
                    "citationCount": 5,
                    "externalIds": null,
                    "tldr": null
                }
            ]
        });
        #[derive(serde::Deserialize)]
        struct Resp {
            data: Vec<super::S2SearchPaper>,
        }
        let parsed: Resp = serde_json::from_value(raw).unwrap();
        let hits = super::finalize_s2_papers(
            parsed.data,
            super::SemanticScholarDiscoveryOptions {
                limit: 5,
                published_after: Some("2024-01-01"),
                published_before: None,
                prioritize: "popular",
            },
        );
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].source, "semanticscholar");
        assert_eq!(hits[0].id, "2406.00001");
        assert_eq!(hits[0].arxiv_id.as_deref(), Some("2406.00001"));
        assert_eq!(hits[0].doi.as_deref(), Some("10.48550/arXiv.2406.00001"));
        assert_eq!(hits[0].tldr.as_deref(), Some("Newer summary"));
        assert_eq!(hits[0].citations, Some(42));
        assert_eq!(hits[1].id, "s2-3");
    }

    #[test]
    fn huggingface_deserializes_normalizes_github_and_reranks() {
        let url = super::huggingface_discovery_url("https://huggingface.co", "longformer")
            .expect("valid HF URL");
        assert_eq!(url.path(), "/api/papers/search");
        assert_eq!(
            url.query_pairs().collect::<Vec<_>>(),
            vec![("q".into(), "longformer".into())]
        );

        let raw = json!([
            {
                "paper": {
                    "id": "2004.05150",
                    "title": "",
                    "summary": "",
                    "publishedAt": "2020-04-10T17:54:09.000Z",
                    "upvotes": 4,
                    "ai_summary": "Linear attention for long documents.",
                    "githubRepo": "allenai/longformer"
                },
                "title": "Longformer",
                "summary": "Transformer-based models..."
            },
            {
                "paper": {
                    "id": "2405.12345v1",
                    "title": "FlashAttention-3",
                    "summary": "Fast attention on Hopper GPUs.",
                    "publishedAt": "2024-07-11T00:00:00.000Z",
                    "upvotes": 120,
                    "ai_summary": "Faster attention.",
                    "githubRepo": "https://github.com/Dao-AILab/flash-attention"
                }
            }
        ]);
        let items: Vec<super::HfPaperSearchItem> = serde_json::from_value(raw).unwrap();
        let hits = super::finalize_hf_items(
            items,
            super::HuggingFaceDiscoveryOptions {
                limit: 10,
                published_after: None,
                published_before: None,
                prioritize: "popular",
            },
        );
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].source, "huggingface");
        assert_eq!(hits[0].id, "2405.12345v1");
        assert_eq!(hits[0].arxiv_id.as_deref(), Some("2405.12345"));
        assert_eq!(hits[0].votes, Some(120));
        assert_eq!(hits[0].publication_date.as_deref(), Some("2024-07-11"));
        assert_eq!(
            hits[0].github_repo.as_deref(),
            Some("https://github.com/Dao-AILab/flash-attention")
        );

        assert_eq!(hits[1].title, "Longformer");
        assert_eq!(hits[1].abstract_, "Transformer-based models...");
        assert_eq!(
            hits[1].github_repo.as_deref(),
            Some("https://github.com/allenai/longformer")
        );
        assert_eq!(
            hits[1].tldr.as_deref(),
            Some("Linear attention for long documents.")
        );
    }

    #[test]
    fn europepmc_url_and_oa_mapping() {
        let url = super::europepmc_discovery_url(
            "https://www.ebi.ac.uk/europepmc/webservices/rest",
            "crispr",
            super::LitDiscoveryOptions {
                limit: 8,
                published_after: Some("2024-01-01"),
                published_before: None,
                prioritize: "popular",
            },
        )
        .unwrap();
        let params: std::collections::HashMap<_, _> = url.query_pairs().into_owned().collect();
        assert_eq!(params["format"], "json");
        assert_eq!(params["resultType"], "core");
        assert_eq!(params["pageSize"], "40");
        assert!(params["query"].contains("FIRST_PDATE:[2024-01-01 TO 3000-12-31]"));

        let paper: super::EuropePmcPaper = serde_json::from_value(json!({
            "id": "38901234",
            "pmid": "38901234",
            "pmcid": "PMC10123456",
            "doi": "10.1016/j.cell.2024.01.001",
            "title": "A <i>novel</i> approach",
            "abstractText": "<p>Abstract text.</p>",
            "firstPublicationDate": "2024-01-15",
            "citedByCount": 42,
            "fullTextUrlList": {
                "fullTextUrl": [
                    { "availabilityCode": "OA", "documentStyle": "pdf", "url": "https://europepmc.org/articles/PMC10123456?pdf=render" }
                ]
            }
        }))
        .unwrap();
        let hit = paper.into_lit_hit();
        assert_eq!(hit.source, "europepmc");
        assert_eq!(hit.id, "PMC10123456");
        assert_eq!(hit.title, "A novel approach");
        assert_eq!(hit.abstract_, "Abstract text.");
        assert_eq!(hit.citations, Some(42));
        assert_eq!(
            hit.oa_url.as_deref(),
            Some("https://europepmc.org/articles/PMC10123456?pdf=render")
        );
    }

    #[test]
    fn dblp_parses_single_or_array_fields_and_filters_dates() {
        let raw = json!({
            "result": {
                "hits": {
                    "hit": [
                        {
                            "info": {
                                "title": "Attention Is All You Need.",
                                "venue": "NIPS",
                                "type": "Conference and Workshop Papers",
                                "year": "2017",
                                "doi": "10.5555/3295222.3295349",
                                "ee": "https://proceedings.neurips.cc/paper/2017/hash/3f5ee243.html",
                                "url": "https://dblp.org/rec/conf/nips/VaswaniSPUJGKP17",
                                "authors": { "author": { "text": "Ashish Vaswani" } }
                            }
                        },
                        {
                            "info": {
                                "title": "Newer Transformer Work.",
                                "venue": ["ICLR", "Workshop"],
                                "type": "Conference and Workshop Papers",
                                "year": "2024",
                                "ee": ["https://openreview.net/pdf?id=abc"],
                                "url": "https://dblp.org/rec/conf/iclr/New24",
                                "authors": { "author": [{ "text": "Alice" }, { "text": "Bob" }] }
                            }
                        }
                    ]
                }
            }
        })
        .to_string();

        let hits = super::parse_dblp_hits(
            &raw,
            super::LitDiscoveryOptions {
                limit: 10,
                published_after: Some("2020-01-01"),
                published_before: None,
                prioritize: "recency",
            },
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].source, "dblp");
        assert_eq!(hits[0].title, "Newer Transformer Work");
        assert_eq!(hits[0].publication_date.as_deref(), Some("2024"));
        assert_eq!(
            hits[0].oa_url.as_deref(),
            Some("https://openreview.net/pdf?id=abc")
        );
        assert!(hits[0].abstract_.contains("ICLR, Workshop"));
    }

    #[test]
    fn crossref_core_and_unpaywall_map_fields_correctly() {
        let cr_url = super::crossref_discovery_url(
            "https://api.crossref.org",
            "transformer",
            Some("orx@example.com"),
            super::LitDiscoveryOptions {
                limit: 5,
                published_after: Some("2023-01-01"),
                published_before: None,
                prioritize: "default",
            },
        )
        .unwrap();
        let cr_params: std::collections::HashMap<_, _> =
            cr_url.query_pairs().into_owned().collect();
        assert_eq!(cr_params["query.bibliographic"], "transformer");
        assert_eq!(cr_params["mailto"], "orx@example.com");
        assert!(cr_params["filter"].contains("type:journal-article"));
        assert!(cr_params["filter"].contains("type:proceedings-article"));
        assert!(cr_params["filter"].contains("type:posted-content"));
        assert!(cr_params["filter"].contains("from-pub-date:2023-01-01"));

        let cr: super::CrossrefWork = serde_json::from_value(json!({
            "DOI": "10.1000/xyz",
            "type": "journal-article",
            "title": ["Crossref Paper"],
            "abstract": "<jats:p>JATS abstract.</jats:p>",
            "container-title": ["Journal of Testing"],
            "is-referenced-by-count": 19,
            "published": { "date-parts": [[2024, 3, 5]] },
            "link": [{ "URL": "https://example.org/paper.pdf", "content-type": "application/pdf" }]
        }))
        .unwrap();
        assert!(super::is_acceptable_crossref_work(&cr, "crossref"));
        let cr_hit = cr.into_lit_hit();
        assert_eq!(cr_hit.source, "crossref");
        assert_eq!(cr_hit.abstract_, "JATS abstract.");
        assert_eq!(cr_hit.venue.as_deref(), Some("Journal of Testing"));
        assert_eq!(cr_hit.publication_date.as_deref(), Some("2024-03-05"));
        assert_eq!(
            cr_hit.oa_url.as_deref(),
            Some("https://example.org/paper.pdf")
        );

        let cr_encoded_html: super::CrossrefWork = serde_json::from_value(json!({
            "DOI": "10.2139/ssrn.6892740",
            "type": "posted-content",
            "title": ["Harness Alignment and Harness Drift"],
            "abstract": "&lt;div class=\"abs\"&gt;We study agent harness alignment.&lt;br/&gt;Second sentence.&lt;/div&gt;",
            "author": [{ "given": "Jane", "family": "Doe" }],
            "published": { "date-parts": [[2026, 8, 10]] }
        }))
        .unwrap();
        assert!(super::is_acceptable_crossref_work(
            &cr_encoded_html,
            "harness"
        ));
        let ssrn_hit = cr_encoded_html.into_lit_hit();
        assert_eq!(
            ssrn_hit.abstract_,
            "We study agent harness alignment. Second sentence."
        );

        let cr_glued = super::clean_markup_text(
            "This limits asreasoning bottleneckfrom lan-guage models and coresubsystems.",
        );
        assert_eq!(
            cr_glued,
            "This limits as reasoning bottleneck from language models and core subsystems."
        );

        let cr_oed: super::CrossrefWork = serde_json::from_value(json!({
            "DOI": "10.1093/oed/1283341848",
            "type": "reference-entry",
            "title": ["harness-cask, n."]
        }))
        .unwrap();
        assert!(!super::is_acceptable_crossref_work(&cr_oed, "harness"));

        let cr_dog: super::CrossrefWork = serde_json::from_value(json!({
            "DOI": "10.55277/researchhub.x9ukvx48",
            "type": "posted-content",
            "title": ["Dog Harness with No Pull Dog Harness Design"],
            "abstract": "Buy our reflective LED dog harness for walks."
        }))
        .unwrap();
        assert!(!super::is_acceptable_crossref_work(&cr_dog, "harness"));

        let (fy, fm, fd) = super::civil_from_days(super::today_epoch_days_utc() + 30);
        let cr_unrelated: super::CrossrefWork = serde_json::from_value(json!({
            "DOI": "10.1111/nicc.70813",
            "type": "journal-article",
            "title": ["From Moral Injury to Moral Repair"],
            "abstract": "A clinical nursing commentary with future date.",
            "published": { "date-parts": [[fy, fm, fd]] }
        }))
        .unwrap();
        assert!(!super::is_acceptable_crossref_work(
            &cr_unrelated,
            "harness"
        ));
        assert_eq!(cr_unrelated.publication_date(), None);

        let cr_sparse: super::CrossrefWork = serde_json::from_value(json!({
            "DOI": "10.1000/sparse",
            "title": null,
            "published": { "date-parts": [[2025, null]] },
            "link": null,
            "author": null
        }))
        .unwrap();
        assert_eq!(cr_sparse.publication_date().as_deref(), Some("2025"));

        let cr_bad_doi: super::CrossrefWork = serde_json::from_value(json!({
            "DOI": "",
            "type": "journal-article",
            "title": ["Transformer Architecture"],
            "abstract": "We study transformer architecture.",
            "is-referenced-by-count": 5
        }))
        .unwrap();
        assert!(!super::is_acceptable_crossref_work(
            &cr_bad_doi,
            "transformer"
        ));

        let cr_single_token_venue: super::CrossrefWork = serde_json::from_value(json!({
            "DOI": "10.1000/venue-only",
            "type": "journal-article",
            "title": ["Cell Division Kinetics"],
            "abstract": "Mitosis in yeast cells.",
            "container-title": ["Journal of Mathematical Model"],
            "is-referenced-by-count": 10
        }))
        .unwrap();
        assert!(!super::is_acceptable_crossref_work(
            &cr_single_token_venue,
            "large language model"
        ));

        let cr_cjk_unrelated: super::CrossrefWork = serde_json::from_value(json!({
            "DOI": "10.37155/2717-5170-0507-27",
            "type": "journal-article",
            "title": ["基于MediaPipe手势控制计算机音量设计"],
            "author": [{ "name": "李四" }],
            "is-referenced-by-count": 1
        }))
        .unwrap();
        assert!(!super::is_acceptable_crossref_work(
            &cr_cjk_unrelated,
            "量子计算"
        ));

        let cr_cjk_related: super::CrossrefWork = serde_json::from_value(json!({
            "DOI": "10.1360/tb-2024-0376",
            "type": "journal-article",
            "title": ["生物大分子的量子计算模拟：并行量子计算的初步探索"],
            "author": [{ "name": "张三" }],
            "is-referenced-by-count": 1
        }))
        .unwrap();
        assert!(super::is_acceptable_crossref_work(
            &cr_cjk_related,
            "量子计算"
        ));

        let cr_links: super::CrossrefWork = serde_json::from_value(json!({
            "DOI": "10.1000/links",
            "type": "journal-article",
            "title": ["PDF Link Priority"],
            "link": [
                { "URL": "https://crawler.example.org/sim.pdf", "content-type": "application/pdf", "intended-application": "similarity-checking" },
                { "URL": "https://api.example.org/tdm.pdf", "content-type": "application/pdf", "intended-application": "text-mining" },
                { "URL": "https://reader.example.org/paper.pdf", "content-type": "application/pdf", "intended-application": "unspecified" }
            ]
        }))
        .unwrap();
        assert_eq!(
            cr_links.pdf_url().as_deref(),
            Some("https://reader.example.org/paper.pdf")
        );

        let core_works: Vec<super::CoreWork> = serde_json::from_value(json!([
            {
                "id": 452574,
                "doi": "https://doi.org/10.1049/cp:20080212",
                "title": "CORE &amp; Paper $x < y$",
                "abstract": "<p>CORE &#39;abstract&#39; &amp; more</p>",
                "publishedDate": "2024-04-07T01:00:00+01:00",
                "citationCount": 7,
                "documentType": "research",
                "downloadUrl": "https://core.ac.uk/download/pdf/452574.pdf"
            },
            {
                "id": 999001,
                "title": "All About The Vanderbilt Sitter Service",
                "abstract": "Listen to this podcast episode with host Jane Harness.",
                "documentType": "audio"
            },
            {
                "id": 999002,
                "title": "Weekly Podcast Show",
                "abstract": "In this podcast episode we discuss things."
            }
        ]))
        .unwrap();
        let core_hits = super::finalize_core_works(
            core_works,
            super::LitDiscoveryOptions {
                limit: 5,
                published_after: None,
                published_before: None,
                prioritize: "default",
            },
        );
        assert_eq!(core_hits.len(), 1);
        assert_eq!(core_hits[0].source, "core");
        assert_eq!(core_hits[0].id, "10.1049/cp:20080212");
        assert_eq!(core_hits[0].title, "CORE & Paper $x < y$");
        assert_eq!(core_hits[0].abstract_, "CORE 'abstract' & more");
        assert_eq!(
            core_hits[0].oa_url.as_deref(),
            Some("https://core.ac.uk/download/pdf/452574.pdf")
        );

        let upw: super::UnpaywallWork = serde_json::from_value(json!({
            "doi": "10.1038/nature12373",
            "title": "Unpaywall OA Paper",
            "published_date": "2013-07-31",
            "is_oa": true,
            "journal_name": "Nature",
            "best_oa_location": {
                "url_for_pdf": "https://pmc.ncbi.nlm.nih.gov/articles/PMC4221854/pdf",
                "url": "https://pmc.ncbi.nlm.nih.gov/articles/PMC4221854/"
            }
        }))
        .unwrap();
        let upw_hit = upw.into_lit_hit();
        assert_eq!(upw_hit.source, "unpaywall");
        assert_eq!(
            upw_hit.oa_url.as_deref(),
            Some("https://pmc.ncbi.nlm.nih.gov/articles/PMC4221854/pdf")
        );
    }

    #[test]
    fn openalex_extended_fields_and_snowball_urls_work() {
        let work: OpenAlexWork = serde_json::from_value(json!({
            "id": "https://openalex.org/W2919115771",
            "doi": "https://doi.org/10.1000/test",
            "title": "Agent Harness",
            "publication_date": "2025-02-01",
            "cited_by_count": 42,
            "authorships": [{ "author": { "display_name": "Alice Smith" } }],
            "primary_location": { "source": { "display_name": "ICLR" } },
            "topics": [{ "display_name": "Autonomous Agents" }],
            "referenced_works": ["https://openalex.org/W100", "https://openalex.org/W200"],
            "related_works": ["https://openalex.org/W300"]
        }))
        .unwrap();
        assert_eq!(work.related_ids(), vec!["W300"]);
        let hit = work.into_lit_hit(false);
        assert_eq!(hit.openalex_id.as_deref(), Some("W2919115771"));
        assert_eq!(hit.authors, vec!["Alice Smith"]);
        assert_eq!(hit.venue.as_deref(), Some("ICLR"));
        assert_eq!(hit.topics, vec!["Autonomous Agents"]);
        assert_eq!(hit.references, vec!["W100", "W200"]);

        let batch = super::openalex_batch_url(
            "https://api.openalex.org",
            &["W1".into(), "https://openalex.org/W2".into()],
            Some("orx@example.com"),
        )
        .unwrap();
        let params: std::collections::HashMap<_, _> = batch.query_pairs().into_owned().collect();
        assert_eq!(params["filter"], "openalex:W1|W2");
        assert!(params["select"].contains("referenced_works"));

        let cites =
            super::openalex_citations_url("https://api.openalex.org", "W2919115771", 10, None)
                .unwrap();
        let cite_params: std::collections::HashMap<_, _> =
            cites.query_pairs().into_owned().collect();
        assert_eq!(cite_params["filter"], "cites:W2919115771");
        assert_eq!(cite_params["sort"], "cited_by_count:desc");
    }

    #[tokio::test]
    async fn public_get_parses_iso8601_x_ratelimit_retry_after_and_fails_fast() {
        let future_unix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
            + 600;
        let (year, month, day, hour, min, sec) = {
            // Civil from Unix seconds for test header formatting.
            let z = (future_unix / 86_400) as i64 + 719_468;
            let era = z.div_euclid(146_097);
            let doe = (z - era * 146_097) as u64;
            let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
            let y = (yoe as i64) + era * 400;
            let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
            let mp = (5 * doy + 2) / 153;
            let d = doy - (153 * mp + 2) / 5 + 1;
            let m = if mp < 10 { mp + 3 } else { mp - 9 };
            let y = y + if m <= 2 { 1 } else { 0 };
            let rem = future_unix % 86_400;
            (y, m, d, rem / 3600, (rem % 3600) / 60, rem % 60)
        };
        let header_ts = format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}+0000");

        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream.read(&mut buf).await.unwrap();
            let resp = format!(
                "HTTP/1.1 429 Too Many Requests\r\nx-ratelimit-retry-after: {header_ts}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            stream.write_all(resp.as_bytes()).await.unwrap();
        });

        let err = loopback_public_get(&url).await.unwrap_err().to_string();
        server.await.unwrap();
        assert!(
            err.starts_with("Test is rate-limiting requests (429 Too Many Requests); retry in "),
            "unexpected error: {err}"
        );
        let secs: u64 = err
            .rsplit("retry in ")
            .next()
            .and_then(|s| s.strip_suffix('s'))
            .and_then(|s| s.parse().ok())
            .expect("retry seconds");
        assert!((590..=605).contains(&secs), "unexpected wait secs: {secs}");
    }

    #[tokio::test]
    async fn public_get_retries_transient_transport_drop_then_succeeds() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            // First connection: drop immediately before sending HTTP response.
            let (stream1, _) = listener.accept().await.unwrap();
            drop(stream1);
            // Second connection: return 200 OK.
            let (mut stream2, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 4096];
            let _ = stream2.read(&mut buf).await.unwrap();
            stream2
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await
                .unwrap();
        });

        let res = loopback_public_get(&url).await.unwrap();
        assert_eq!(res.status(), 200);
        assert_eq!(res.text().await.unwrap(), "ok");
        server.await.unwrap();
    }

    #[test]
    fn core_discovery_url_includes_trailing_slash() {
        let url = super::core_discovery_url(
            "https://api.core.ac.uk/v3",
            "RSI",
            super::LitDiscoveryOptions {
                limit: 8,
                published_after: None,
                published_before: None,
                prioritize: "recency",
            },
        )
        .unwrap();
        assert_eq!(url.path(), "/v3/search/works/");
    }

    #[test]
    fn semanticscholar_deserializes_null_fields_without_error() {
        let raw = json!({
            "data": [
                {
                    "paperId": "s2-null",
                    "title": "环境致衰污染物研究",
                    "abstract": null,
                    "publicationDate": null,
                    "year": 2024,
                    "citationCount": 3,
                    "authors": null,
                    "venue": null,
                    "fieldsOfStudy": null,
                    "externalIds": null,
                    "tldr": null
                }
            ]
        });
        #[derive(serde::Deserialize)]
        struct Resp {
            #[serde(default, deserialize_with = "super::deserialize_null_default")]
            data: Vec<super::S2SearchPaper>,
        }
        let parsed: Resp = serde_json::from_value(raw).unwrap();
        assert_eq!(parsed.data.len(), 1);
        let hit = parsed.data.into_iter().next().unwrap().into_lit_hit();
        assert_eq!(hit.id, "s2-null");
        assert_eq!(hit.title, "环境致衰污染物研究");
        assert!(hit.authors.is_empty());
        assert!(hit.topics.is_empty());
    }

    #[tokio::test]
    async fn semanticscholar_get_retries_rate_limit_under_serial_gate() {
        let (url, server) = serve_statuses(&[
            "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
            "HTTP/1.1 200 OK\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"data\":[]}",
        ])
        .await;
        let client = crate::net::loopback_client().build().unwrap();
        let res = super::semanticscholar_get_with(
            || client.get(&url),
            "https://api.semanticscholar.test/graph/v1",
            true,
        )
        .await
        .unwrap();
        assert_eq!(res.status(), 200);
        server.await.unwrap();
    }

    #[test]
    fn openalex_radar_url_is_compact_and_clamps_per_page() {
        let url = super::openalex_radar_url(
            "https://api.openalex.org",
            "coding agent harness",
            Some("test@example.com"),
            6,
            Some("2025-06-01"),
            None,
        )
        .unwrap();
        let pairs: std::collections::HashMap<String, String> =
            url.query_pairs().into_owned().collect();
        assert_eq!(pairs.get("per_page").map(String::as_str), Some("18"));
        let select = pairs.get("select").unwrap();
        assert!(!select.contains("referenced_works"));
        assert!(!select.contains("related_works"));
        assert!(!select.contains("authorships"));
        assert_eq!(
            pairs.get("filter").map(String::as_str),
            Some("from_publication_date:2025-06-01")
        );

        let small = super::openalex_radar_url("https://api.openalex.org", "q", None, 2, None, None)
            .unwrap();
        let small_pairs: std::collections::HashMap<String, String> =
            small.query_pairs().into_owned().collect();
        assert_eq!(small_pairs.get("per_page").map(String::as_str), Some("12"));

        let large =
            super::openalex_radar_url("https://api.openalex.org", "q", None, 20, None, None)
                .unwrap();
        let large_pairs: std::collections::HashMap<String, String> =
            large.query_pairs().into_owned().collect();
        assert_eq!(large_pairs.get("per_page").map(String::as_str), Some("24"));
    }

    #[test]
    fn openalex_radar_url_paged_sets_page_and_upper_bound() {
        let url = super::openalex_radar_url_paged(
            "https://api.openalex.org",
            "coding agent",
            None,
            10,
            Some("2025-01-01"),
            Some("2026-06-30"),
            None,
            2,
        )
        .unwrap();
        let pairs: std::collections::HashMap<String, String> =
            url.query_pairs().into_owned().collect();
        assert_eq!(pairs.get("page").map(String::as_str), Some("2"));
        assert_eq!(pairs.get("per_page").map(String::as_str), Some("24"));
        assert_eq!(
            pairs.get("filter").map(String::as_str),
            Some("from_publication_date:2025-01-01,to_publication_date:2026-06-30")
        );
    }

    #[tokio::test]
    async fn public_get_fast_fails_immediately_on_429() {
        let (url, server) = serve_statuses(&[LIMITED]).await;
        let client = crate::net::loopback_client().build().unwrap();
        let started = tokio::time::Instant::now();
        let err =
            super::public_get_fast(|| client.get(&url), "FastTest", |e| anyhow::anyhow!("{e}"))
                .await
                .unwrap_err()
                .to_string();
        assert!(started.elapsed() < std::time::Duration::from_millis(800));
        assert!(err.contains("429 Too Many Requests"));
        server.await.unwrap();
    }
}
