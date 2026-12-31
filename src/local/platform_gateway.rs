//! Cloud platform gateway integration for local desktop / `orx` installs.
//!
//! When a user logs into their MobileSci account from a local installation, this
//! module holds a scoped Bearer credential (`local_client_tokens`) for the
//! platform's model gateway and merges its published model catalog into
//! OpenCode and local research helpers without writing vendor API keys to disk.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};

use crate::error::{anyhow, Result};

static WRITE_LOCK: Mutex<()> = Mutex::new(());
static PENDING_AUTH: OnceLock<Mutex<Option<PendingAuthorize>>> = OnceLock::new();

const PENDING_AUTH_TTL: Duration = Duration::from_secs(600);

#[derive(Clone)]
struct PendingAuthorize {
    account_url: String,
    redirect_uri: String,
    state: String,
    verifier: String,
    created_at: Instant,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayUser {
    pub id: String,
    pub email: String,
    pub name: String,
    #[serde(default)]
    pub is_admin: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformGatewayState {
    pub account_url: String,
    #[serde(default)]
    pub token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub expires_at: Option<String>,
    #[serde(default)]
    pub node_id: Option<String>,
    pub user: GatewayUser,
    #[serde(default)]
    pub deep_literature_url: Option<String>,
    #[serde(default)]
    pub gateway_enabled: bool,
    #[serde(default)]
    pub model_config: Value,
    pub synced_at_ms: i64,
    #[serde(default)]
    pub offline: bool,
    #[serde(default)]
    pub last_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActiveAccountContext {
    pub user_id: String,
    pub email: String,
    pub account_url: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformGatewayStatus {
    pub connected: bool,
    pub account_url: Option<String>,
    pub configured_account_url: String,
    pub installer_account_url: Option<String>,
    pub account_url_mismatch: bool,
    pub user: Option<GatewayUser>,
    pub deep_literature_url: Option<String>,
    pub gateway_enabled: bool,
    pub model_count: usize,
    pub synced_at_ms: Option<i64>,
    pub offline: bool,
    pub last_error: Option<String>,
    pub node_id: Option<String>,
    pub expires_at: Option<String>,
    pub has_refresh_token: bool,
}

enum RemoteCallError {
    Unauthorized(String),
    Transient(String),
}

impl From<RemoteCallError> for crate::error::Error {
    fn from(value: RemoteCallError) -> Self {
        match value {
            RemoteCallError::Unauthorized(msg) | RemoteCallError::Transient(msg) => {
                anyhow!("{msg}")
            }
        }
    }
}

fn path() -> PathBuf {
    crate::store::data_dir().join("platform-gateway.json")
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn is_loopback_origin(url: &reqwest::Url) -> bool {
    url.host_str().is_some_and(|host| {
        host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    })
}

fn parse_clean_origin(raw: &str) -> Result<(reqwest::Url, String)> {
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| anyhow!("账号服务地址无效"))?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || (url.path() != "/" && !url.path().is_empty())
    {
        return Err(anyhow!("账号服务地址必须是合法的 HTTP/HTTPS 源地址"));
    }
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    let host = url
        .host_str()
        .ok_or_else(|| anyhow!("账号服务地址缺少主机名"))?;
    let origin = format!("{}://{}{}", url.scheme(), host, port);
    Ok((url, origin))
}

pub fn normalize_origin(raw: &str) -> Result<String> {
    let (url, origin) = parse_clean_origin(raw)?;
    if url.scheme() == "http" && !is_loopback_origin(&url) {
        return Err(anyhow!("非本机地址必须使用 HTTPS 连接账号服务"));
    }
    Ok(origin)
}

fn allow_explicit_http_account_origin(origin: &str) -> bool {
    if std::env::var("ORX_ALLOW_INSECURE_HTTP")
        .ok()
        .is_some_and(|v| {
            let t = v.trim();
            t == "1" || t.eq_ignore_ascii_case("true")
        })
    {
        return true;
    }
    if std::env::var("ORX_ACCOUNT_URL")
        .ok()
        .and_then(|raw| parse_clean_origin(&raw).ok())
        .is_some_and(|(_, configured)| configured.eq_ignore_ascii_case(origin))
    {
        return true;
    }
    if option_env!("ORX_DEFAULT_ACCOUNT_URL")
        .and_then(|raw| parse_clean_origin(raw).ok())
        .is_some_and(|(_, configured)| configured.eq_ignore_ascii_case(origin))
    {
        return true;
    }
    raw_installer_account_origin().is_some_and(|configured| configured.eq_ignore_ascii_case(origin))
}

fn raw_installer_account_origin() -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    for candidate in [
        dir.join("account-url.txt"),
        dir.join("../Resources/account-url.txt"),
    ] {
        if let Ok(raw) = std::fs::read_to_string(&candidate) {
            if let Ok((_, origin)) = parse_clean_origin(&raw) {
                return Some(origin);
            }
        }
    }
    None
}

pub fn normalize_account_origin(raw: &str) -> Result<String> {
    let (url, origin) = parse_clean_origin(raw)?;
    if url.scheme() == "http"
        && !is_loopback_origin(&url)
        && !allow_explicit_http_account_origin(&origin)
    {
        return Err(anyhow!("非本机地址必须使用 HTTPS 连接账号服务"));
    }
    Ok(origin)
}

pub fn installer_account_url() -> Option<String> {
    raw_installer_account_origin()
}

pub fn default_account_url() -> String {
    if let Ok(env_val) = std::env::var("ORX_ACCOUNT_URL") {
        let trimmed = env_val.trim();
        if !trimmed.is_empty() {
            if let Ok(normalized) = normalize_account_origin(trimmed) {
                return normalized;
            }
            return trimmed.trim_end_matches('/').to_string();
        }
    }
    if let Some(persisted) = crate::local_settings::persisted_account_url() {
        if let Ok(normalized) = normalize_account_origin(&persisted) {
            return normalized;
        }
    }
    if let Some(bundled) = installer_account_url() {
        return bundled;
    }
    if let Some(compile_default) = option_env!("ORX_DEFAULT_ACCOUNT_URL") {
        if let Ok(normalized) = normalize_account_origin(compile_default) {
            return normalized;
        }
    }
    "http://localhost:5300".to_string()
}

pub fn save_account_url(raw: Option<&str>) -> Result<String> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(value) => {
            let normalized = normalize_account_origin(value)?;
            if installer_account_url()
                .is_some_and(|bundled| bundled.eq_ignore_ascii_case(&normalized))
            {
                crate::local_settings::set_persisted_account_url(None)?;
            } else {
                crate::local_settings::set_persisted_account_url(Some(normalized.clone()))?;
            }
            Ok(normalized)
        }
        None => {
            crate::local_settings::set_persisted_account_url(None)?;
            Ok(default_account_url())
        }
    }
}

fn build_client(origin: &str) -> Result<reqwest::Client> {
    let url = reqwest::Url::parse(origin).map_err(|_| anyhow!("账号服务地址无效"))?;
    let mut builder = crate::net::remote_client()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15));
    if is_loopback_origin(&url) {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|e| anyhow!("无法创建平台网关 HTTP 客户端：{e}"))
}

fn build_streaming_client(origin: &str) -> Result<reqwest::Client> {
    let url = reqwest::Url::parse(origin).map_err(|_| anyhow!("账号服务地址无效"))?;
    let mut builder = crate::net::remote_client()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(120));
    if is_loopback_origin(&url) {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|e| anyhow!("无法创建平台网关流式 HTTP 客户端：{e}"))
}

pub fn is_valid_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    if bytes.len() != 36 {
        return false;
    }
    for (i, b) in bytes.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if *b != b'-' {
                return false;
            }
        } else if !b.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

pub fn is_valid_case_asset_name(name: &str) -> bool {
    let rest = name
        .strip_prefix("native-")
        .or_else(|| name.strip_prefix("NATIVE-"))
        .or_else(|| name.strip_prefix("cover-"))
        .or_else(|| name.strip_prefix("COVER-"));
    let Some(rest) = rest else {
        return false;
    };
    let Some((digest, ext)) = rest.split_once('.') else {
        return false;
    };
    digest.len() == 64
        && digest.bytes().all(|b| b.is_ascii_hexdigit())
        && (1..=10).contains(&ext.len())
        && ext.bytes().all(|b| b.is_ascii_alphanumeric())
}

pub fn is_valid_range_header(value: &str) -> bool {
    let Some(spec) = value.strip_prefix("bytes=") else {
        return false;
    };
    let Some((start, end)) = spec.split_once('-') else {
        return false;
    };
    !start.is_empty()
        && start.bytes().all(|b| b.is_ascii_digit())
        && end.bytes().all(|b| b.is_ascii_digit())
}

fn random_base64url_43() -> String {
    let mut entropy = [0u8; 48];
    entropy[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    entropy[16..32].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    entropy[32..48].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    let digest = Sha256::digest(entropy);
    URL_SAFE_NO_PAD.encode(digest)
}

fn pkce_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

#[cfg(windows)]
mod win_cred {
    use super::*;
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    };

    #[derive(Deserialize, Serialize)]
    struct StoredSecrets {
        token: String,
        #[serde(default)]
        refresh_token: Option<String>,
    }

    fn target_name() -> Vec<u16> {
        let dir_hash = URL_SAFE_NO_PAD.encode(Sha256::digest(
            crate::store::data_dir().to_string_lossy().as_bytes(),
        ));
        let label = format!("MobileSci.LocalGateway.{}", &dir_hash[..12]);
        std::ffi::OsStr::new(&label)
            .encode_wide()
            .chain(Some(0))
            .collect()
    }

    pub(super) fn write_secrets(token: &str, refresh_token: Option<&str>) -> Result<()> {
        let target = target_name();
        let user_wide: Vec<u16> = std::ffi::OsStr::new("MobileSci")
            .encode_wide()
            .chain(Some(0))
            .collect();
        let payload = serde_json::to_vec(&StoredSecrets {
            token: token.to_string(),
            refresh_token: refresh_token.map(str::to_string),
        })?;
        let blob_len = u32::try_from(payload.len()).map_err(|_| anyhow!("Windows 凭据数据过长"))?;
        let cred = CREDENTIALW {
            Flags: 0,
            Type: CRED_TYPE_GENERIC,
            TargetName: target.as_ptr() as *mut u16,
            Comment: std::ptr::null_mut(),
            LastWritten: unsafe { std::mem::zeroed() },
            CredentialBlobSize: blob_len,
            CredentialBlob: payload.as_ptr() as *mut u8,
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            AttributeCount: 0,
            Attributes: std::ptr::null_mut(),
            TargetAlias: std::ptr::null_mut(),
            UserName: user_wide.as_ptr() as *mut u16,
        };
        // SAFETY: `cred` and its wide/blob buffers remain live for the duration of CredWriteW.
        if unsafe { CredWriteW(&cred, 0) } == 0 {
            return Err(anyhow!(
                "写入 Windows 凭据管理器失败：{}",
                std::io::Error::last_os_error()
            ));
        }
        // Windows Credential Manager writes through LSASS asynchronously under concurrent
        // vault updates; confirm the just-written entry is visible before returning.
        for _ in 0..10 {
            if read_secrets().is_some() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Ok(())
    }

    pub(super) fn read_secrets() -> Option<(String, Option<String>)> {
        let target = target_name();
        let mut ptr: *mut CREDENTIALW = std::ptr::null_mut();
        // SAFETY: `target` is NUL-terminated; `ptr` is freed via CredFree on success.
        if unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut ptr) } == 0
            || ptr.is_null()
        {
            return None;
        }
        let result = unsafe {
            let cred = &*ptr;
            if cred.CredentialBlob.is_null() || cred.CredentialBlobSize == 0 {
                None
            } else {
                let bytes = std::slice::from_raw_parts(
                    cred.CredentialBlob,
                    cred.CredentialBlobSize as usize,
                );
                serde_json::from_slice::<StoredSecrets>(bytes)
                    .ok()
                    .map(|s| (s.token, s.refresh_token))
            }
        };
        // SAFETY: `ptr` was allocated by CredReadW.
        unsafe { CredFree(ptr.cast()) };
        result
    }

    pub(super) fn delete_secrets() {
        let target = target_name();
        // SAFETY: `target` is NUL-terminated.
        unsafe {
            let _ = CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0);
        }
    }
}

#[cfg(not(windows))]
mod win_cred {
    use super::*;

    pub(super) fn write_secrets(_token: &str, _refresh_token: Option<&str>) -> Result<()> {
        Ok(())
    }

    pub(super) fn read_secrets() -> Option<(String, Option<String>)> {
        None
    }

    pub(super) fn delete_secrets() {}
}

pub fn read_state() -> Result<Option<PlatformGatewayState>> {
    match std::fs::read(path()) {
        Ok(bytes) => {
            let mut state = serde_json::from_slice::<PlatformGatewayState>(&bytes)
                .map_err(|e| anyhow!("{} 解析失败：{e}", path().display()))?;
            if cfg!(windows) {
                let mut secrets = win_cred::read_secrets();
                if secrets.is_none() && state.token.is_empty() {
                    std::thread::sleep(Duration::from_millis(15));
                    secrets = win_cred::read_secrets();
                }
                if let Some((secret_token, secret_refresh)) = secrets {
                    if !secret_token.is_empty() {
                        state.token = secret_token;
                    }
                    if secret_refresh.is_some() {
                        state.refresh_token = secret_refresh;
                    }
                } else if !state.token.is_empty() {
                    // 迁移旧版明文存储的令牌到 Windows 凭据管理器。
                    if win_cred::write_secrets(&state.token, state.refresh_token.as_deref()).is_ok()
                    {
                        let _ = save_state_inner(&state);
                    }
                }
            }
            if state.token.is_empty() {
                return Ok(None);
            }
            Ok(Some(state))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(anyhow!("无法读取 {}：{e}", path().display())),
    }
}

fn save_state_inner(state: &PlatformGatewayState) -> Result<()> {
    std::fs::create_dir_all(crate::store::data_dir())?;
    if cfg!(windows) {
        win_cred::write_secrets(&state.token, state.refresh_token.as_deref())?;
        let mut sanitized = state.clone();
        sanitized.token.clear();
        sanitized.refresh_token = None;
        crate::local::git::atomic_write_with_mode(
            &path(),
            &serde_json::to_vec_pretty(&sanitized)?,
            Some(0o600),
        )
    } else {
        crate::local::git::atomic_write_with_mode(
            &path(),
            &serde_json::to_vec_pretty(state)?,
            Some(0o600),
        )
    }
}

fn save_state(state: &PlatformGatewayState) -> Result<()> {
    let _lock = WRITE_LOCK
        .lock()
        .map_err(|_| anyhow!("平台网关配置锁不可用"))?;
    save_state_inner(state)
}

fn remove_local_credentials() -> Result<()> {
    win_cred::delete_secrets();
    let _lock = WRITE_LOCK
        .lock()
        .map_err(|_| anyhow!("平台网关配置锁不可用"))?;
    match std::fs::remove_file(path()) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(anyhow!("无法移除本地平台凭据：{e}")),
    }
}

pub fn active_user_id() -> Option<String> {
    read_state()
        .ok()
        .flatten()
        .map(|st| st.user.id)
        .filter(|id| !id.trim().is_empty())
}

pub fn active_account() -> Option<ActiveAccountContext> {
    read_state()
        .ok()
        .flatten()
        .filter(|st| !st.user.id.trim().is_empty())
        .map(|st| ActiveAccountContext {
            user_id: st.user.id,
            email: st.user.email,
            account_url: st.account_url,
        })
}

pub fn status_from_state(state: Option<&PlatformGatewayState>) -> PlatformGatewayStatus {
    let configured_account_url = default_account_url();
    let installer_url = installer_account_url();
    let account_url_mismatch =
        state.is_some_and(|st| !st.account_url.eq_ignore_ascii_case(&configured_account_url));
    match state {
        Some(st) => {
            let model_count = st
                .model_config
                .get("provider")
                .and_then(Value::as_object)
                .map(|providers| {
                    providers
                        .values()
                        .filter_map(|entry| entry.get("models").and_then(Value::as_object))
                        .map(|models| models.len())
                        .sum()
                })
                .unwrap_or(0);
            PlatformGatewayStatus {
                connected: true,
                account_url: Some(st.account_url.clone()),
                configured_account_url,
                installer_account_url: installer_url,
                account_url_mismatch,
                user: Some(st.user.clone()),
                deep_literature_url: st.deep_literature_url.clone(),
                gateway_enabled: st.gateway_enabled,
                model_count,
                synced_at_ms: Some(st.synced_at_ms),
                offline: st.offline,
                last_error: st.last_error.clone(),
                node_id: st.node_id.clone(),
                expires_at: st.expires_at.clone(),
                has_refresh_token: st.refresh_token.is_some(),
            }
        }
        None => PlatformGatewayStatus {
            connected: false,
            account_url: None,
            configured_account_url,
            installer_account_url: installer_url,
            account_url_mismatch: false,
            user: None,
            deep_literature_url: None,
            gateway_enabled: false,
            model_count: 0,
            synced_at_ms: None,
            offline: false,
            last_error: None,
            node_id: None,
            expires_at: None,
            has_refresh_token: false,
        },
    }
}

pub fn status() -> Result<PlatformGatewayStatus> {
    let state = read_state()?;
    Ok(status_from_state(state.as_ref()))
}

fn state_has_gateway_policy(state: &PlatformGatewayState) -> bool {
    state.gateway_enabled
        && state.model_config.is_object()
        && (state
            .model_config
            .get("enabled_providers")
            .is_some_and(Value::is_array)
            || state
                .model_config
                .get("provider")
                .is_some_and(Value::is_object))
}

pub fn has_gateway_config() -> bool {
    let Ok(Some(state)) = read_state() else {
        return false;
    };
    state_has_gateway_policy(&state)
}

fn state_allows_opencode_free_models(state: &PlatformGatewayState) -> bool {
    let enabled_allows = state
        .model_config
        .get("enabled_providers")
        .and_then(Value::as_array)
        .is_none_or(|list| list.iter().any(|v| v.as_str() == Some("opencode")));
    if !enabled_allows {
        return false;
    }
    state
        .model_config
        .pointer("/provider/opencode/whitelist")
        .and_then(Value::as_array)
        .is_some_and(|list| {
            list.iter()
                .any(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
        })
}

fn is_blocked_opencode_model(
    model: &str,
    state: &PlatformGatewayState,
    opencode_free_enabled: bool,
) -> bool {
    let Some(model_id) = model.strip_prefix("opencode/") else {
        return false;
    };
    if !opencode_free_enabled || model_id.trim().is_empty() {
        return true;
    }
    !state
        .model_config
        .pointer("/provider/opencode/whitelist")
        .and_then(Value::as_array)
        .is_some_and(|list| list.iter().any(|v| v.as_str() == Some(model_id)))
}

pub fn has_gateway_models() -> bool {
    let Ok(Some(state)) = read_state() else {
        return false;
    };
    state.gateway_enabled
        && state
            .model_config
            .get("enabled_providers")
            .and_then(Value::as_array)
            .is_some_and(|list| !list.is_empty())
}

async fn fetch_remote_model_config(
    account_url: &str,
    token: &str,
) -> std::result::Result<(bool, Value), RemoteCallError> {
    let client =
        build_client(account_url).map_err(|e| RemoteCallError::Transient(e.to_string()))?;
    let url = format!("{account_url}/api/platform/runner/model-config");
    let response = client
        .get(&url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| RemoteCallError::Transient(format!("无法连接账号服务获取模型配置：{e}")))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok((false, Value::Null));
    }
    if matches!(
        response.status(),
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
    ) {
        return Err(RemoteCallError::Unauthorized(
            "平台客户端凭据已失效，请重新登录账号".to_string(),
        ));
    }
    if !response.status().is_success() {
        return Err(RemoteCallError::Transient(format!(
            "账号服务返回异常状态（HTTP {}）",
            response.status().as_u16()
        )));
    }
    let body: Value = response
        .json()
        .await
        .map_err(|e| RemoteCallError::Transient(format!("平台模型配置 JSON 无效：{e}")))?;
    if !body.is_object() {
        return Err(RemoteCallError::Transient(
            "平台模型配置格式无效".to_string(),
        ));
    }
    Ok((true, body))
}

async fn fetch_remote_session(
    account_url: &str,
    token: &str,
) -> std::result::Result<(GatewayUser, Option<String>, Option<String>), RemoteCallError> {
    let client =
        build_client(account_url).map_err(|e| RemoteCallError::Transient(e.to_string()))?;
    let url = format!("{account_url}/api/platform/local-client/session");
    let response = client
        .get(&url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| RemoteCallError::Transient(format!("无法核验账号会话：{e}")))?;
    if matches!(
        response.status(),
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
    ) {
        let status_code = response.status().as_u16();
        let detail = response
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v["error"].as_str().map(str::to_string))
            .unwrap_or_else(|| format!("本地账号会话已失效（HTTP {status_code}）"));
        return Err(RemoteCallError::Unauthorized(detail));
    }
    if !response.status().is_success() {
        return Err(RemoteCallError::Transient(format!(
            "账号服务暂时不可用（HTTP {}）",
            response.status().as_u16()
        )));
    }
    let payload: Value = response
        .json()
        .await
        .map_err(|e| RemoteCallError::Transient(format!("账号会话响应无效：{e}")))?;
    let user: GatewayUser = serde_json::from_value(payload["user"].clone())
        .map_err(|e| RemoteCallError::Transient(format!("账号用户信息字段缺失：{e}")))?;
    let deep_literature_url = payload["deepLiteratureUrl"].as_str().map(str::to_string);
    let node_id = payload["nodeId"].as_str().map(str::to_string);
    Ok((user, deep_literature_url, node_id))
}

async fn try_refresh_tokens(
    account_url: &str,
    refresh_token: &str,
) -> std::result::Result<(String, Option<String>, Option<String>), RemoteCallError> {
    let client =
        build_client(account_url).map_err(|e| RemoteCallError::Transient(e.to_string()))?;
    let response = client
        .post(format!("{account_url}/api/platform/local-client/refresh"))
        .json(&json!({ "refreshToken": refresh_token }))
        .send()
        .await
        .map_err(|e| RemoteCallError::Transient(format!("刷新本地令牌失败：{e}")))?;
    if matches!(
        response.status(),
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
    ) {
        return Err(RemoteCallError::Unauthorized(
            "本地刷新令牌已失效，请重新登录".to_string(),
        ));
    }
    if !response.status().is_success() {
        return Err(RemoteCallError::Transient(format!(
            "刷新本地令牌异常（HTTP {}）",
            response.status().as_u16()
        )));
    }
    let payload: Value = response
        .json()
        .await
        .map_err(|e| RemoteCallError::Transient(format!("刷新令牌响应无效：{e}")))?;
    let new_token = payload["token"]
        .as_str()
        .map(str::to_string)
        .ok_or_else(|| RemoteCallError::Transient("刷新令牌响应缺少 token".to_string()))?;
    let new_refresh = payload["refreshToken"].as_str().map(str::to_string);
    let expires_at = payload["expiresAt"].as_str().map(str::to_string);
    Ok((new_token, new_refresh, expires_at))
}

pub async fn connect_with_token(
    account_url: &str,
    token: &str,
    explicit_user: Option<GatewayUser>,
    explicit_deep_lit: Option<String>,
) -> Result<PlatformGatewayStatus> {
    connect_with_details(
        account_url,
        token,
        None,
        None,
        None,
        explicit_user,
        explicit_deep_lit,
    )
    .await
}

pub async fn connect_with_details(
    account_url: &str,
    token: &str,
    refresh_token: Option<String>,
    expires_at: Option<String>,
    node_id: Option<String>,
    explicit_user: Option<GatewayUser>,
    explicit_deep_lit: Option<String>,
) -> Result<PlatformGatewayStatus> {
    let origin = normalize_account_origin(account_url)?;
    let token = token.trim();
    if token.len() < 16 {
        return Err(anyhow!("平台客户端令牌无效"));
    }
    let (user, deep_lit, remote_node_id) = match explicit_user {
        Some(u) => (u, explicit_deep_lit, node_id),
        None => fetch_remote_session(&origin, token)
            .await
            .map_err(crate::error::Error::from)?,
    };
    let (gateway_enabled, model_config) = fetch_remote_model_config(&origin, token)
        .await
        .map_err(crate::error::Error::from)?;
    let state = PlatformGatewayState {
        account_url: origin,
        token: token.to_string(),
        refresh_token,
        expires_at,
        node_id: remote_node_id,
        user,
        deep_literature_url: deep_lit,
        gateway_enabled,
        model_config,
        synced_at_ms: now_ms(),
        offline: false,
        last_error: None,
    };
    save_state(&state)?;
    Ok(status_from_state(Some(&state)))
}

async fn verify_or_refresh_session(
    origin: &str,
    state: &mut PlatformGatewayState,
    fallback_error: Option<&str>,
) -> std::result::Result<bool, RemoteCallError> {
    let apply_session = |st: &mut PlatformGatewayState,
                         user: GatewayUser,
                         deep_lit: Option<String>,
                         node_id: Option<String>|
     -> bool {
        let mut changed = st.user != user
            || st.deep_literature_url != deep_lit
            || st.offline
            || st.last_error.is_some();
        st.user = user;
        st.deep_literature_url = deep_lit;
        if node_id.is_some() && st.node_id != node_id {
            st.node_id = node_id;
            changed = true;
        }
        st.offline = false;
        st.last_error = None;
        changed
    };

    match fetch_remote_session(origin, &state.token).await {
        Ok((user, deep_lit, node_id)) => {
            if apply_session(state, user, deep_lit, node_id) {
                let _ = save_state(state);
            }
            Ok(false)
        }
        Err(RemoteCallError::Transient(msg)) => {
            state.offline = true;
            state.last_error = Some(msg.clone());
            let _ = save_state(state);
            Err(RemoteCallError::Transient(msg))
        }
        Err(RemoteCallError::Unauthorized(session_err)) => {
            if let Some(rt) = state.refresh_token.clone() {
                match try_refresh_tokens(origin, &rt).await {
                    Ok((new_token, new_rt, expires_at)) => {
                        state.token = new_token;
                        if new_rt.is_some() {
                            state.refresh_token = new_rt;
                        }
                        if expires_at.is_some() {
                            state.expires_at = expires_at;
                        }
                        // Persist rotated single-use refresh tokens immediately before follow-up probes.
                        let _ = save_state(state);
                        match fetch_remote_session(origin, &state.token).await {
                            Ok((user, deep_lit, node_id)) => {
                                apply_session(state, user, deep_lit, node_id);
                                let _ = save_state(state);
                                return Ok(true);
                            }
                            Err(RemoteCallError::Transient(msg)) => {
                                state.offline = true;
                                state.last_error = Some(msg.clone());
                                let _ = save_state(state);
                                return Err(RemoteCallError::Transient(msg));
                            }
                            Err(RemoteCallError::Unauthorized(msg)) => {
                                let _ = remove_local_credentials();
                                return Err(RemoteCallError::Unauthorized(msg));
                            }
                        }
                    }
                    Err(RemoteCallError::Transient(msg)) => {
                        state.offline = true;
                        state.last_error = Some(msg.clone());
                        let _ = save_state(state);
                        return Err(RemoteCallError::Transient(msg));
                    }
                    Err(RemoteCallError::Unauthorized(_)) => {}
                }
            }
            let _ = remove_local_credentials();
            Err(RemoteCallError::Unauthorized(
                fallback_error.map(str::to_string).unwrap_or(session_err),
            ))
        }
    }
}

async fn ensure_valid_session(state: &mut PlatformGatewayState) -> Result<()> {
    let origin = normalize_account_origin(&state.account_url)?;
    verify_or_refresh_session(&origin, state, None)
        .await
        .map(|_| ())
        .map_err(crate::error::Error::from)
}

pub async fn refresh() -> Result<PlatformGatewayStatus> {
    let Some(mut state) = read_state()? else {
        return Ok(status_from_state(None));
    };
    let origin = normalize_account_origin(&state.account_url)?;
    if let Err(err) = ensure_valid_session(&mut state).await {
        // 离线/瞬时故障保留本地会话，返回 offline 状态供本地继续工作
        if read_state()?.is_some() {
            return Ok(status_from_state(Some(&state)));
        }
        return Err(err);
    }
    let mut cfg_result = fetch_remote_model_config(&origin, &state.token).await;
    if let Err(RemoteCallError::Unauthorized(msg)) = &cfg_result {
        match verify_or_refresh_session(&origin, &mut state, Some(msg)).await {
            Ok(true) => {
                cfg_result = fetch_remote_model_config(&origin, &state.token).await;
            }
            Ok(false) => {
                state.last_error = Some(msg.clone());
                save_state(&state)?;
                return Ok(status_from_state(Some(&state)));
            }
            Err(RemoteCallError::Transient(_)) => {
                return Ok(status_from_state(Some(&state)));
            }
            Err(RemoteCallError::Unauthorized(err_msg)) => {
                return Err(anyhow!("{err_msg}"));
            }
        }
    }
    match cfg_result {
        Ok((gateway_enabled, model_config)) => {
            state.gateway_enabled = gateway_enabled;
            state.model_config = model_config;
            state.synced_at_ms = now_ms();
            state.offline = false;
            state.last_error = None;
            save_state(&state)?;
        }
        Err(RemoteCallError::Unauthorized(msg)) => {
            state.last_error = Some(msg);
            save_state(&state)?;
        }
        Err(RemoteCallError::Transient(msg)) => {
            state.offline = true;
            state.last_error = Some(msg);
            save_state(&state)?;
        }
    }
    Ok(status_from_state(Some(&state)))
}

enum AuthedResponse {
    Ok(reqwest::Response),
    RouteRejected { detail: Option<String> },
}

struct AuthedRequest<'a> {
    method: reqwest::Method,
    path_suffix: &'a str,
    body: Option<Value>,
    raw_body: Option<(Vec<u8>, Option<String>)>,
    accept_encoding: Option<&'a str>,
    range: Option<&'a str>,
    locale: Option<&'a str>,
}

async fn send_authed_response(
    client: &reqwest::Client,
    origin: &str,
    state: &mut PlatformGatewayState,
    request: AuthedRequest<'_>,
) -> Result<AuthedResponse> {
    let url = format!("{origin}{}", request.path_suffix);

    let exec = |token: &str| {
        let mut req = client
            .request(request.method.clone(), &url)
            .bearer_auth(token);
        if let Some(payload) = &request.body {
            req = req.json(payload);
        } else if let Some((bytes, content_type)) = &request.raw_body {
            if let Some(ct) = content_type {
                req = req.header(reqwest::header::CONTENT_TYPE, ct);
            }
            req = req.body(bytes.clone());
        }
        if let Some(enc) = request.accept_encoding {
            req = req.header(reqwest::header::ACCEPT_ENCODING, enc);
        }
        if let Some(range_val) = request.range {
            req = req.header(reqwest::header::RANGE, range_val);
        }
        if let Some(loc) = request.locale {
            req = req
                .header(crate::locale::HEADER_ORX_LOCALE, loc)
                .header(reqwest::header::ACCEPT_LANGUAGE, loc);
        }
        req.send()
    };

    let response = exec(&state.token)
        .await
        .map_err(|e| anyhow!("无法连接云端服务：{e}"))?;

    if response.status() != reqwest::StatusCode::UNAUTHORIZED {
        return Ok(AuthedResponse::Ok(response));
    }

    let detail = response
        .json::<Value>()
        .await
        .ok()
        .and_then(|v| v["error"].as_str().map(str::to_string));

    // Only /api/platform/local-client/session decides whether the Bearer credential itself is invalid.
    // A 401 from an unversioned or cookie-only route must never wipe valid local credentials.
    match verify_or_refresh_session(origin, state, detail.as_deref()).await {
        Ok(false) => Ok(AuthedResponse::RouteRejected { detail }),
        Ok(true) => {
            let retry_response = exec(&state.token)
                .await
                .map_err(|e| anyhow!("无法连接云端服务：{e}"))?;
            if retry_response.status() == reqwest::StatusCode::UNAUTHORIZED {
                let retry_detail = retry_response
                    .json::<Value>()
                    .await
                    .ok()
                    .and_then(|v| v["error"].as_str().map(str::to_string));
                Ok(AuthedResponse::RouteRejected {
                    detail: retry_detail,
                })
            } else {
                Ok(AuthedResponse::Ok(retry_response))
            }
        }
        Err(RemoteCallError::Transient(msg)) => Err(anyhow!("{msg}")),
        Err(RemoteCallError::Unauthorized(msg)) => Err(anyhow!("{msg}")),
    }
}

async fn send_authed_json(
    method: reqwest::Method,
    path_suffix: &str,
    body: Option<Value>,
) -> Result<Value> {
    send_authed_json_with_locale(method, path_suffix, body, None).await
}

async fn send_authed_json_with_locale(
    method: reqwest::Method,
    path_suffix: &str,
    body: Option<Value>,
    locale: Option<&str>,
) -> Result<Value> {
    let Some(mut state) = read_state()? else {
        return Err(anyhow!("尚未连接云端账号"));
    };
    let origin = normalize_account_origin(&state.account_url)?;
    let client = build_client(&origin)?;
    let response = match send_authed_response(
        &client,
        &origin,
        &mut state,
        AuthedRequest {
            method,
            path_suffix,
            body,
            raw_body: None,
            accept_encoding: None,
            range: None,
            locale,
        },
    )
    .await?
    {
        AuthedResponse::Ok(resp) => resp,
        AuthedResponse::RouteRejected { detail } => {
            let reason = detail.unwrap_or_else(|| "HTTP 401".to_string());
            return Err(anyhow!(
                "云端平台当前版本暂不支持该桌面端接口（{reason}），请升级平台服务或前往网页端操作"
            ));
        }
    };

    if !response.status().is_success() {
        let status = response.status();
        let detail = response
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v["error"].as_str().map(str::to_string))
            .unwrap_or_else(|| format!("HTTP {}", status.as_u16()));
        return Err(anyhow!("云端服务返回错误（{detail}）"));
    }
    response
        .json()
        .await
        .map_err(|e| anyhow!("云端响应 JSON 无效：{e}"))
}

pub async fn proxy_public_case_request(
    method: reqwest::Method,
    path_suffix: &str,
    accept_encoding: Option<&str>,
    range: Option<&str>,
    locale: Option<&str>,
) -> Result<reqwest::Response> {
    let Some(mut state) = read_state()? else {
        return Err(anyhow!("尚未连接云端账号"));
    };
    let origin = normalize_account_origin(&state.account_url)?;
    let client = build_streaming_client(&origin)?;
    match send_authed_response(
        &client,
        &origin,
        &mut state,
        AuthedRequest {
            method,
            path_suffix,
            body: None,
            raw_body: None,
            accept_encoding,
            range,
            locale,
        },
    )
    .await?
    {
        AuthedResponse::Ok(response) => Ok(response),
        AuthedResponse::RouteRejected { .. } => Err(anyhow!(
            "当前云端平台暂不支持桌面端代理访问公开案例，请升级平台服务或前往网页端查看"
        )),
    }
}

pub fn is_valid_literature_proxy_path(method: &reqwest::Method, path: &str) -> bool {
    let trimmed = path.trim_start_matches('/');
    if trimmed.is_empty()
        || trimmed.contains("..")
        || trimmed.contains('\\')
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.contains('\0')
    {
        return false;
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.iter().any(|p| p.is_empty()) {
        return false;
    }
    let valid_paper_id = |id: &str| {
        (2..=80).contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    let valid_pdf_filename = |name: &str| {
        name.ends_with(".pdf")
            && name.len() <= 160
            && name
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    };
    match (method.as_str(), parts.as_slice()) {
        ("GET", ["status" | "papers" | "researchers"]) => true,
        ("GET", ["papers", id]) => valid_paper_id(id),
        ("GET" | "HEAD", ["papers", id, "pdf"]) => valid_paper_id(id),
        ("GET" | "HEAD", ["assets", filename]) => valid_pdf_filename(filename),
        ("GET" | "POST", ["papers", id, "danmaku"]) => valid_paper_id(id),
        ("POST", ["papers", id, "ingest"]) => valid_paper_id(id),
        ("GET" | "POST" | "DELETE", ["library"]) => true,
        ("GET" | "POST" | "PATCH" | "DELETE", ["notes"]) => true,
        ("GET" | "POST", ["comments"]) => true,
        ("GET" | "PATCH", ["profile"]) => true,
        ("POST", ["chat"]) => true,
        _ => false,
    }
}

pub async fn proxy_literature_request(
    method: reqwest::Method,
    literature_path: &str,
    query: Option<&str>,
    raw_body: Option<(Vec<u8>, Option<String>)>,
    range: Option<&str>,
    locale: Option<&str>,
) -> Result<reqwest::Response> {
    if !is_valid_literature_proxy_path(&method, literature_path) {
        return Err(anyhow!("不支持的文献代理路径"));
    }
    let Some(mut state) = read_state()? else {
        return Err(anyhow!("尚未连接云端账号"));
    };
    let origin = normalize_account_origin(&state.account_url)?;
    let client = build_streaming_client(&origin)?;
    let trimmed = literature_path.trim_start_matches('/');
    let path_suffix = match query.filter(|q| !q.is_empty()) {
        Some(q) => format!("/api/platform/local-client/literature/{trimmed}?{q}"),
        None => format!("/api/platform/local-client/literature/{trimmed}"),
    };
    match send_authed_response(
        &client,
        &origin,
        &mut state,
        AuthedRequest {
            method,
            path_suffix: &path_suffix,
            body: None,
            raw_body,
            accept_encoding: None,
            range,
            locale,
        },
    )
    .await?
    {
        AuthedResponse::Ok(resp) => Ok(resp),
        AuthedResponse::RouteRejected { detail } => {
            let reason = detail.unwrap_or_else(|| "HTTP 401".to_string());
            Err(anyhow!(
                "当前云端平台暂不支持桌面端原生文献精读接口（{reason}），请升级平台服务"
            ))
        }
    }
}

pub fn is_valid_admin_proxy_path(method: &reqwest::Method, path: &str) -> bool {
    let trimmed = path.trim_start_matches('/');
    if trimmed.is_empty()
        || trimmed.contains("..")
        || trimmed.contains('\\')
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.contains('\0')
    {
        return false;
    }
    let parts: Vec<&str> = trimmed.split('/').collect();
    if parts.iter().any(|p| p.is_empty()) {
        return false;
    }
    match (method.as_str(), parts.as_slice()) {
        ("GET", ["users"]) => true,
        ("GET", ["users", id]) => is_valid_uuid(id),
        ("POST", ["users", id, action]) => {
            is_valid_uuid(id) && matches!(*action, "note" | "role" | "password" | "delete")
        }
        ("GET" | "POST", ["token-quotas"]) => true,
        ("POST", ["token-quotas", "reconcile"]) => true,
        ("GET" | "POST", ["opencode"]) => true,
        ("GET" | "POST", ["cases"]) => true,
        ("GET" | "DELETE", ["cases", id]) => is_valid_uuid(id),
        ("GET" | "HEAD", ["cases", id, "assets"]) => is_valid_uuid(id),
        ("GET", ["cases", id, "files", file_id]) => is_valid_uuid(id) && is_valid_uuid(file_id),
        ("POST", ["cases", id, action]) => {
            is_valid_uuid(id)
                && matches!(
                    *action,
                    "native" | "files" | "publish" | "unpublish" | "meta" | "order" | "cover"
                )
        }
        _ => false,
    }
}

pub async fn proxy_admin_request(
    method: reqwest::Method,
    admin_path: &str,
    query: Option<&str>,
    raw_body: Option<(Vec<u8>, Option<String>)>,
    accept_encoding: Option<&str>,
    range: Option<&str>,
) -> Result<reqwest::Response> {
    if !is_valid_admin_proxy_path(&method, admin_path) {
        return Err(anyhow!("不支持的管理代理路径"));
    }
    let Some(mut state) = read_state()? else {
        return Err(anyhow!("尚未连接云端账号"));
    };
    let origin = normalize_account_origin(&state.account_url)?;
    let client = build_streaming_client(&origin)?;
    let trimmed = admin_path.trim_start_matches('/');
    let path_suffix = match query.filter(|q| !q.is_empty()) {
        Some(q) => format!("/api/platform/local-client/admin/{trimmed}?{q}"),
        None => format!("/api/platform/local-client/admin/{trimmed}"),
    };
    match send_authed_response(
        &client,
        &origin,
        &mut state,
        AuthedRequest {
            method,
            path_suffix: &path_suffix,
            body: None,
            raw_body,
            accept_encoding,
            range,
            locale: None,
        },
    )
    .await?
    {
        AuthedResponse::Ok(resp) => Ok(resp),
        AuthedResponse::RouteRejected { detail } => {
            let reason = detail.unwrap_or_else(|| "HTTP 401".to_string());
            Err(anyhow!(
                "云端平台当前版本暂不支持该桌面端管理接口（{reason}），请升级平台服务或前往网页端操作"
            ))
        }
    }
}

pub async fn fetch_quota() -> Result<Value> {
    send_authed_json(
        reqwest::Method::GET,
        "/api/platform/local-client/quota",
        None,
    )
    .await
}

pub async fn send_node_heartbeat(payload: Value) -> Result<Option<String>> {
    let Ok(Some(_)) = read_state() else {
        return Ok(None);
    };
    let res = send_authed_json(
        reqwest::Method::POST,
        "/api/platform/local-client/nodes/heartbeat",
        Some(payload),
    )
    .await?;
    let node_id = res["nodeId"].as_str().map(str::to_string);
    if let Some(id) = &node_id {
        if let Ok(Some(mut st)) = read_state() {
            let changed = st.node_id.as_deref() != Some(id.as_str()) || st.offline;
            st.node_id = Some(id.clone());
            st.offline = false;
            st.last_error = None;
            if changed {
                let _ = save_state(&st);
            }
        }
    }
    Ok(node_id)
}

pub async fn fetch_history_index() -> Result<Value> {
    send_authed_json(
        reqwest::Method::GET,
        "/api/platform/local-client/history",
        None,
    )
    .await
}

pub async fn archive_history_item(payload: Value) -> Result<Value> {
    send_authed_json(
        reqwest::Method::POST,
        "/api/platform/local-client/history",
        Some(payload),
    )
    .await
}

pub async fn delete_history_item(id: &str) -> Result<Value> {
    send_authed_json(
        reqwest::Method::DELETE,
        &format!(
            "/api/platform/local-client/history/{}",
            urlencoding::encode(id)
        ),
        None,
    )
    .await
}

pub async fn list_devices() -> Result<Value> {
    send_authed_json(
        reqwest::Method::GET,
        "/api/platform/local-client/devices",
        None,
    )
    .await
}

pub async fn revoke_device(id: &str) -> Result<Value> {
    let data = send_authed_json(
        reqwest::Method::DELETE,
        &format!(
            "/api/platform/local-client/devices/{}",
            urlencoding::encode(id)
        ),
        None,
    )
    .await?;
    if data["revokedCurrent"].as_bool() == Some(true) {
        let _ = remove_local_credentials();
    }
    Ok(data)
}

pub fn build_paper_tracking_path(subpath: &str, raw_query: Option<&str>) -> Result<String> {
    let trimmed = subpath.trim_matches('/');
    if !trimmed.is_empty() {
        for seg in trimmed.split('/') {
            if seg.is_empty()
                || seg == "."
                || seg == ".."
                || seg.contains('\\')
                || seg.chars().any(|c| c.is_control() || c.is_whitespace())
            {
                return Err(anyhow!("论文追踪接口路径无效"));
            }
        }
    }
    let mut path = if trimmed.is_empty() {
        "/api/platform/local-client/paper-tracking".to_string()
    } else {
        format!("/api/platform/local-client/paper-tracking/{trimmed}")
    };
    if let Some(q) = raw_query.map(str::trim).filter(|q| !q.is_empty()) {
        if q.chars().any(|c| c.is_control()) {
            return Err(anyhow!("论文追踪查询参数无效"));
        }
        path.push('?');
        path.push_str(q);
    }
    Ok(path)
}

pub async fn proxy_paper_tracking(
    method: reqwest::Method,
    subpath: &str,
    raw_query: Option<&str>,
    body: Option<Value>,
    locale: Option<&str>,
) -> Result<Value> {
    let path = build_paper_tracking_path(subpath, raw_query)?;
    send_authed_json_with_locale(method, &path, body, locale).await
}

pub async fn disconnect() -> Result<()> {
    if let Ok(Some(state)) = read_state() {
        if let Ok(origin) = normalize_account_origin(&state.account_url) {
            if let Ok(client) = build_client(&origin) {
                let _ = client
                    .post(format!("{origin}/api/platform/local-client/revoke"))
                    .bearer_auth(&state.token)
                    .send()
                    .await;
            }
        }
    }
    remove_local_credentials()
}

pub fn start_authorize(
    account_url: &str,
    callback_origin: &str,
    device_name: &str,
) -> Result<String> {
    let origin = normalize_account_origin(account_url)?;
    let callback_base = normalize_origin(callback_origin)?;
    let callback_parsed = reqwest::Url::parse(&callback_base)?;
    if callback_parsed.scheme() != "http" || !is_loopback_origin(&callback_parsed) {
        return Err(anyhow!("回调地址必须为本机回环 HTTP 源地址"));
    }
    let redirect_uri = format!("{callback_base}/api/platform-gateway/callback");
    let state = random_base64url_43();
    let verifier = random_base64url_43();
    let challenge = pkce_challenge(&verifier);

    let pending = PendingAuthorize {
        account_url: origin.clone(),
        redirect_uri: redirect_uri.clone(),
        state: state.clone(),
        verifier,
        created_at: Instant::now(),
    };
    let slot = PENDING_AUTH.get_or_init(|| Mutex::new(None));
    let mut guard = slot.lock().map_err(|_| anyhow!("授权状态锁不可用"))?;
    *guard = Some(pending);

    let clean_device = device_name.trim();
    let device_param = if clean_device.is_empty() {
        "MobileSci Desktop"
    } else {
        clean_device
    };
    Ok(format!(
        "{origin}/api/platform/local-client/authorize?redirect_uri={}&state={}&code_challenge={}&code_challenge_method=S256&device_name={}",
        urlencoding::encode(&redirect_uri),
        urlencoding::encode(&state),
        urlencoding::encode(&challenge),
        urlencoding::encode(device_param),
    ))
}

pub async fn complete_callback(code: &str, state: &str) -> Result<PlatformGatewayStatus> {
    let pending = {
        let slot = PENDING_AUTH.get_or_init(|| Mutex::new(None));
        let mut guard = slot.lock().map_err(|_| anyhow!("授权状态锁不可用"))?;
        let candidate = guard
            .take()
            .ok_or_else(|| anyhow!("没有进行中的本机授权请求，请重新发起登录"))?;
        if candidate.created_at.elapsed() > PENDING_AUTH_TTL {
            return Err(anyhow!("本机授权请求已过期，请重新发起"));
        }
        if candidate.state != state {
            return Err(anyhow!("授权 state 校验失败"));
        }
        candidate
    };

    let client = build_client(&pending.account_url)?;
    let response = client
        .post(format!(
            "{}/api/platform/local-client/exchange",
            pending.account_url
        ))
        .json(&json!({
            "code": code,
            "verifier": pending.verifier,
            "redirectUri": pending.redirect_uri,
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "appVersion": env!("CARGO_PKG_VERSION"),
        }))
        .send()
        .await
        .map_err(|e| anyhow!("无法联系账号服务换取凭据：{e}"))?;

    if !response.status().is_success() {
        let status_code = response.status().as_u16();
        let err_msg = response
            .json::<Value>()
            .await
            .ok()
            .and_then(|v| v["error"].as_str().map(str::to_string))
            .unwrap_or_else(|| format!("HTTP {status_code}"));
        return Err(anyhow!("授权换码失败：{err_msg}"));
    }

    let payload: Value = response
        .json()
        .await
        .map_err(|e| anyhow!("换码响应 JSON 无效：{e}"))?;
    let token = payload["token"]
        .as_str()
        .ok_or_else(|| anyhow!("换码响应缺少凭据"))?;
    let refresh_token = payload["refreshToken"].as_str().map(str::to_string);
    let expires_at = payload["expiresAt"].as_str().map(str::to_string);
    let node_id = payload["nodeId"].as_str().map(str::to_string);
    let user: GatewayUser = serde_json::from_value(payload["user"].clone())
        .map_err(|e| anyhow!("换码响应缺少用户信息：{e}"))?;
    let deep_lit = payload["deepLiteratureUrl"].as_str().map(str::to_string);
    connect_with_details(
        &pending.account_url,
        token,
        refresh_token,
        expires_at,
        node_id,
        Some(user),
        deep_lit,
    )
    .await
}

fn rewrite_gateway_url(origin: &str, raw: Option<&str>) -> String {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(url) if url.starts_with('/') => format!("{origin}{url}"),
        Some(url) => url.to_string(),
        None => format!("{origin}/api/platform/model-gateway/v1"),
    }
}

/// Merge connected platform quota models into OpenCode inline configuration.
pub(crate) fn merge_config(config: &mut Value, model: Option<&str>) -> Result<()> {
    let Some(state) = read_state()? else {
        return Ok(());
    };
    merge_state_into_config(config, &state, model)
}

pub(crate) fn merge_state_into_config(
    config: &mut Value,
    state: &PlatformGatewayState,
    _model: Option<&str>,
) -> Result<()> {
    if !state_has_gateway_policy(state) {
        return Ok(());
    }
    let opencode_free_enabled = state_allows_opencode_free_models(state);
    let config = config
        .as_object_mut()
        .ok_or_else(|| anyhow!("OpenCode inline config must be a JSON object."))?;
    let providers = config
        .entry("provider")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| anyhow!("OpenCode provider config must be a JSON object."))?;

    let mut added_ids: Vec<String> = Vec::new();
    if let Some(src_providers) = state
        .model_config
        .get("provider")
        .and_then(Value::as_object)
    {
        for (id, raw_entry) in src_providers {
            if id == "opencode" && !opencode_free_enabled {
                continue;
            }
            let mut entry = raw_entry.clone();
            if id != "opencode" {
                if let Some(obj) = entry.as_object_mut() {
                    let options = obj
                        .entry("options")
                        .or_insert_with(|| json!({}))
                        .as_object_mut();
                    if let Some(opt) = options {
                        let existing_base = opt
                            .get("baseURL")
                            .and_then(Value::as_str)
                            .map(str::to_string);
                        opt.insert(
                            "baseURL".into(),
                            json!(rewrite_gateway_url(
                                &state.account_url,
                                existing_base.as_deref()
                            )),
                        );
                        opt.insert("apiKey".into(), json!(state.token));
                    }
                    if let Some(models) = obj.get_mut("models").and_then(Value::as_object_mut) {
                        for model_entry in models.values_mut() {
                            if let Some(api_val) = model_entry
                                .pointer("/provider/api")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                            {
                                if let Some(prov) = model_entry
                                    .get_mut("provider")
                                    .and_then(Value::as_object_mut)
                                {
                                    prov.insert(
                                        "api".into(),
                                        json!(rewrite_gateway_url(
                                            &state.account_url,
                                            Some(&api_val)
                                        )),
                                    );
                                }
                            }
                        }
                    }
                }
            }
            providers.insert(id.clone(), entry);
            added_ids.push(id.clone());
        }
    }

    if !opencode_free_enabled {
        providers.remove("opencode");
        if let Some(existing) = config
            .get_mut("enabled_providers")
            .and_then(Value::as_array_mut)
        {
            existing.retain(|v| v.as_str() != Some("opencode"));
        }
        match config.get_mut("disabled_providers") {
            Some(Value::Array(disabled)) => {
                if !disabled.iter().any(|v| v.as_str() == Some("opencode")) {
                    disabled.push(json!("opencode"));
                }
            }
            _ => {
                config.insert("disabled_providers".into(), json!(["opencode"]));
            }
        }
    } else if let Some(disabled) = config
        .get_mut("disabled_providers")
        .and_then(Value::as_array_mut)
    {
        disabled.retain(|v| v.as_str() != Some("opencode"));
    }

    if let Some(existing) = config
        .get_mut("enabled_providers")
        .and_then(Value::as_array_mut)
    {
        let seen: BTreeSet<String> = existing
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();
        for id in &added_ids {
            if !seen.contains(id) {
                existing.push(json!(id));
            }
        }
    }

    for key in ["model", "small_model"] {
        if config
            .get(key)
            .and_then(Value::as_str)
            .is_some_and(|cur| is_blocked_opencode_model(cur, state, opencode_free_enabled))
        {
            config.remove(key);
        }
        if config.get(key).is_none() {
            if let Some(default_model) = state
                .model_config
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !is_blocked_opencode_model(default_model, state, opencode_free_enabled) {
                    config.insert(key.into(), json!(default_model));
                }
            }
        }
    }
    config.insert("share".into(), json!("disabled"));
    Ok(())
}

/// Preferred `(base_url, api_key, model)` for the metabolomics Python engine's
/// OpenAI-compatible client, honoring `model_config.model` when it references
/// an enabled gateway provider.
pub(crate) fn metabolomics_llm_env() -> Option<(String, String, String)> {
    let state = read_state().ok()??;
    metabolomics_llm_env_from_state(&state)
}

fn metabolomics_llm_env_from_state(
    state: &PlatformGatewayState,
) -> Option<(String, String, String)> {
    if !state.gateway_enabled || state.token.trim().is_empty() {
        return None;
    }
    let providers = state.model_config.get("provider")?.as_object()?;
    if let Some(preferred) = state.model_config.get("model").and_then(Value::as_str) {
        if let Some((prov_id, model_id)) = preferred.split_once('/') {
            let prov_id = prov_id.trim();
            let model_id = model_id.trim();
            if prov_id != "opencode" && !model_id.is_empty() {
                if let Some(entry) = providers.get(prov_id) {
                    let in_models = entry
                        .get("models")
                        .and_then(Value::as_object)
                        .is_some_and(|m| m.contains_key(model_id));
                    let in_whitelist = entry
                        .get("whitelist")
                        .and_then(Value::as_array)
                        .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some(model_id)));
                    if in_models || in_whitelist {
                        let raw_base = entry.pointer("/options/baseURL").and_then(Value::as_str);
                        let base_url = rewrite_gateway_url(&state.account_url, raw_base);
                        return Some((
                            base_url.trim_end_matches('/').to_string(),
                            state.token.clone(),
                            model_id.to_string(),
                        ));
                    }
                }
            }
        }
    }
    for (id, entry) in providers {
        if id == "opencode" {
            continue;
        }
        let Some(model) = entry
            .get("whitelist")
            .and_then(Value::as_array)
            .and_then(|arr| arr.iter().find_map(Value::as_str))
            .or_else(|| {
                entry
                    .get("models")
                    .and_then(Value::as_object)
                    .and_then(|m| m.keys().next().map(String::as_str))
            })
        else {
            continue;
        };
        let raw_base = entry.pointer("/options/baseURL").and_then(Value::as_str);
        let base_url = rewrite_gateway_url(&state.account_url, raw_base);
        return Some((
            base_url.trim_end_matches('/').to_string(),
            state.token.clone(),
            model.to_string(),
        ));
    }
    None
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct PlatformDiscoverModel {
    pub id: String,
    pub provider: String,
    pub provider_name: String,
    pub model: String,
    pub label: String,
    pub base_url: Option<String>,
    pub api_key: String,
    pub supports_temperature: bool,
    pub is_free: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct PlatformDiscoverCatalog {
    pub default_model: Option<String>,
    pub discover_default_model: Option<String>,
    pub models: Vec<PlatformDiscoverModel>,
}

/// Connected platform models (including enabled free models) and default routing
/// for local paper discovery AI features.
pub(crate) fn discover_catalog() -> Option<PlatformDiscoverCatalog> {
    let state = read_state().ok()??;
    discover_catalog_from_state(&state)
}

fn discover_catalog_from_state(state: &PlatformGatewayState) -> Option<PlatformDiscoverCatalog> {
    if !state.gateway_enabled || state.token.trim().is_empty() {
        return None;
    }
    let providers = state.model_config.get("provider")?.as_object()?;
    let ordered_ids: Vec<String> = state
        .model_config
        .get("enabled_providers")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::to_string)
                .collect()
        })
        .filter(|list: &Vec<String>| !list.is_empty())
        .unwrap_or_else(|| providers.keys().cloned().collect());

    let mut models = Vec::new();
    let mut seen = BTreeSet::new();
    for prov_id in ordered_ids {
        let Some(entry) = providers.get(&prov_id) else {
            continue;
        };
        if prov_id == "opencode" {
            if let Some(whitelist) = entry.get("whitelist").and_then(Value::as_array) {
                for mid in whitelist.iter().filter_map(Value::as_str) {
                    let mid = mid.trim();
                    if mid.is_empty() {
                        continue;
                    }
                    let full_id = format!("opencode/{mid}");
                    if !seen.insert(full_id.clone()) {
                        continue;
                    }
                    models.push(PlatformDiscoverModel {
                        id: full_id,
                        provider: "opencode".to_string(),
                        provider_name: "免费模型".to_string(),
                        model: mid.to_string(),
                        label: mid.to_string(),
                        base_url: None,
                        api_key: String::new(),
                        supports_temperature: true,
                        is_free: true,
                    });
                }
            }
            continue;
        }
        let provider_name = entry
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&prov_id)
            .to_string();
        let raw_base = entry.pointer("/options/baseURL").and_then(Value::as_str);
        let base_url = rewrite_gateway_url(&state.account_url, raw_base)
            .trim_end_matches('/')
            .to_string();
        let models_obj = entry.get("models").and_then(Value::as_object);
        let model_ids: Vec<String> = entry
            .get("whitelist")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .filter(|list: &Vec<String>| !list.is_empty())
            .or_else(|| models_obj.map(|obj| obj.keys().cloned().collect()))
            .unwrap_or_default();
        for mid in model_ids {
            let full_id = format!("{prov_id}/{mid}");
            if !seen.insert(full_id.clone()) {
                continue;
            }
            let meta = models_obj.and_then(|obj| obj.get(&mid));
            let label = meta
                .and_then(|m| m.get("name"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&mid)
                .to_string();
            let supports_temperature = meta
                .and_then(|m| m.get("temperature"))
                .and_then(Value::as_bool)
                .unwrap_or(true);
            models.push(PlatformDiscoverModel {
                id: full_id,
                provider: prov_id.clone(),
                provider_name: provider_name.clone(),
                model: mid,
                label,
                base_url: Some(base_url.clone()),
                api_key: state.token.clone(),
                supports_temperature,
                is_free: false,
            });
        }
    }
    if models.is_empty() {
        return None;
    }
    let default_model = state
        .model_config
        .get("model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let discover_default_model = state
        .model_config
        .get("discover_model")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    Some(PlatformDiscoverCatalog {
        default_model,
        discover_default_model,
        models,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_origin_allows_https_and_loopback_http_only() {
        assert_eq!(
            normalize_origin("https://research.example.org/").unwrap(),
            "https://research.example.org"
        );
        assert_eq!(
            normalize_origin("http://localhost:5300").unwrap(),
            "http://localhost:5300"
        );
        assert_eq!(
            normalize_origin("http://127.0.0.1:4791/").unwrap(),
            "http://127.0.0.1:4791"
        );
        assert!(normalize_origin("http://192.168.1.5:5300").is_err());
        assert!(normalize_origin("https://user:pass@research.example.org").is_err());
        assert!(normalize_origin("https://research.example.org/path").is_err());
    }

    #[test]
    fn normalize_account_origin_allows_explicit_env_http_staging_only() {
        if crate::test_support::run_isolated(
            "local::platform_gateway::tests::normalize_account_origin_allows_explicit_env_http_staging_only",
            &["ORX_ACCOUNT_URL", "ORX_ALLOW_INSECURE_HTTP"],
        ) {
            return;
        }
        std::env::set_var("ORX_ACCOUNT_URL", "http://101.42.117.250:20281");
        std::env::remove_var("ORX_ALLOW_INSECURE_HTTP");
        assert_eq!(
            normalize_account_origin("http://101.42.117.250:20281/").unwrap(),
            "http://101.42.117.250:20281"
        );
        assert!(normalize_account_origin("http://192.168.1.5:5300").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn windows_credential_manager_round_trips_and_clears_secrets() {
        if crate::test_support::run_isolated(
            "local::platform_gateway::tests::windows_credential_manager_round_trips_and_clears_secrets",
            &["ORX_DATA_DIR"],
        ) {
            return;
        }
        let temp = std::env::temp_dir().join(format!("orx-wincred-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp).unwrap();
        std::env::set_var("ORX_DATA_DIR", &temp);

        win_cred::write_secrets("access-token-1234567890", Some("refresh-token-xyz")).unwrap();
        let read_back = win_cred::read_secrets();
        assert_eq!(
            read_back,
            Some((
                "access-token-1234567890".to_string(),
                Some("refresh-token-xyz".to_string())
            ))
        );

        win_cred::delete_secrets();
        assert_eq!(win_cred::read_secrets(), None);
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn pkce_random_is_43_char_base64url_with_full_sha256_entropy() {
        let a = random_base64url_43();
        let b = random_base64url_43();
        assert_eq!(a.len(), 43);
        assert_eq!(b.len(), 43);
        assert_ne!(a, b);
    }

    #[test]
    fn merge_state_into_config_injects_gateway_base_url_and_token() {
        let state = PlatformGatewayState {
            account_url: "https://research.example.org".into(),
            token: "T".repeat(43),
            refresh_token: None,
            expires_at: None,
            node_id: None,
            user: GatewayUser {
                id: "u1".into(),
                email: "alice@example.org".into(),
                name: "Alice".into(),
                is_admin: false,
            },
            deep_literature_url: None,
            gateway_enabled: true,
            model_config: json!({
                "enabled_providers": ["moonshotai-cn"],
                "model": "moonshotai-cn/kimi-k2.6",
                "small_model": "moonshotai-cn/kimi-k2.6",
                "provider": {
                    "moonshotai-cn": {
                        "name": "平台额度模型",
                        "npm": "@ai-sdk/openai-compatible",
                        "options": {
                            "baseURL": "/api/platform/model-gateway/v1",
                            "apiKey": ""
                        },
                        "whitelist": ["kimi-k2.6"],
                        "models": {
                            "kimi-k2.6": {
                                "name": "Kimi K2.6",
                                "provider": {
                                    "npm": "@ai-sdk/openai-compatible",
                                    "api": "/api/platform/model-gateway/v1"
                                }
                            }
                        }
                    }
                }
            }),
            synced_at_ms: 1,
            offline: false,
            last_error: None,
        };
        let mut config = json!({
            "enabled_providers": ["openai"]
        });
        merge_state_into_config(&mut config, &state, None).unwrap();
        assert_eq!(
            config["provider"]["moonshotai-cn"]["options"]["baseURL"],
            "https://research.example.org/api/platform/model-gateway/v1"
        );
        assert_eq!(
            config["provider"]["moonshotai-cn"]["options"]["apiKey"],
            "T".repeat(43)
        );
        assert_eq!(
            config["provider"]["moonshotai-cn"]["models"]["kimi-k2.6"]["provider"]["api"],
            "https://research.example.org/api/platform/model-gateway/v1"
        );
        let enabled = config["enabled_providers"].as_array().unwrap();
        assert!(enabled.iter().any(|v| v == "openai"));
        assert!(enabled.iter().any(|v| v == "moonshotai-cn"));
        assert_eq!(config["model"], "moonshotai-cn/kimi-k2.6");
        assert_eq!(config["share"], "disabled");
    }

    #[test]
    fn merge_state_into_config_disables_opencode_free_models_when_backend_switch_is_off() {
        let state = PlatformGatewayState {
            account_url: "https://research.example.org".into(),
            token: "T".repeat(43),
            refresh_token: None,
            expires_at: None,
            node_id: None,
            user: GatewayUser {
                id: "u1".into(),
                email: "alice@example.org".into(),
                name: "Alice".into(),
                is_admin: false,
            },
            deep_literature_url: None,
            gateway_enabled: true,
            model_config: json!({
                "enabled_providers": ["moonshotai-cn"],
                "model": "moonshotai-cn/kimi-k2.6",
                "small_model": "moonshotai-cn/kimi-k2.6",
                "provider": {
                    "moonshotai-cn": {
                        "name": "平台额度模型",
                        "npm": "@ai-sdk/openai-compatible",
                        "options": {
                            "baseURL": "/api/platform/model-gateway/v1",
                            "apiKey": ""
                        },
                        "whitelist": ["kimi-k2.6"],
                        "models": {
                            "kimi-k2.6": { "name": "Kimi K2.6" }
                        }
                    }
                }
            }),
            synced_at_ms: 1,
            offline: false,
            last_error: None,
        };

        let mut empty = json!({});
        merge_state_into_config(&mut empty, &state, None).unwrap();
        assert_eq!(empty["disabled_providers"], json!(["opencode"]));
        assert!(empty["provider"].get("opencode").is_none());
        assert_eq!(empty["model"], "moonshotai-cn/kimi-k2.6");
        assert_eq!(empty["small_model"], "moonshotai-cn/kimi-k2.6");

        let mut existing = json!({
            "enabled_providers": ["opencode", "openai"],
            "provider": {
                "opencode": { "whitelist": ["big-pickle"] }
            },
            "model": "opencode/big-pickle",
            "small_model": "opencode/big-pickle"
        });
        merge_state_into_config(&mut existing, &state, None).unwrap();
        assert_eq!(existing["disabled_providers"], json!(["opencode"]));
        assert!(existing["provider"].get("opencode").is_none());
        let enabled = existing["enabled_providers"].as_array().unwrap();
        assert!(!enabled.iter().any(|v| v == "opencode"));
        assert!(enabled.iter().any(|v| v == "openai"));
        assert!(enabled.iter().any(|v| v == "moonshotai-cn"));
        assert_eq!(existing["model"], "moonshotai-cn/kimi-k2.6");
        assert_eq!(existing["small_model"], "moonshotai-cn/kimi-k2.6");
    }

    #[test]
    fn merge_state_into_config_enables_only_whitelisted_free_models_when_backend_switch_is_on() {
        let state = PlatformGatewayState {
            account_url: "https://research.example.org".into(),
            token: "T".repeat(43),
            refresh_token: None,
            expires_at: None,
            node_id: None,
            user: GatewayUser {
                id: "u1".into(),
                email: "alice@example.org".into(),
                name: "Alice".into(),
                is_admin: false,
            },
            deep_literature_url: None,
            gateway_enabled: true,
            model_config: json!({
                "enabled_providers": ["moonshotai-cn", "opencode"],
                "model": "moonshotai-cn/kimi-k2.6",
                "small_model": "moonshotai-cn/kimi-k2.6",
                "provider": {
                    "moonshotai-cn": {
                        "name": "平台额度模型",
                        "npm": "@ai-sdk/openai-compatible",
                        "options": {
                            "baseURL": "/api/platform/model-gateway/v1",
                            "apiKey": ""
                        },
                        "whitelist": ["kimi-k2.6"],
                        "models": {
                            "kimi-k2.6": { "name": "Kimi K2.6" }
                        }
                    },
                    "opencode": {
                        "whitelist": ["hy4-flash-free"]
                    }
                }
            }),
            synced_at_ms: 1,
            offline: false,
            last_error: None,
        };

        let mut config = json!({
            "disabled_providers": ["opencode"],
            "provider": {
                "opencode": { "whitelist": ["big-pickle"] }
            },
            "model": "opencode/big-pickle"
        });
        merge_state_into_config(&mut config, &state, None).unwrap();
        assert_eq!(config["disabled_providers"], json!([]));
        assert_eq!(
            config["provider"]["opencode"]["whitelist"],
            json!(["hy4-flash-free"])
        );
        assert_eq!(config["model"], "moonshotai-cn/kimi-k2.6");
    }

    #[test]
    fn merge_state_into_config_handles_empty_providers_and_rejects_undefined_default() {
        let state = PlatformGatewayState {
            account_url: "https://research.example.org".into(),
            token: "T".repeat(43),
            refresh_token: None,
            expires_at: None,
            node_id: None,
            user: GatewayUser {
                id: "u1".into(),
                email: "alice@example.org".into(),
                name: "Alice".into(),
                is_admin: false,
            },
            deep_literature_url: None,
            gateway_enabled: true,
            model_config: json!({
                "enabled_providers": [],
                "model": "opencode/undefined",
                "small_model": "opencode/undefined",
                "provider": {}
            }),
            synced_at_ms: 1,
            offline: false,
            last_error: None,
        };

        let mut config = json!({});
        merge_state_into_config(&mut config, &state, None).unwrap();
        assert_eq!(config["disabled_providers"], json!(["opencode"]));
        assert!(config.get("model").is_none());
        assert!(config.get("small_model").is_none());
        assert!(config["provider"].get("opencode").is_none());
    }

    #[test]
    fn start_authorize_builds_valid_pkce_request() {
        let url = start_authorize(
            "https://research.example.org",
            "http://127.0.0.1:4791",
            "My Mac",
        )
        .unwrap();
        assert!(
            url.starts_with("https://research.example.org/api/platform/local-client/authorize?")
        );
        assert!(url.contains("code_challenge_method=S256"));
        assert!(url.contains(
            "redirect_uri=http%3A%2F%2F127.0.0.1%3A4791%2Fapi%2Fplatform-gateway%2Fcallback"
        ));
    }

    #[tokio::test]
    async fn refresh_preserves_state_when_cloud_is_unreachable() {
        let temp = std::env::temp_dir().join(format!("orx-gw-offline-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp).unwrap();
        if crate::test_support::run_isolated(
            "local::platform_gateway::tests::refresh_preserves_state_when_cloud_is_unreachable",
            &["ORX_DATA_DIR"],
        ) {
            return;
        }
        std::env::set_var("ORX_DATA_DIR", &temp);
        let st = PlatformGatewayState {
            account_url: "http://127.0.0.1:59999".into(),
            token: "T".repeat(43),
            refresh_token: Some("R".repeat(43)),
            expires_at: None,
            node_id: None,
            user: GatewayUser {
                id: "u-offline".into(),
                email: "offline@example.org".into(),
                name: "Offline".into(),
                is_admin: false,
            },
            deep_literature_url: None,
            gateway_enabled: true,
            model_config: json!({}),
            synced_at_ms: 1,
            offline: false,
            last_error: None,
        };
        save_state(&st).unwrap();
        let refreshed = refresh().await.unwrap();
        assert!(refreshed.connected);
        assert!(refreshed.offline);
        assert!(refreshed.last_error.is_some());
        assert!(read_state().unwrap().is_some());
        let _ = remove_local_credentials();
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[tokio::test]
    async fn revoke_current_device_and_unauthorized_api_call_clear_local_credentials() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        if crate::test_support::run_isolated(
            "local::platform_gateway::tests::revoke_current_device_and_unauthorized_api_call_clear_local_credentials",
            &["ORX_DATA_DIR"],
        ) {
            return;
        }
        let temp = std::env::temp_dir().join(format!("orx-gw-revoke-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp).unwrap();
        std::env::set_var("ORX_DATA_DIR", &temp);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let (status, body) =
                    if req.starts_with("DELETE /api/platform/local-client/devices/dev-current ") {
                        ("200 OK", r#"{"ok":true,"revokedCurrent":true}"#)
                    } else {
                        (
                            "401 Unauthorized",
                            r#"{"error":"本地客户端令牌已过期或已撤销"}"#,
                        )
                    };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });

        let base_state = PlatformGatewayState {
            account_url: format!("http://127.0.0.1:{port}"),
            token: "T".repeat(43),
            refresh_token: None,
            expires_at: None,
            node_id: Some("node-1".into()),
            user: GatewayUser {
                id: "u1".into(),
                email: "alice@example.org".into(),
                name: "Alice".into(),
                is_admin: false,
            },
            deep_literature_url: None,
            gateway_enabled: true,
            model_config: json!({}),
            synced_at_ms: 1,
            offline: false,
            last_error: None,
        };

        save_state(&base_state).unwrap();
        let res = revoke_device("dev-current").await.unwrap();
        assert_eq!(res["revokedCurrent"], true);
        assert!(read_state().unwrap().is_none());

        save_state(&base_state).unwrap();
        let err = list_devices().await.unwrap_err();
        assert!(err.to_string().contains("本地客户端令牌已过期或已撤销"));
        assert!(read_state().unwrap().is_none());

        server.abort();
        let _ = remove_local_credentials();
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn metabolomics_llm_env_prefers_default_model_and_falls_back() {
        let mut state = PlatformGatewayState {
            account_url: "https://mobilesci.example.org".into(),
            token: "tok-secret-123456".into(),
            refresh_token: None,
            expires_at: None,
            node_id: None,
            user: GatewayUser {
                id: "u1".into(),
                email: "u@example.org".into(),
                name: "U".into(),
                is_admin: false,
            },
            deep_literature_url: None,
            gateway_enabled: true,
            model_config: json!({
                "model": "mobilesci/qwen-plus",
                "provider": {
                    "mobilesci": {
                        "options": { "baseURL": "/api/platform/model-gateway/v1" },
                        "whitelist": ["qwen-turbo", "qwen-plus"],
                        "models": { "qwen-turbo": {}, "qwen-plus": {} }
                    }
                }
            }),
            synced_at_ms: 1,
            offline: false,
            last_error: None,
        };
        let (base, key, model) = metabolomics_llm_env_from_state(&state).expect("gateway env");
        assert_eq!(
            base,
            "https://mobilesci.example.org/api/platform/model-gateway/v1"
        );
        assert_eq!(key, "tok-secret-123456");
        assert_eq!(model, "qwen-plus");

        state.model_config["model"] = json!("mobilesci/missing-model");
        let (_, _, fallback_model) = metabolomics_llm_env_from_state(&state).expect("fallback env");
        assert_eq!(fallback_model, "qwen-turbo");

        state.gateway_enabled = false;
        assert!(metabolomics_llm_env_from_state(&state).is_none());
    }

    #[test]
    fn discover_catalog_lists_gateway_and_free_models_with_defaults() {
        let state = PlatformGatewayState {
            account_url: "https://mobilesci.example.org".into(),
            token: "tok-secret-123456".into(),
            refresh_token: None,
            expires_at: None,
            node_id: None,
            user: GatewayUser {
                id: "u1".into(),
                email: "u@example.org".into(),
                name: "U".into(),
                is_admin: false,
            },
            deep_literature_url: None,
            gateway_enabled: true,
            model_config: json!({
                "enabled_providers": ["moonshotai-cn", "opencode"],
                "model": "moonshotai-cn/kimi-k3",
                "discover_model": "opencode/hy4-flash-free",
                "provider": {
                    "moonshotai-cn": {
                        "name": "Moonshot",
                        "options": { "baseURL": "/api/platform/model-gateway/v1" },
                        "whitelist": ["kimi-k3"],
                        "models": {
                            "kimi-k3": {
                                "name": "Kimi K3",
                                "temperature": false
                            }
                        }
                    },
                    "opencode": {
                        "whitelist": ["hy4-flash-free"]
                    }
                }
            }),
            synced_at_ms: 1,
            offline: false,
            last_error: None,
        };
        let cat = discover_catalog_from_state(&state).expect("catalog");
        assert_eq!(cat.default_model.as_deref(), Some("moonshotai-cn/kimi-k3"));
        assert_eq!(
            cat.discover_default_model.as_deref(),
            Some("opencode/hy4-flash-free")
        );
        assert_eq!(cat.models.len(), 2);
        assert_eq!(cat.models[0].id, "moonshotai-cn/kimi-k3");
        assert_eq!(cat.models[0].label, "Kimi K3");
        assert!(!cat.models[0].supports_temperature);
        assert!(!cat.models[0].is_free);
        assert_eq!(
            cat.models[0].base_url.as_deref(),
            Some("https://mobilesci.example.org/api/platform/model-gateway/v1")
        );
        assert_eq!(cat.models[1].id, "opencode/hy4-flash-free");
        assert!(cat.models[1].is_free);
        assert!(cat.models[1].base_url.is_none());
    }

    #[test]
    fn case_proxy_validators_reject_invalid_ids_names_and_ranges() {
        let uuid = "11111111-1111-4111-8111-111111111111";
        assert!(is_valid_uuid(uuid));
        assert!(!is_valid_uuid("not-a-uuid"));
        assert!(!is_valid_uuid("../admin/cases"));

        let good_asset = format!("cover-{}.png", "a".repeat(64));
        assert!(is_valid_case_asset_name(&good_asset));
        assert!(is_valid_case_asset_name(&format!(
            "native-{}.pdf",
            "0".repeat(64)
        )));
        assert!(!is_valid_case_asset_name("../secret.png"));
        assert!(!is_valid_case_asset_name("cover-short.png"));
        assert!(!is_valid_case_asset_name(&format!(
            "other-{}.png",
            "a".repeat(64)
        )));

        assert!(is_valid_range_header("bytes=0-1023"));
        assert!(is_valid_range_header("bytes=128-"));
        assert!(!is_valid_range_header("items=0-1"));
        assert!(!is_valid_range_header("bytes=0-1,2-3"));
        assert!(!is_valid_range_header("bytes=-500"));

        assert!(is_valid_admin_proxy_path(&reqwest::Method::GET, "users"));
        assert!(is_valid_admin_proxy_path(
            &reqwest::Method::GET,
            &format!("users/{uuid}")
        ));
        assert!(is_valid_admin_proxy_path(
            &reqwest::Method::POST,
            &format!("users/{uuid}/note")
        ));
        assert!(is_valid_admin_proxy_path(
            &reqwest::Method::POST,
            &format!("users/{uuid}/role")
        ));
        assert!(is_valid_admin_proxy_path(
            &reqwest::Method::POST,
            "token-quotas/reconcile"
        ));
        assert!(is_valid_admin_proxy_path(&reqwest::Method::GET, "opencode"));
        assert!(is_valid_admin_proxy_path(
            &reqwest::Method::POST,
            &format!("cases/{uuid}/meta")
        ));
        assert!(is_valid_admin_proxy_path(
            &reqwest::Method::DELETE,
            &format!("cases/{uuid}")
        ));
        assert!(!is_valid_admin_proxy_path(
            &reqwest::Method::DELETE,
            &format!("users/{uuid}")
        ));
        assert!(!is_valid_admin_proxy_path(
            &reqwest::Method::GET,
            "../local-client/token"
        ));
        assert!(!is_valid_admin_proxy_path(
            &reqwest::Method::POST,
            "cases/not-a-uuid/publish"
        ));
    }

    #[tokio::test]
    async fn route_401_with_valid_session_preserves_credentials_and_skips_refresh() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        if crate::test_support::run_isolated(
            "local::platform_gateway::tests::route_401_with_valid_session_preserves_credentials_and_skips_refresh",
            &["ORX_DATA_DIR"],
        ) {
            return;
        }
        let temp = std::env::temp_dir().join(format!("orx-gw-route401-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp).unwrap();
        std::env::set_var("ORX_DATA_DIR", &temp);

        let refresh_hits = Arc::new(AtomicUsize::new(0));
        let refresh_hits_srv = refresh_hits.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let (status, body) = if req.starts_with("POST /api/platform/local-client/refresh ")
                {
                    refresh_hits_srv.fetch_add(1, Ordering::SeqCst);
                    ("500 Internal Server Error", r#"{"error":"unexpected"}"#)
                } else if req.starts_with("GET /api/platform/local-client/session ") {
                    (
                        "200 OK",
                        r#"{"user":{"id":"u1","email":"alice@example.org","name":"Alice","isAdmin":false},"nodeId":"node-1"}"#,
                    )
                } else {
                    ("401 Unauthorized", r#"{"error":"请先登录"}"#)
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });

        let state = PlatformGatewayState {
            account_url: format!("http://127.0.0.1:{port}"),
            token: "T".repeat(43),
            refresh_token: Some("R".repeat(43)),
            expires_at: None,
            node_id: Some("node-1".into()),
            user: GatewayUser {
                id: "u1".into(),
                email: "alice@example.org".into(),
                name: "Alice".into(),
                is_admin: false,
            },
            deep_literature_url: None,
            gateway_enabled: true,
            model_config: json!({}),
            synced_at_ms: 1,
            offline: false,
            last_error: None,
        };
        save_state(&state).unwrap();

        let case_err = proxy_public_case_request(
            reqwest::Method::GET,
            "/api/platform/local-client/cases",
            None,
            None,
            None,
        )
        .await
        .unwrap_err();
        assert!(case_err.to_string().contains("暂不支持桌面端代理"));
        assert!(read_state().unwrap().is_some());

        let devices_err = list_devices().await.unwrap_err();
        assert!(devices_err.to_string().contains("暂不支持该桌面端接口"));
        assert!(read_state().unwrap().is_some());
        assert_eq!(refresh_hits.load(Ordering::SeqCst), 0);

        server.abort();
        let _ = remove_local_credentials();
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[tokio::test]
    async fn refresh_transient_failure_after_401_preserves_rotated_credentials() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        if crate::test_support::run_isolated(
            "local::platform_gateway::tests::refresh_transient_failure_after_401_preserves_rotated_credentials",
            &["ORX_DATA_DIR"],
        ) {
            return;
        }
        let temp = std::env::temp_dir().join(format!("orx-gw-ref503-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp).unwrap();
        std::env::set_var("ORX_DATA_DIR", &temp);

        let session_calls = Arc::new(AtomicUsize::new(0));
        let session_calls_srv = session_calls.clone();
        let new_token = "N".repeat(43);
        let new_refresh = "M".repeat(43);
        let refresh_body = format!(
            r#"{{"token":"{new_token}","refreshToken":"{new_refresh}","expiresAt":"2030-01-01T00:00:00Z"}}"#
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let (status, body) = if req.starts_with("POST /api/platform/local-client/refresh ")
                {
                    ("200 OK", refresh_body.clone())
                } else if req.starts_with("GET /api/platform/local-client/session ") {
                    let count = session_calls_srv.fetch_add(1, Ordering::SeqCst);
                    if count == 0 {
                        (
                            "401 Unauthorized",
                            r#"{"error":"本地客户端令牌已过期或已撤销"}"#.to_string(),
                        )
                    } else {
                        ("503 Service Unavailable", r#"{"error":"busy"}"#.to_string())
                    }
                } else {
                    ("404 Not Found", "{}".to_string())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });

        let state = PlatformGatewayState {
            account_url: format!("http://127.0.0.1:{port}"),
            token: "T".repeat(43),
            refresh_token: Some("R".repeat(43)),
            expires_at: None,
            node_id: Some("node-1".into()),
            user: GatewayUser {
                id: "u1".into(),
                email: "alice@example.org".into(),
                name: "Alice".into(),
                is_admin: false,
            },
            deep_literature_url: None,
            gateway_enabled: true,
            model_config: json!({}),
            synced_at_ms: 1,
            offline: false,
            last_error: None,
        };
        save_state(&state).unwrap();

        let refreshed = refresh().await.unwrap();
        assert!(refreshed.connected);
        assert!(refreshed.offline);
        let saved = read_state().unwrap().expect("credentials must stay saved");
        assert_eq!(saved.token, new_token);
        assert_eq!(saved.refresh_token.as_deref(), Some(new_refresh.as_str()));
        assert!(saved.offline);

        server.abort();
        let _ = remove_local_credentials();
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[tokio::test]
    async fn genuine_401_on_session_refreshes_and_retries_case_proxy_once() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        if crate::test_support::run_isolated(
            "local::platform_gateway::tests::genuine_401_on_session_refreshes_and_retries_case_proxy_once",
            &["ORX_DATA_DIR"],
        ) {
            return;
        }
        let temp = std::env::temp_dir().join(format!("orx-gw-retry-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp).unwrap();
        std::env::set_var("ORX_DATA_DIR", &temp);

        let new_token = "Q".repeat(43);
        let expected_auth = format!("Bearer {new_token}");
        let expected_auth_lower = expected_auth.to_lowercase();
        let refresh_body = format!(
            r#"{{"token":"{new_token}","refreshToken":"{}"}}"#,
            "P".repeat(43)
        );
        let case_hits = Arc::new(AtomicUsize::new(0));
        let case_hits_srv = case_hits.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let is_new = req.to_lowercase().contains(&expected_auth_lower);
                let (status, body) = if req.starts_with("POST /api/platform/local-client/refresh ")
                {
                    ("200 OK", refresh_body.clone())
                } else if req.starts_with("GET /api/platform/local-client/session ") {
                    if is_new {
                        (
                            "200 OK",
                            r#"{"user":{"id":"u1","email":"alice@example.org","name":"Alice","isAdmin":false},"nodeId":"node-1"}"#.to_string(),
                        )
                    } else {
                        (
                            "401 Unauthorized",
                            r#"{"error":"本地客户端令牌已过期或已撤销"}"#.to_string(),
                        )
                    }
                } else if req.starts_with("GET /api/platform/local-client/cases ") {
                    case_hits_srv.fetch_add(1, Ordering::SeqCst);
                    if is_new {
                        ("200 OK", r#"{"cases":[]}"#.to_string())
                    } else {
                        (
                            "401 Unauthorized",
                            r#"{"error":"本地客户端令牌已过期或已撤销"}"#.to_string(),
                        )
                    }
                } else {
                    ("404 Not Found", "{}".to_string())
                };
                let resp = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes()).await;
            }
        });

        let state = PlatformGatewayState {
            account_url: format!("http://127.0.0.1:{port}"),
            token: "T".repeat(43),
            refresh_token: Some("R".repeat(43)),
            expires_at: None,
            node_id: Some("node-1".into()),
            user: GatewayUser {
                id: "u1".into(),
                email: "alice@example.org".into(),
                name: "Alice".into(),
                is_admin: false,
            },
            deep_literature_url: None,
            gateway_enabled: true,
            model_config: json!({}),
            synced_at_ms: 1,
            offline: false,
            last_error: None,
        };
        save_state(&state).unwrap();

        let resp = proxy_public_case_request(
            reqwest::Method::GET,
            "/api/platform/local-client/cases",
            None,
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        assert_eq!(case_hits.load(Ordering::SeqCst), 2);
        let saved = read_state().unwrap().unwrap();
        assert_eq!(saved.token, new_token);

        server.abort();
        let _ = remove_local_credentials();
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn literature_proxy_path_validation_allows_expected_routes_and_rejects_traversal() {
        assert!(is_valid_literature_proxy_path(
            &reqwest::Method::GET,
            "status"
        ));
        assert!(is_valid_literature_proxy_path(
            &reqwest::Method::GET,
            "papers"
        ));
        assert!(is_valid_literature_proxy_path(
            &reqwest::Method::GET,
            "papers/2501.00001"
        ));
        assert!(is_valid_literature_proxy_path(
            &reqwest::Method::HEAD,
            "papers/2501.00001/pdf"
        ));
        assert!(is_valid_literature_proxy_path(
            &reqwest::Method::GET,
            "assets/2501.00001-abc.pdf"
        ));
        assert!(is_valid_literature_proxy_path(
            &reqwest::Method::POST,
            "papers/2501.00001/danmaku"
        ));
        assert!(is_valid_literature_proxy_path(
            &reqwest::Method::POST,
            "papers/2501.00001/ingest"
        ));
        assert!(is_valid_literature_proxy_path(
            &reqwest::Method::POST,
            "chat"
        ));
        assert!(is_valid_literature_proxy_path(
            &reqwest::Method::PATCH,
            "notes"
        ));
        assert!(is_valid_literature_proxy_path(
            &reqwest::Method::DELETE,
            "library"
        ));
        assert!(is_valid_literature_proxy_path(
            &reqwest::Method::PATCH,
            "profile"
        ));

        assert!(!is_valid_literature_proxy_path(
            &reqwest::Method::GET,
            "../admin/users"
        ));
        assert!(!is_valid_literature_proxy_path(
            &reqwest::Method::GET,
            "assets/not-a-pdf.txt"
        ));
        assert!(!is_valid_literature_proxy_path(
            &reqwest::Method::GET,
            "chat"
        ));
        assert!(!is_valid_literature_proxy_path(
            &reqwest::Method::DELETE,
            "papers/2501.00001"
        ));
        assert!(!is_valid_literature_proxy_path(
            &reqwest::Method::POST,
            "status"
        ));
        assert!(!is_valid_literature_proxy_path(
            &reqwest::Method::GET,
            "papers/bad/path/pdf"
        ));
    }

    #[test]
    fn status_reports_account_url_mismatch_without_touching_store() {
        let prev_account_url = std::env::var_os("ORX_ACCOUNT_URL");
        std::env::set_var("ORX_ACCOUNT_URL", "http://127.0.0.1:4901");

        let staging_state = PlatformGatewayState {
            account_url: "http://127.0.0.1:4900".into(),
            token: "tok-staging-1234567890".into(),
            refresh_token: None,
            expires_at: None,
            node_id: None,
            user: GatewayUser {
                id: "staging-uid".into(),
                email: "owner@research.local".into(),
                name: "Owner".into(),
                is_admin: true,
            },
            deep_literature_url: None,
            gateway_enabled: false,
            model_config: json!({}),
            synced_at_ms: 1,
            offline: false,
            last_error: None,
        };
        let mismatched = status_from_state(Some(&staging_state));
        assert!(mismatched.account_url_mismatch);
        assert_eq!(mismatched.configured_account_url, "http://127.0.0.1:4901");

        let prod_state = PlatformGatewayState {
            account_url: "http://127.0.0.1:4901".into(),
            token: "tok-prod-1234567890".into(),
            user: GatewayUser {
                id: "prod-uid".into(),
                email: "OWNER@research.local".into(),
                name: "Owner".into(),
                is_admin: true,
            },
            ..staging_state
        };
        let matched = status_from_state(Some(&prod_state));
        assert!(!matched.account_url_mismatch);

        match prev_account_url {
            Some(v) => std::env::set_var("ORX_ACCOUNT_URL", v),
            None => std::env::remove_var("ORX_ACCOUNT_URL"),
        }
    }

    #[test]
    fn paper_tracking_path_validates_and_builds_namespace() {
        assert_eq!(
            build_paper_tracking_path("", None).unwrap(),
            "/api/platform/local-client/paper-tracking"
        );
        assert_eq!(
            build_paper_tracking_path("brief", Some("subscriptionId=abc&mode=daily")).unwrap(),
            "/api/platform/local-client/paper-tracking/brief?subscriptionId=abc&mode=daily"
        );
        assert_eq!(
            build_paper_tracking_path("/subscriptions/123/run/", None).unwrap(),
            "/api/platform/local-client/paper-tracking/subscriptions/123/run"
        );
        assert!(build_paper_tracking_path("../admin/users", None).is_err());
        assert!(build_paper_tracking_path("subscriptions/..\\cases", None).is_err());
        assert!(build_paper_tracking_path("brief", Some("a=1\nb=2")).is_err());
    }
}
