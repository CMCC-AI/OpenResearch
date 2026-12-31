//! Local inference connections owned by OpenResearch, merged into OpenCode at launch.
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use crate::error::{anyhow, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

// ponytail: serialize settings writes across browser tabs; per-file locks if stores become concurrent.
static WRITE_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub name: String,
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
    pub models: BTreeMap<String, usize>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub image_inputs: BTreeMap<String, bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    pub base_url: String,
    #[serde(default)]
    pub api_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Connect {
    pub name: String,
    #[serde(flatten)]
    pub probe: Probe,
    pub model: String,
    pub context_window: usize,
    #[serde(default)]
    pub image_input: Option<bool>,
}

fn path() -> PathBuf {
    crate::store::data_dir().join("local-models.json")
}

pub fn read() -> Result<BTreeMap<String, Connection>> {
    match std::fs::read(path()) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| anyhow!("{} is not valid local model settings ({e}). Fix or remove this file, then re-check OpenCode.", path().display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(anyhow!("Cannot read {}: {e}", path().display())),
    }
}

pub fn list() -> Result<Value> {
    Ok(json!(read()?
        .into_iter()
        .map(|(id, c)| json!({
            "id": id, "name": c.name, "baseUrl": c.base_url,
            "models": c.models, "imageInputs": c.image_inputs,
            "hasApiKey": !c.api_key.is_empty()
        }))
        .collect::<Vec<_>>()))
}

pub fn is_loopback_url(value: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(value) else {
        return false;
    };
    matches!(url.scheme(), "http" | "https")
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none()
        && url.host_str().is_some_and(|host| {
            host == "localhost"
                || host
                    .trim_matches(['[', ']'])
                    .parse::<std::net::IpAddr>()
                    .is_ok_and(|ip| ip.is_loopback())
        })
}

pub async fn discover(req: &Probe) -> Result<Vec<String>> {
    if !is_loopback_url(&req.base_url) {
        return Err(anyhow!(
            "Use an http:// or https:// loopback address, such as http://127.0.0.1:1234/v1."
        ));
    }
    let client = crate::net::remote_client()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(5))
        .build()?;
    let mut request = client.get(format!("{}/models", req.base_url.trim_end_matches('/')));
    if !req.api_key.is_empty() {
        request = request.bearer_auth(&req.api_key);
    }
    let response = request.send().await.map_err(|_| anyhow!("Cannot reach the local server. Start it in your model app, then check the address and try again."))?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        return Err(anyhow!(
            "The local server requires an API key. Enter its key and try again."
        ));
    }
    let response = response.error_for_status().map_err(|e| {
        anyhow!(
            "The local server returned {}. Check that the address ends with /v1.",
            e.status().map(|s| s.as_u16()).unwrap_or(0)
        )
    })?;
    let data: Value = response
        .json()
        .await
        .map_err(|_| anyhow!("The server did not return an OpenAI-compatible model list."))?;
    let models = data
        .get("data")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("The server did not return an OpenAI-compatible model list."))?;
    let ids: Vec<_> = models
        .iter()
        .filter_map(|m| m.get("id").and_then(Value::as_str))
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .collect();
    if ids.is_empty() {
        return Err(anyhow!("The server is running but has no models. Download and load a model in your model app, then check again."));
    }
    Ok(ids)
}

pub async fn connect(req: Connect) -> Result<String> {
    if req.name.trim().is_empty() || req.name.len() > 100 || req.context_window < 4096 {
        return Err(anyhow!(
            "Enter a connection name and a context window of at least 4096 tokens."
        ));
    }
    let models = discover(&req.probe).await?;
    if !models.contains(&req.model) {
        return Err(anyhow!(
            "That model is no longer available. Check the connection again."
        ));
    }
    let _lock = WRITE_LOCK
        .lock()
        .map_err(|_| anyhow!("Local model settings are unavailable."))?;
    let mut connections = read()?;
    let base = req.probe.base_url.trim_end_matches('/').to_owned();
    let id = connections
        .iter()
        .find(|(_, c)| c.base_url == base)
        .map(|(id, _)| id.clone())
        .unwrap_or_else(|| format!("orx-local-{}", uuid::Uuid::new_v4()));
    let connection = connections.entry(id.clone()).or_insert_with(|| Connection {
        name: req.name.clone(),
        base_url: base,
        api_key: req.probe.api_key.clone(),
        models: BTreeMap::new(),
        image_inputs: BTreeMap::new(),
    });
    connection.name = req.name;
    connection.api_key = req.probe.api_key;
    connection
        .models
        .insert(req.model.clone(), req.context_window);
    if let Some(image_input) = req.image_input {
        connection
            .image_inputs
            .insert(req.model.clone(), image_input);
    }
    save(&connections)?;
    Ok(format!("{id}/{}", req.model))
}

fn save(connections: &BTreeMap<String, Connection>) -> Result<()> {
    std::fs::create_dir_all(crate::store::data_dir())?;
    crate::local::git::atomic_write_with_mode(
        &path(),
        &serde_json::to_vec_pretty(connections)?,
        Some(0o600),
    )
}

pub fn remove(id: &str) -> Result<()> {
    let _lock = WRITE_LOCK
        .lock()
        .map_err(|_| anyhow!("Local model settings are unavailable."))?;
    let mut connections = read()?;
    connections.remove(id);
    save(&connections)
}

pub fn prepare_env(cmd: &mut tokio::process::Command, model: Option<&str>) -> Result<()> {
    crate::local::chat::prepare_env(cmd);
    crate::local::opencode::apply_runtime_isolation(cmd);
    let connections = read()?;
    let has_gateway = crate::local::platform_gateway::has_gateway_config();
    if connections.is_empty() && !has_gateway {
        return Ok(());
    }
    let mut config = inline_config(cmd)?;
    if has_gateway {
        crate::local::platform_gateway::merge_config(&mut config, model)?;
    }
    if !connections.is_empty() {
        merge_config(&mut config, &connections, model)?;
    }
    cmd.env("OPENCODE_CONFIG_CONTENT", serde_json::to_string(&config)?);
    Ok(())
}

fn inline_config(cmd: &tokio::process::Command) -> Result<Value> {
    let inline = match cmd
        .as_std()
        .get_envs()
        .find(|(k, _)| *k == "OPENCODE_CONFIG_CONTENT")
    {
        Some((_, Some(value))) => Some(value.to_string_lossy().into_owned()),
        Some((_, None)) => None,
        None => std::env::var("OPENCODE_CONFIG_CONTENT").ok(),
    };
    match inline {
        Some(value) => serde_json::from_str(&value)
            .map_err(|_| anyhow!("OPENCODE_CONFIG_CONTENT must contain a JSON object.")),
        None => Ok(json!({})),
    }
}

/// Makes `actions` ask, leaving a deny the user set standing: a scalar one, or the
/// patterns of an object, whose other commands then ask (an `allow` for every
/// command included; one for a particular pattern stays the user's). The inline
/// config belongs to this one server, and it loads after the config file, which
/// side chats and delegates in the worktree share.
pub(crate) fn merge_permission_asks(
    cmd: &mut tokio::process::Command,
    actions: &[&str],
) -> Result<()> {
    if actions.is_empty() {
        return Ok(());
    }
    let mut config = inline_config(cmd)?;
    let rules = config
        .as_object_mut()
        .ok_or_else(|| anyhow!("OpenCode inline config must be a JSON object."))?
        .entry("permission")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| anyhow!("OpenCode permission config must be a JSON object."))?;
    for action in actions {
        match rules.get_mut(*action) {
            Some(Value::String(rule)) if rule == "deny" => {}
            Some(Value::Object(patterns)) => {
                if patterns.get("*").is_none_or(|rule| rule == "allow") {
                    patterns.insert("*".into(), json!("ask"));
                }
            }
            _ => {
                rules.insert((*action).into(), json!("ask"));
            }
        }
    }
    cmd.env("OPENCODE_CONFIG_CONTENT", serde_json::to_string(&config)?);
    Ok(())
}

pub(crate) fn prepare_generation_env(
    cmd: &mut tokio::process::Command,
    model: Option<&str>,
) -> Result<()> {
    prepare_env(cmd, model)?;
    let Some(model) = model.filter(|model| !model.trim().is_empty()) else {
        return Ok(());
    };
    let mut config = inline_config(cmd)?;
    merge_generation_models(&mut config, model)?;
    cmd.env("OPENCODE_CONFIG_CONTENT", serde_json::to_string(&config)?);
    Ok(())
}

fn merge_generation_models(config: &mut Value, model: &str) -> Result<()> {
    let config = config
        .as_object_mut()
        .ok_or_else(|| anyhow!("OpenCode inline config must be a JSON object."))?;
    let agents = config
        .entry("agents")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| anyhow!("OpenCode agents config must be a JSON object."))?;
    for name in ["title", "compaction"] {
        agents
            .entry(name)
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .ok_or_else(|| anyhow!("OpenCode {name} agent config must be a JSON object."))?
            .insert("model".into(), json!(model));
    }
    Ok(())
}

pub(crate) fn merge_config(
    config: &mut Value,
    connections: &BTreeMap<String, Connection>,
    model: Option<&str>,
) -> Result<()> {
    let config = config
        .as_object_mut()
        .ok_or_else(|| anyhow!("OpenCode inline config must be a JSON object."))?;
    let providers = config
        .entry("provider")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .ok_or_else(|| anyhow!("OpenCode provider config must be a JSON object."))?;
    for (id, c) in connections {
        let models: BTreeMap<_, _> = c
            .models
            .iter()
            .map(|(model, context)| {
                let mut entry = json!({
                    "name": format!("{} · {} (local)", model, c.name),
                    "limit": {"context": context, "output": 4096}
                });
                if let Some(&supports_image) = c.image_inputs.get(model) {
                    let input = if supports_image {
                        json!(["text", "image"])
                    } else {
                        json!(["text"])
                    };
                    entry["modalities"] = json!({
                        "input": input,
                        "output": ["text"]
                    });
                }
                (model.clone(), entry)
            })
            .collect();
        providers.insert(
            id.clone(),
            json!({"npm":"@ai-sdk/openai-compatible", "name":c.name,
            "options":{"baseURL":c.base_url,"apiKey":c.api_key}, "models":models}),
        );
    }
    if let Some(existing) = config
        .get_mut("enabled_providers")
        .and_then(Value::as_array_mut)
    {
        for id in connections.keys() {
            if !existing.iter().any(|v| v.as_str() == Some(id.as_str())) {
                existing.push(json!(id));
            }
        }
    }
    if model.is_some_and(|model| {
        connections
            .keys()
            .any(|id| model.starts_with(&format!("{id}/")))
    }) {
        config.insert("share".into(), json!("disabled"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generation_pins_auxiliary_models_and_preserves_unrelated_config() {
        for model in [
            "orx-local-test/qwen",
            "openrouter/anthropic/claude",
            "custom/model",
        ] {
            let mut config = json!({"model":"global/default","permission":{"bash":"ask"},
                "small_model":"global/small","agents":{"title":{"model":"global/title","hidden":true},
                "compaction":{"model":"global/compact","description":"Keep this"},
                "build":{"model":"global/build"}}});
            merge_generation_models(&mut config, model).unwrap();
            assert_eq!(config["agents"]["title"]["model"], model);
            assert_eq!(config["agents"]["compaction"]["model"], model);
            assert_eq!(config["agents"]["title"]["hidden"], true);
            assert_eq!(config["agents"]["compaction"]["description"], "Keep this");
            assert_eq!(config["agents"]["build"]["model"], "global/build");
            assert_eq!(config["model"], "global/default");
            assert_eq!(config["permission"]["bash"], "ask");
            assert_eq!(config["small_model"], "global/small");
        }
    }

    #[test]
    fn asks_join_the_inline_config_without_replacing_it() {
        let mut cmd = tokio::process::Command::new("opencode");
        cmd.env(
            "OPENCODE_CONFIG_CONTENT",
            json!({"model":"a/b","permission":{
                "edit":"deny", "webfetch":"allow", "bash":{"git push *":"deny"},
                "external_directory":{"*":"allow","/data/*":"allow"}
            }})
            .to_string(),
        );
        merge_permission_asks(
            &mut cmd,
            &[
                "bash",
                "edit",
                "webfetch",
                "websearch",
                "external_directory",
            ],
        )
        .unwrap();
        assert_eq!(
            inline_config(&cmd).unwrap(),
            json!({"model":"a/b","permission":{
                "edit":"deny", "webfetch":"ask", "websearch":"ask",
                "bash":{"git push *":"deny", "*":"ask"},
                "external_directory":{"*":"ask","/data/*":"allow"}
            }})
        );
        let mut untouched = tokio::process::Command::new("opencode");
        let before = format!("{:?}", untouched.as_std().get_envs().collect::<Vec<_>>());
        merge_permission_asks(&mut untouched, &[]).unwrap();
        assert_eq!(
            format!("{:?}", untouched.as_std().get_envs().collect::<Vec<_>>()),
            before
        );
    }

    #[test]
    fn malformed_agent_overrides_fail_without_replacing_them() {
        let mut config = json!({"agents":{"title":"invalid"}});
        assert!(merge_generation_models(&mut config, "custom/model").is_err());
        assert_eq!(config["agents"]["title"], "invalid");
    }

    #[tokio::test]
    async fn discovers_models_and_merges_without_replacing_cloud_settings() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                axum::Router::new().route(
                    "/v1/models",
                    axum::routing::get(|| async {
                        axum::Json(json!({"data":[{"id":"mlx-community/qwen"}]}))
                    }),
                ),
            )
            .await
            .unwrap();
        });
        assert_eq!(
            discover(&Probe {
                base_url: base.clone(),
                api_key: String::new()
            })
            .await
            .unwrap(),
            vec!["mlx-community/qwen"]
        );
        let request: Connect = serde_json::from_value(json!({"name":"LM Studio","baseUrl":base,"model":"mlx-community/qwen","contextWindow":32768})).unwrap();
        assert_eq!(request.probe.base_url, base);
        assert!(request.probe.api_key.is_empty());
        let connections = BTreeMap::from([(
            "orx-local-test".into(),
            Connection {
                name: "LM Studio".into(),
                base_url: base.clone(),
                api_key: String::new(),
                models: BTreeMap::from([("mlx-community/qwen".into(), 32768)]),
                image_inputs: BTreeMap::from([("mlx-community/qwen".into(), true)]),
            },
        )]);
        let mut config = json!({"provider":{"anthropic":{"options":{"apiKey":"unchanged"}}},"model":"anthropic/claude","small_model":"anthropic/haiku","permission":{"bash":"ask"}});
        merge_config(
            &mut config,
            &connections,
            Some("orx-local-test/mlx-community/qwen"),
        )
        .unwrap();
        assert_eq!(
            config["provider"]["anthropic"]["options"]["apiKey"],
            "unchanged"
        );
        assert_eq!(config["model"], "anthropic/claude");
        assert_eq!(config["permission"]["bash"], "ask");
        assert_eq!(config["small_model"], "anthropic/haiku");
        assert_eq!(
            config["provider"]["orx-local-test"]["models"]["mlx-community/qwen"]["limit"]
                ["context"],
            32768
        );
        assert_eq!(
            config["provider"]["orx-local-test"]["models"]["mlx-community/qwen"]["modalities"]
                ["input"],
            json!(["text", "image"])
        );
        server.abort();
        let _ = server.await;
        assert!(discover(&Probe {
            base_url: base,
            api_key: String::new()
        })
        .await
        .is_err());
        assert!(discover(&Probe {
            base_url: "https://example.com/v1".into(),
            api_key: String::new()
        })
        .await
        .is_err());
    }

    #[test]
    fn local_models_coexist_with_disabled_opencode_and_append_to_enabled_providers() {
        let connections = BTreeMap::from([(
            "orx-local-1".into(),
            Connection {
                name: "LM Studio".into(),
                base_url: "http://127.0.0.1:1234/v1".into(),
                api_key: String::new(),
                models: BTreeMap::from([("qwen".into(), 32768)]),
                image_inputs: BTreeMap::new(),
            },
        )]);
        let mut config = json!({
            "enabled_providers": ["moonshotai-cn"],
            "disabled_providers": ["opencode"]
        });
        merge_config(&mut config, &connections, None).unwrap();
        assert_eq!(config["disabled_providers"], json!(["opencode"]));
        assert_eq!(
            config["enabled_providers"],
            json!(["moonshotai-cn", "orx-local-1"])
        );
        assert!(config["provider"]["orx-local-1"].is_object());
    }
}
