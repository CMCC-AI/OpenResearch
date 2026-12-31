//! Credential storage, XDG paths, and the default API URL.
//!
//! Credentials live at
//! `$XDG_CONFIG_HOME/mobilesci/credentials.json` (falling back to
//! `~/.config/mobilesci/credentials.json`), written owner-only (mode 0600).

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tokio::fs;

use crate::error::Result;

/// Base URL of the API. Reads `MOBILESCI_API_URL` (falling back to the legacy
/// `OPENRESEARCH_API_URL`). Returns an empty string when unconfigured so this
/// fork never contacts `api.openresearch.sh` by default.
pub fn default_api_url() -> String {
    std::env::var("MOBILESCI_API_URL")
        .or_else(|_| std::env::var("OPENRESEARCH_API_URL"))
        .map(|value| value.trim().trim_end_matches('/').to_string())
        .unwrap_or_default()
}

/// Base URL for the alphaXiv JSON API (full-text literature search). Unlike the
/// OpenResearch API these endpoints are public — no token — and live on a
/// different host. Override with `ALPHAXIV_API_URL`.
pub fn alphaxiv_api_url() -> String {
    std::env::var("ALPHAXIV_API_URL").unwrap_or_else(|_| "https://api.alphaxiv.org".to_string())
}

/// Base URL for the alphaXiv web app, which serves the per-paper `.md` routes
/// (`/overview/<id>.md` report, `/abs/<id>.md` full text). Default is the `www.`
/// host so we skip the apex→www 301. Override with `ALPHAXIV_WEB_URL`.
pub fn alphaxiv_web_url() -> String {
    std::env::var("ALPHAXIV_WEB_URL").unwrap_or_else(|_| "https://www.alphaxiv.org".to_string())
}

/// OpenAlex REST API for OpenAlex and bioRxiv discovery. Optional server-side
/// authentication uses `OPENALEX_API_KEY`; override the URL with `OPENALEX_API_URL`.
pub fn openalex_api_url() -> String {
    std::env::var("OPENALEX_API_URL").unwrap_or_else(|_| "https://api.openalex.org".to_string())
}

/// Base URL for the bioRxiv API (per-DOI preprint details). Public, no token.
/// Backs `orx paper <biorxiv-doi>`. Override with `BIORXIV_API_URL`.
pub fn biorxiv_api_url() -> String {
    std::env::var("BIORXIV_API_URL").unwrap_or_else(|_| "https://api.biorxiv.org".to_string())
}

/// Base URL of the Deep Literature web application. OpenResearch only uses its
/// public paper feed and links users into the full reading workspace; personal
/// notes and sessions remain owned by Deep Literature.
pub fn deep_literature_url() -> String {
    std::env::var("ORX_DEEP_LITERATURE_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:3000".to_string())
        .trim_end_matches('/')
        .to_string()
}

/// Browser-visible Deep Literature origin. This may differ from the server-side
/// URL when both applications run on an internal container network.
pub fn deep_literature_web_url() -> String {
    std::env::var("ORX_DEEP_LITERATURE_WEB_URL")
        .unwrap_or_else(|_| "http://localhost:3000".to_string())
        .trim_end_matches('/')
        .to_string()
}

fn non_empty_env_url(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| !v.is_empty())
}

/// Base URL for NCBI E-utilities (PubMed search and records). Public, no
/// token. Backs PubMed discovery and `orx paper <pmid>`. Override with
/// `PUBMED_API_URL`.
pub fn pubmed_api_url() -> String {
    non_empty_env_url("PUBMED_API_URL")
        .unwrap_or_else(|| "https://eutils.ncbi.nlm.nih.gov/entrez/eutils".to_string())
}

/// Contact address sent to NCBI as `email=` alongside `tool=orx`, which NCBI
/// asks E-utilities clients to include. Override with `NCBI_EMAIL`.
pub fn ncbi_email() -> String {
    std::env::var("NCBI_EMAIL").unwrap_or_else(|_| "orx@alphaxiv.org".to_string())
}

/// No default: OpenAlex has pooled keyless requests by `mailto`, so a shared
/// address would put every orx install on one daily budget.
pub fn openalex_mailto() -> Option<String> {
    std::env::var("OPENALEX_MAILTO")
        .ok()
        .filter(|v| !v.trim().is_empty())
}

/// Without a key, OpenAlex shares one daily budget among everyone on the network's IP.
pub fn openalex_api_key() -> Option<String> {
    std::env::var("OPENALEX_API_KEY")
        .ok()
        .filter(|v| !v.trim().is_empty())
}

/// Base URL for Semantic Scholar Graph API v1. Override with `SEMANTIC_SCHOLAR_API_URL`.
pub fn semanticscholar_api_url() -> String {
    non_empty_env_url("SEMANTIC_SCHOLAR_API_URL")
        .unwrap_or_else(|| "https://api.semanticscholar.org/graph/v1".to_string())
}

/// Optional Semantic Scholar API key (`x-api-key`) for dedicated rate limits.
pub fn semanticscholar_api_key() -> Option<String> {
    std::env::var("SEMANTIC_SCHOLAR_API_KEY")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(|v| v.trim().to_string())
}

/// Base URL for Hugging Face Papers API. Override with `HUGGINGFACE_API_URL`,
/// falling back to `HF_ENDPOINT` when unset or empty.
pub fn huggingface_api_url() -> String {
    non_empty_env_url("HUGGINGFACE_API_URL")
        .or_else(|| non_empty_env_url("HF_ENDPOINT"))
        .unwrap_or_else(|| "https://huggingface.co".to_string())
}

/// Optional Hugging Face token (`HF_TOKEN`) for higher rate limits.
pub fn huggingface_token() -> Option<String> {
    std::env::var("HF_TOKEN")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(|v| v.trim().to_string())
}

/// Base URL for Europe PMC REST API. Override with `EUROPEPMC_API_URL`.
pub fn europepmc_api_url() -> String {
    std::env::var("EUROPEPMC_API_URL")
        .unwrap_or_else(|_| "https://www.ebi.ac.uk/europepmc/webservices/rest".to_string())
        .trim_end_matches('/')
        .to_string()
}

/// Optional custom DBLP search API base URL (`DBLP_API_URL`).
pub fn dblp_api_url_override() -> Option<String> {
    std::env::var("DBLP_API_URL")
        .ok()
        .map(|v| v.trim().trim_end_matches('/').to_string())
        .filter(|v| !v.is_empty())
}

/// Base URL for DBLP search API. Override with `DBLP_API_URL`.
pub fn dblp_api_url() -> String {
    dblp_api_url_override().unwrap_or_else(|| "https://dblp.org".to_string())
}

/// Base URL for Crossref REST API. Override with `CROSSREF_API_URL`.
pub fn crossref_api_url() -> String {
    std::env::var("CROSSREF_API_URL")
        .unwrap_or_else(|_| "https://api.crossref.org".to_string())
        .trim_end_matches('/')
        .to_string()
}

/// Contact `mailto` sent to Crossref polite pool (`CROSSREF_MAILTO`, falling
/// back to `OPENALEX_MAILTO`, `NCBI_EMAIL`, or a default `orx` contact address).
pub fn crossref_mailto() -> Option<String> {
    std::env::var("CROSSREF_MAILTO")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(|v| v.trim().to_string())
        .or_else(openalex_mailto)
        .or_else(|| Some(ncbi_email()))
}

/// Base URL for CORE v3 API. Override with `CORE_API_URL`.
pub fn core_api_url() -> String {
    non_empty_env_url("CORE_API_URL").unwrap_or_else(|| "https://api.core.ac.uk/v3".to_string())
}

/// Optional CORE API key (`Authorization: Bearer <key>`).
pub fn core_api_key() -> Option<String> {
    std::env::var("CORE_API_KEY")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(|v| v.trim().to_string())
}

/// Base URL for Unpaywall v2 API. Override with `UNPAYWALL_API_URL`.
pub fn unpaywall_api_url() -> String {
    std::env::var("UNPAYWALL_API_URL")
        .unwrap_or_else(|_| "https://api.unpaywall.org/v2".to_string())
        .trim_end_matches('/')
        .to_string()
}

/// Contact email required by Unpaywall (`UNPAYWALL_EMAIL`, falling back to `NCBI_EMAIL`).
pub fn unpaywall_email() -> String {
    std::env::var("UNPAYWALL_EMAIL")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(|v| v.trim().to_string())
        .unwrap_or_else(ncbi_email)
}

/// Stored credentials: the API base URL and the bearer token.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Credentials {
    #[serde(rename = "apiUrl")]
    pub api_url: String,
    pub token: String,
}

pub(crate) fn config_dir() -> PathBuf {
    if let Some(dir) = crate::local::shell_env::var(crate::product::CONFIG_DIR_ENV)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
    {
        return dir;
    }
    let base = crate::local::shell_env::var("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            dirs::home_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join(".config")
        });
    base.join(crate::product::DIR_SLUG)
}

pub(crate) fn synced_env_path() -> PathBuf {
    config_dir().join("env")
}

fn credentials_path() -> PathBuf {
    config_dir().join("credentials.json")
}

/// Whether `orx login` credentials exist on disk. A cheap sync fs probe for
/// summary views — whether the token still *works* is a network question
/// (`load_credentials` + an API call).
pub fn credentials_present() -> bool {
    credentials_path().exists()
}

/// Reads stored credentials. Returns `Ok(None)` when the file is missing,
/// unreadable, malformed, or missing required fields — matching the TS
/// `loadCredentials`, which swallows all errors and returns `null`.
pub async fn load_credentials() -> Result<Option<Credentials>> {
    let path = credentials_path();
    let raw = match fs::read_to_string(&path).await {
        Ok(raw) => raw,
        Err(_) => return Ok(None),
    };
    match serde_json::from_str::<Credentials>(&raw) {
        Ok(creds) if !creds.api_url.is_empty() && !creds.token.is_empty() => Ok(Some(creds)),
        _ => Ok(None),
    }
}

/// Write bytes to a sibling temporary file created with mode 0600 on Unix,
/// then atomically rename into place so credentials are never briefly readable.
fn write_owner_only_file(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_file_name(format!(
        ".{}.tmp-{}",
        path.file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("secret"),
        uuid::Uuid::new_v4()
    ));
    let write_res = (|| -> Result<()> {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err.into());
    }
    Ok(())
}

/// Persists credentials as pretty JSON with a trailing newline, atomically mode 0600.
pub async fn save_credentials(creds: &Credentials) -> Result<()> {
    let path = credentials_path();
    let body = format!("{}\n", serde_json::to_string_pretty(creds)?);
    write_owner_only_file(&path, body.as_bytes())
}

/// Removes the credentials file. Succeeds even if it does not exist (`force`).
pub async fn clear_credentials() -> Result<()> {
    match fs::remove_file(credentials_path()).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Where the Overleaf Git authentication token and session cookie live. Deliberately *not*
/// `~/.openresearch/env`: `list_synced_env` fans that file out to every compute
/// backend and into the agent's environment, and nothing off this machine
/// pushes to Overleaf.
fn overleaf_credentials_path() -> PathBuf {
    config_dir().join("overleaf.json")
}

#[derive(Default, Serialize, Deserialize)]
struct OverleafCredentials {
    #[serde(default)]
    token: String,
    /// The browser session cookie the live editor channel authenticates with,
    /// as `name=value`. Separate from the token: the git bridge is a paid
    /// feature and the cookie is not, so either can be present alone.
    #[serde(default)]
    session: String,
    /// The Overleaf host the cookie belongs to; it is sent nowhere else.
    #[serde(default)]
    session_host: String,
}

fn overleaf_credentials() -> OverleafCredentials {
    std::fs::read_to_string(overleaf_credentials_path())
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

/// Writes owner-only, like `save_credentials` beside it. An empty file goes
/// away rather than lingering with nothing in it.
fn save_overleaf_credentials(credentials: &OverleafCredentials) -> Result<()> {
    let path = overleaf_credentials_path();
    if credentials.token.is_empty() && credentials.session.is_empty() {
        return match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.into()),
        };
    }
    let body = format!("{}\n", serde_json::to_string_pretty(credentials)?);
    write_owner_only_file(&path, body.as_bytes())
}

fn non_empty(value: String) -> Option<String> {
    let value = value.trim().to_string();
    (!value.is_empty()).then_some(value)
}

pub fn overleaf_token() -> Option<String> {
    non_empty(overleaf_credentials().token)
}

pub fn set_overleaf_token(token: &str) -> Result<()> {
    let mut credentials = overleaf_credentials();
    credentials.token = token.to_string();
    save_overleaf_credentials(&credentials)
}

pub fn clear_overleaf_token() -> Result<()> {
    let mut credentials = overleaf_credentials();
    credentials.token.clear();
    save_overleaf_credentials(&credentials)
}

/// The session cookie and the host it was issued by.
pub fn overleaf_session() -> Option<(String, String)> {
    let credentials = overleaf_credentials();
    let session = non_empty(credentials.session)?;
    let host = non_empty(credentials.session_host)?;
    Some((host, session))
}

pub fn set_overleaf_session(host: &str, session: &str) -> Result<()> {
    let mut credentials = overleaf_credentials();
    credentials.session = session.to_string();
    credentials.session_host = host.to_string();
    save_overleaf_credentials(&credentials)
}

pub fn clear_overleaf_session() -> Result<()> {
    let mut credentials = overleaf_credentials();
    credentials.session.clear();
    credentials.session_host.clear();
    save_overleaf_credentials(&credentials)
}

/// The user-chosen data dir, if one is persisted and non-empty. Consumed by
/// `store::data_dir()` between the `$ORX_DATA_DIR` override and the XDG default.
///
/// `settings.json` (in `config_dir()`, deliberately *outside* the data dir so it
/// can point *at* it without a chicken-and-egg) is owned by `crate::local_settings`,
/// which already guards it with an in-process mutex + cross-process flock +
/// atomic temp-and-rename RMW. We delegate rather than add a second writer — a
/// naive whole-object write here would clobber other persisted settings fields
/// (and vice-versa). Sync because `store::data_dir()` calls it on every open.
pub fn settings_data_dir() -> Option<PathBuf> {
    crate::local_settings::persisted_data_dir().map(PathBuf::from)
}

pub fn settings_cache_dir() -> Option<PathBuf> {
    crate::local_settings::persisted_cache_dir().map(PathBuf::from)
}

/// Set or clear the persisted data dir, preserving every other settings field.
/// Delegates to `local_settings::set_persisted_data_dir` (the locked, atomic RMW).
/// `None` clears it (revert to the env/XDG/default chain).
pub fn set_settings_data_dir(data_dir: Option<String>) -> Result<()> {
    crate::local_settings::set_persisted_data_dir(data_dir)?;
    Ok(())
}

/// The persisted default compute target for local-mode launches, if any:
/// `(backend, flavor)`. Lives in the `local_settings`-owned `settings.json` for the
/// same single-writer reason as the data dir above.
pub fn compute_default() -> Option<(String, Option<String>)> {
    crate::local_settings::compute_default()
}

/// Set or clear the default compute target, preserving every other settings
/// field. Delegates to `local_settings::set_compute_default` (the locked, atomic
/// RMW). `None` backend clears both backend and flavor.
pub fn set_compute_default(backend: Option<String>, flavor: Option<String>) -> Result<()> {
    crate::local_settings::set_compute_default(backend, flavor)?;
    Ok(())
}

/// Literature sources disabled in Settings (`settings.json`) or via
/// `ORX_DISABLED_LIT_SOURCES` (comma-separated `LitSource::as_str()` names).
pub fn disabled_lit_sources() -> Vec<String> {
    let mut disabled = crate::local_settings::disabled_lit_sources();
    if let Ok(raw) = std::env::var("ORX_DISABLED_LIT_SOURCES") {
        for item in raw.split(',').map(|s| s.trim().to_ascii_lowercase()) {
            if !item.is_empty() && !disabled.iter().any(|existing| existing == &item) {
                disabled.push(item);
            }
        }
    }
    disabled
}

pub fn github_for_new_projects() -> bool {
    crate::local_settings::github_for_new_projects()
}

pub fn set_github_for_new_projects(enabled: bool) -> Result<()> {
    crate::local_settings::set_github_for_new_projects(enabled)?;
    Ok(())
}

/// Whether orx may install updates on its own (Settings → Updates). Lives in
/// the telemetry-owned `settings.json` for the same single-writer reason as the
/// data dir above. Read by `updates::auto_update_eligible`.
pub fn auto_update_enabled() -> bool {
    crate::local_settings::auto_update_enabled()
}

pub fn set_auto_update_enabled(enabled: bool) -> Result<()> {
    crate::local_settings::set_auto_update_enabled(enabled)?;
    Ok(())
}

pub fn github_default_prompt_seen() -> bool {
    crate::local_settings::github_default_prompt_seen()
}

pub fn set_github_default_prompt_seen(seen: bool) -> Result<()> {
    crate::local_settings::set_github_default_prompt_seen(seen)?;
    Ok(())
}

/// Look up a var from the synced env file (`$XDG_CONFIG_HOME/mobilesci/env`,
/// defaulting to `~/.config/mobilesci/env`). Needed because non-interactive
/// shells never source it via .bashrc (Ubuntu's interactive guard returns first),
/// so an agent's `orx` can't rely on the process environment alone. Parses only
/// the exact format the api writes: `export KEY='value'` with `\` doubled and `'`
/// written as `'\''`.
pub fn synced_env_var(key: &str) -> Option<String> {
    let path = synced_env_path();
    let content = std::fs::read_to_string(path).ok()?;
    let prefix = format!("export {key}='");
    for line in content.lines() {
        let Some(rest) = line.strip_prefix(&prefix) else {
            continue;
        };
        let Some(escaped) = rest.strip_suffix('\'') else {
            continue;
        };
        // Invert buildEnvFile's escaping (quotes first, then backslashes).
        let value = escaped.replace(r"'\''", "'").replace(r"\\", r"\");
        if !value.is_empty() {
            return Some(value);
        }
    }
    None
}

/// All vars in the synced env file, in file order (same format as
/// `synced_env_var`). Malformed lines are skipped.
pub fn list_synced_env() -> Vec<(String, String)> {
    let path = synced_env_path();
    let Ok(content) = std::fs::read_to_string(path) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for line in content.lines() {
        let Some(rest) = line.strip_prefix("export ") else {
            continue;
        };
        let Some((key, quoted)) = rest.split_once('=') else {
            continue;
        };
        let Some(escaped) = quoted.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')) else {
            continue;
        };
        let value = escaped.replace(r"'\''", "'").replace(r"\\", r"\");
        if !key.is_empty() && !value.is_empty() {
            out.push((key.to_string(), value));
        }
    }
    out
}

/// Drop `key`'s line from the synced env file. Missing file/key is a no-op.
pub fn remove_synced_env_var(key: &str) -> Result<()> {
    let path = synced_env_path();
    let Ok(existing) = std::fs::read_to_string(&path) else {
        return Ok(());
    };
    let prefix = format!("export {key}=");
    let lines: Vec<&str> = existing
        .lines()
        .filter(|l| !l.starts_with(&prefix))
        .collect();
    let body = if lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", lines.join("\n"))
    };
    std::fs::write(&path, body)?;
    Ok(())
}

/// Write `export KEY='value'` into `synced_env_path()` (the exact format
/// `synced_env_var` parses), replacing an existing line for `key` and keeping
/// every other line. File is owner-only (0600) on create and rewrite.
pub fn write_synced_env_var(key: &str, value: &str) -> Result<()> {
    write_synced_env_vars(&[(key, value)])
}

pub fn write_synced_env_vars(values: &[(&str, &str)]) -> Result<()> {
    let path = synced_env_path();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let existing = std::fs::read_to_string(&path).unwrap_or_default();
    let mut lines: Vec<String> = existing.lines().map(str::to_string).collect();
    for (key, value) in values {
        // Inverse of synced_env_var's unescaping: backslashes first, then quotes.
        let escaped = value.replace('\\', r"\\").replace('\'', r"'\''");
        let new_line = format!("export {key}='{escaped}'");
        let prefix = format!("export {key}=");
        let mut replaced = false;
        lines.retain_mut(|line| {
            if !line.starts_with(&prefix) {
                return true;
            }
            if replaced {
                return false;
            }
            *line = new_line.clone();
            replaced = true;
            true
        });
        if !replaced {
            lines.push(new_line);
        }
    }
    let body = format!("{}\n", lines.join("\n"));
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600); // applies on create only
        }
        opts.open(&path)?.write_all(body.as_bytes())?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshHostSettings {
    pub container: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshSettings {
    pub default_host: Option<String>,
    #[serde(default)]
    pub hosts: std::collections::BTreeMap<String, SshHostSettings>,
}

pub fn ssh_settings() -> Result<SshSettings> {
    crate::local_settings::ssh_settings()
}

pub fn set_ssh_host(host: String, options: SshHostSettings) -> Result<()> {
    crate::jobs::ssh::validate_host_options(&options)?;
    crate::local_settings::set_ssh_host(host, options)?;
    Ok(())
}

pub fn set_ssh_default(host: Option<String>) -> Result<()> {
    crate::local_settings::set_ssh_default(host)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_api_urls_handle_empty_env_and_hf_endpoint_fallback() {
        if crate::test_support::run_isolated(
            "config::tests::discovery_api_urls_handle_empty_env_and_hf_endpoint_fallback",
            &[
                "HUGGINGFACE_API_URL",
                "HF_ENDPOINT",
                "PUBMED_API_URL",
                "SEMANTIC_SCHOLAR_API_URL",
                "CORE_API_URL",
            ],
        ) {
            return;
        }

        assert_eq!(huggingface_api_url(), "https://huggingface.co");
        assert_eq!(
            pubmed_api_url(),
            "https://eutils.ncbi.nlm.nih.gov/entrez/eutils"
        );
        assert_eq!(
            semanticscholar_api_url(),
            "https://api.semanticscholar.org/graph/v1"
        );
        assert_eq!(core_api_url(), "https://api.core.ac.uk/v3");

        std::env::set_var("HUGGINGFACE_API_URL", "   ");
        std::env::set_var("HF_ENDPOINT", "https://hf-mirror.com/");
        assert_eq!(huggingface_api_url(), "https://hf-mirror.com");

        std::env::set_var("HUGGINGFACE_API_URL", "https://custom.hf.test/");
        assert_eq!(huggingface_api_url(), "https://custom.hf.test");

        std::env::set_var("PUBMED_API_URL", "");
        std::env::set_var("SEMANTIC_SCHOLAR_API_URL", "  ");
        std::env::set_var("CORE_API_URL", "");
        assert_eq!(
            pubmed_api_url(),
            "https://eutils.ncbi.nlm.nih.gov/entrez/eutils"
        );
        assert_eq!(
            semanticscholar_api_url(),
            "https://api.semanticscholar.org/graph/v1"
        );
        assert_eq!(core_api_url(), "https://api.core.ac.uk/v3");
    }

    #[test]
    fn mobilesci_config_dir_overrides_xdg_config_home() {
        if crate::test_support::run_isolated(
            "config::tests::mobilesci_config_dir_overrides_xdg_config_home",
            &["MOBILESCI_CONFIG_DIR", "XDG_CONFIG_HOME"],
        ) {
            return;
        }
        let temp = std::env::temp_dir().join(format!("msci-cfg-{}", uuid::Uuid::new_v4()));
        let xdg = temp.join("xdg");
        let explicit = temp.join("explicit");
        std::env::set_var("XDG_CONFIG_HOME", &xdg);
        std::env::remove_var("MOBILESCI_CONFIG_DIR");
        assert_eq!(config_dir(), xdg.join(crate::product::DIR_SLUG));
        assert_eq!(
            synced_env_path(),
            xdg.join(crate::product::DIR_SLUG).join("env")
        );

        std::env::set_var("MOBILESCI_CONFIG_DIR", &explicit);
        assert_eq!(config_dir(), explicit);
        assert_eq!(synced_env_path(), explicit.join("env"));
    }
}
