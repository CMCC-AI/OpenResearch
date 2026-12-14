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

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayUser {
    pub id: String,
    pub email: String,
    pub name: String,
    #[serde(default)]
    pub is_admin: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformGatewayState {
    pub account_url: String,
    pub token: String,
    pub user: GatewayUser,
    #[serde(default)]
    pub deep_literature_url: Option<String>,
    #[serde(default)]
    pub gateway_enabled: bool,
    #[serde(default)]
    pub model_config: Value,
    pub synced_at_ms: i64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformGatewayStatus {
    pub connected: bool,
    pub account_url: Option<String>,
    pub user: Option<GatewayUser>,
    pub deep_literature_url: Option<String>,
    pub gateway_enabled: bool,
    pub model_count: usize,
    pub synced_at_ms: Option<i64>,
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

pub fn normalize_origin(raw: &str) -> Result<String> {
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
    if url.scheme() == "http" && !is_loopback_origin(&url) {
        return Err(anyhow!("非本机地址必须使用 HTTPS 连接账号服务"));
    }
    let port = url.port().map(|p| format!(":{p}")).unwrap_or_default();
    let host = url
        .host_str()
        .ok_or_else(|| anyhow!("账号服务地址缺少主机名"))?;
    Ok(format!("{}://{}{}", url.scheme(), host, port))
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

fn random_base64url_43() -> String {
    let mut bytes = [0u8; 32];
    bytes[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    bytes[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    URL_SAFE_NO_PAD.encode(bytes)
}

fn pkce_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

pub fn read_state() -> Result<Option<PlatformGatewayState>> {
    match std::fs::read(path()) {
        Ok(bytes) => {
            let state = serde_json::from_slice::<PlatformGatewayState>(&bytes)
                .map_err(|e| anyhow!("{} 解析失败：{e}", path().display()))?;
            Ok(Some(state))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(anyhow!("无法读取 {}：{e}", path().display())),
    }
}

fn save_state(state: &PlatformGatewayState) -> Result<()> {
    let _lock = WRITE_LOCK
        .lock()
        .map_err(|_| anyhow!("平台网关配置锁不可用"))?;
    std::fs::create_dir_all(crate::store::data_dir())?;
    crate::local::git::atomic_write_with_mode(
        &path(),
        &serde_json::to_vec_pretty(state)?,
        Some(0o600),
    )
}

pub fn status_from_state(state: Option<&PlatformGatewayState>) -> PlatformGatewayStatus {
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
                user: Some(st.user.clone()),
                deep_literature_url: st.deep_literature_url.clone(),
                gateway_enabled: st.gateway_enabled,
                model_count,
                synced_at_ms: Some(st.synced_at_ms),
            }
        }
        None => PlatformGatewayStatus {
            connected: false,
            account_url: None,
            user: None,
            deep_literature_url: None,
            gateway_enabled: false,
            model_count: 0,
            synced_at_ms: None,
        },
    }
}

pub fn status() -> Result<PlatformGatewayStatus> {
    let state = read_state()?;
    Ok(status_from_state(state.as_ref()))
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

async fn fetch_remote_model_config(account_url: &str, token: &str) -> Result<(bool, Value)> {
    let client = build_client(account_url)?;
    let url = format!("{account_url}/api/platform/runner/model-config");
    let response = client
        .get(&url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| anyhow!("无法连接账号服务获取模型配置：{e}"))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok((false, Value::Null));
    }
    if matches!(
        response.status(),
        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
    ) {
        return Err(anyhow!("平台客户端凭据已失效，请重新登录账号"));
    }
    if !response.status().is_success() {
        return Err(anyhow!(
            "账号服务返回异常状态（HTTP {}）",
            response.status().as_u16()
        ));
    }
    let body: Value = response
        .json()
        .await
        .map_err(|e| anyhow!("平台模型配置 JSON 无效：{e}"))?;
    if !body.is_object() {
        return Err(anyhow!("平台模型配置格式无效"));
    }
    Ok((true, body))
}

async fn fetch_remote_session(
    account_url: &str,
    token: &str,
) -> Result<(GatewayUser, Option<String>)> {
    let client = build_client(account_url)?;
    let url = format!("{account_url}/api/platform/local-client/session");
    let response = client
        .get(&url)
        .bearer_auth(token)
        .send()
        .await
        .map_err(|e| anyhow!("无法核验账号会话：{e}"))?;
    if !response.status().is_success() {
        return Err(anyhow!(
            "本地账号会话已失效（HTTP {}）",
            response.status().as_u16()
        ));
    }
    let payload: Value = response
        .json()
        .await
        .map_err(|e| anyhow!("账号会话响应无效：{e}"))?;
    let user: GatewayUser = serde_json::from_value(payload["user"].clone())
        .map_err(|e| anyhow!("账号用户信息字段缺失：{e}"))?;
    let deep_literature_url = payload["deepLiteratureUrl"].as_str().map(str::to_string);
    Ok((user, deep_literature_url))
}

pub async fn connect_with_token(
    account_url: &str,
    token: &str,
    explicit_user: Option<GatewayUser>,
    explicit_deep_lit: Option<String>,
) -> Result<PlatformGatewayStatus> {
    let origin = normalize_origin(account_url)?;
    let token = token.trim();
    if token.len() < 16 {
        return Err(anyhow!("平台客户端令牌无效"));
    }
    let (user, deep_lit) = match explicit_user {
        Some(u) => (u, explicit_deep_lit),
        None => fetch_remote_session(&origin, token).await?,
    };
    let (gateway_enabled, model_config) = fetch_remote_model_config(&origin, token).await?;
    let state = PlatformGatewayState {
        account_url: origin,
        token: token.to_string(),
        user,
        deep_literature_url: deep_lit,
        gateway_enabled,
        model_config,
        synced_at_ms: now_ms(),
    };
    save_state(&state)?;
    Ok(status_from_state(Some(&state)))
}

pub async fn refresh() -> Result<PlatformGatewayStatus> {
    let Some(mut state) = read_state()? else {
        return Ok(status_from_state(None));
    };
    let origin = normalize_origin(&state.account_url)?;
    match fetch_remote_session(&origin, &state.token).await {
        Ok((user, deep_lit)) => {
            state.user = user;
            state.deep_literature_url = deep_lit;
        }
        Err(err) => {
            let _ = std::fs::remove_file(path());
            return Err(err);
        }
    }
    let (gateway_enabled, model_config) = fetch_remote_model_config(&origin, &state.token).await?;
    state.gateway_enabled = gateway_enabled;
    state.model_config = model_config;
    state.synced_at_ms = now_ms();
    save_state(&state)?;
    Ok(status_from_state(Some(&state)))
}

pub async fn fetch_quota() -> Result<Value> {
    let Some(state) = read_state()? else {
        return Err(anyhow!("尚未连接云端账号与额度网关"));
    };
    let origin = normalize_origin(&state.account_url)?;
    let client = build_client(&origin)?;
    let response = client
        .get(format!("{origin}/api/platform/local-client/quota"))
        .bearer_auth(&state.token)
        .send()
        .await
        .map_err(|e| anyhow!("无法读取云端 Token 额度：{e}"))?;
    if !response.status().is_success() {
        return Err(anyhow!(
            "读取云端 Token 额度失败（HTTP {}）",
            response.status().as_u16()
        ));
    }
    response
        .json()
        .await
        .map_err(|e| anyhow!("Token 额度响应无效：{e}"))
}

pub async fn disconnect() -> Result<()> {
    if let Ok(Some(state)) = read_state() {
        if let Ok(origin) = normalize_origin(&state.account_url) {
            if let Ok(client) = build_client(&origin) {
                let _ = client
                    .post(format!("{origin}/api/platform/local-client/revoke"))
                    .bearer_auth(&state.token)
                    .send()
                    .await;
            }
        }
    }
    let _lock = WRITE_LOCK
        .lock()
        .map_err(|_| anyhow!("平台网关配置锁不可用"))?;
    match std::fs::remove_file(path()) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(anyhow!("无法移除本地平台凭据：{e}")),
    }
}

pub fn start_authorize(
    account_url: &str,
    callback_origin: &str,
    device_name: &str,
) -> Result<String> {
    let origin = normalize_origin(account_url)?;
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
    let user: GatewayUser = serde_json::from_value(payload["user"].clone())
        .map_err(|e| anyhow!("换码响应缺少用户信息：{e}"))?;
    let deep_lit = payload["deepLiteratureUrl"].as_str().map(str::to_string);
    connect_with_token(&pending.account_url, token, Some(user), deep_lit).await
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
    if !state.gateway_enabled {
        return Ok(());
    }
    let Some(src_providers) = state
        .model_config
        .get("provider")
        .and_then(Value::as_object)
    else {
        return Ok(());
    };
    if src_providers.is_empty() {
        return Ok(());
    }
    let config = config
        .as_object_mut()
        .ok_or_else(|| anyhow!("OpenCode inline config must be a JSON object."))?;
    let providers = config
        .entry("provider")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| anyhow!("OpenCode provider config must be a JSON object."))?;

    let mut added_ids: Vec<String> = Vec::new();
    for (id, raw_entry) in src_providers {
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
                                    json!(rewrite_gateway_url(&state.account_url, Some(&api_val))),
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

    if config.get("model").is_none() {
        if let Some(default_model) = state.model_config.get("model").and_then(Value::as_str) {
            config.insert("model".into(), json!(default_model));
        }
    }
    if config.get("small_model").is_none() {
        if let Some(small) = state
            .model_config
            .get("small_model")
            .and_then(Value::as_str)
        {
            config.insert("small_model".into(), json!(small));
        }
    }
    config.insert("share".into(), json!("disabled"));
    Ok(())
}

/// First available platform gateway `(provider, base_url, api_key, model)` for
/// local Discover AI briefs & helper LLM tools.
pub(crate) fn first_llm_config() -> Option<(String, String, String, String)> {
    let state = read_state().ok()??;
    if !state.gateway_enabled {
        return None;
    }
    let providers = state.model_config.get("provider")?.as_object()?;
    for (id, entry) in providers {
        if id == "opencode" {
            continue;
        }
        let model = entry
            .get("whitelist")
            .and_then(Value::as_array)
            .and_then(|arr| arr.iter().find_map(Value::as_str))
            .or_else(|| {
                entry
                    .get("models")
                    .and_then(Value::as_object)
                    .and_then(|m| m.keys().next().map(String::as_str))
            })?;
        let raw_base = entry.pointer("/options/baseURL").and_then(Value::as_str);
        let base_url = rewrite_gateway_url(&state.account_url, raw_base);
        return Some((
            id.clone(),
            base_url.trim_end_matches('/').to_string(),
            state.token.clone(),
            model.to_string(),
        ));
    }
    None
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
    fn merge_state_into_config_injects_gateway_base_url_and_token() {
        let state = PlatformGatewayState {
            account_url: "https://research.example.org".into(),
            token: "T".repeat(43),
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
}
