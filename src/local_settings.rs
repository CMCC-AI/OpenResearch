//! Machine-local MobileSci settings persisted at `config_dir()/settings.json`.
//!
//! Stores user-level preferences (data directory, default compute target,
//! disabled literature sources, researcher profile, SSH host defaults, and
//! cloud account URL) with in-process mutex + cross-process flock + atomic
//! temp-file rename. Contains no usage telemetry or remote reporting.

use std::path::PathBuf;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

const BUILD_CHANNEL: &str = env!("ORX_BUILD_CHANNEL");

pub(crate) fn build_channel() -> &'static str {
    BUILD_CHANNEL
}

/// Machine-local settings persisted at `$XDG_CONFIG_HOME/mobilesci/settings.json`.
/// Unknown fields on older files parse fine and are dropped on the next save.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Settings {
    #[serde(default)]
    pub ssh: crate::config::SshSettings,
    #[serde(default)]
    pub data_dir: Option<String>,
    #[serde(default)]
    pub cache_dir: Option<String>,
    #[serde(default)]
    pub orx_binary_path: Option<String>,
    #[serde(default)]
    pub default_backend: Option<String>,
    #[serde(default)]
    pub default_flavor: Option<String>,
    #[serde(default)]
    pub research_areas: Vec<String>,
    #[serde(default)]
    pub other_area: Option<String>,
    #[serde(default)]
    pub background: Option<String>,
    #[serde(default)]
    pub linked_papers: Vec<ProfilePaper>,
    #[serde(default)]
    pub github_for_new_projects: Option<bool>,
    #[serde(default)]
    pub github_default_prompt_seen: Option<bool>,
    #[serde(default)]
    pub disabled_lit_sources: Vec<String>,
    #[serde(default)]
    pub auto_update: Option<bool>,
    #[serde(default)]
    pub dashboard_locale: Option<String>,
    #[serde(default)]
    pub account_url: Option<String>,
}

/// A paper linked to the user's researcher profile.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProfilePaper {
    pub paper_id: String,
    #[serde(default)]
    pub title: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResearchProfile {
    #[serde(default)]
    pub research_areas: Vec<String>,
    #[serde(default)]
    pub other_area: Option<String>,
    #[serde(default)]
    pub background: Option<String>,
    #[serde(default)]
    pub papers: Vec<ProfilePaper>,
}

pub(crate) fn persisted_data_dir() -> Option<String> {
    load_settings()
        .and_then(|s| s.data_dir)
        .filter(|s| !s.is_empty())
}

pub(crate) fn persisted_cache_dir() -> Option<String> {
    load_settings()
        .and_then(|s| s.cache_dir)
        .filter(|s| !s.is_empty())
}

pub(crate) fn set_persisted_data_dir(data_dir: Option<String>) -> std::io::Result<()> {
    mutate_settings(|s| s.data_dir = data_dir.filter(|v| !v.is_empty()))
}

pub(crate) fn persisted_account_url() -> Option<String> {
    load_settings()
        .and_then(|s| s.account_url)
        .filter(|s| !s.trim().is_empty())
}

pub(crate) fn set_persisted_account_url(account_url: Option<String>) -> std::io::Result<()> {
    mutate_settings(|s| {
        s.account_url = account_url
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    })
}

pub(crate) fn persisted_dashboard_locale() -> Option<String> {
    load_settings()
        .and_then(|s| s.dashboard_locale)
        .filter(|s| !s.trim().is_empty())
}

pub(crate) fn set_persisted_dashboard_locale(locale: Option<String>) -> std::io::Result<()> {
    mutate_settings(|s| {
        s.dashboard_locale = locale
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    })
}

pub(crate) fn compute_default() -> Option<(String, Option<String>)> {
    let s = load_settings()?;
    let backend = s.default_backend.filter(|b| !b.is_empty())?;
    Some((backend, s.default_flavor.filter(|f| !f.is_empty())))
}

pub(crate) fn set_compute_default(
    backend: Option<String>,
    flavor: Option<String>,
) -> std::io::Result<()> {
    mutate_settings(|s| {
        s.default_backend = backend.filter(|b| !b.is_empty());
        s.default_flavor = if s.default_backend.is_some() {
            flavor.filter(|f| !f.is_empty())
        } else {
            None
        };
    })
}

pub(crate) fn load_profile() -> ResearchProfile {
    let s = load_settings().unwrap_or_default();
    ResearchProfile {
        research_areas: s.research_areas,
        other_area: s.other_area.filter(|value| !value.trim().is_empty()),
        background: s.background.filter(|value| !value.trim().is_empty()),
        papers: s.linked_papers,
    }
}

pub(crate) fn set_profile(profile: ResearchProfile) -> std::io::Result<()> {
    mutate_settings(|s| {
        s.research_areas = profile.research_areas;
        s.other_area = profile.other_area.filter(|value| !value.is_empty());
        s.background = profile.background.filter(|value| !value.is_empty());
        s.linked_papers = profile.papers;
    })
}

pub(crate) fn disabled_lit_sources() -> Vec<String> {
    load_settings()
        .map(|s| s.disabled_lit_sources)
        .unwrap_or_default()
}

pub(crate) fn set_disabled_lit_sources(disabled: Vec<String>) -> std::io::Result<()> {
    mutate_settings(|s| s.disabled_lit_sources = disabled)
}

pub(crate) fn github_for_new_projects() -> bool {
    load_settings()
        .and_then(|settings| settings.github_for_new_projects)
        .unwrap_or(false)
}

pub(crate) fn set_github_for_new_projects(enabled: bool) -> std::io::Result<()> {
    mutate_settings(|settings| settings.github_for_new_projects = Some(enabled))
}

pub(crate) fn auto_update_enabled() -> bool {
    load_settings()
        .and_then(|settings| settings.auto_update)
        .unwrap_or(true)
}

pub(crate) fn set_auto_update_enabled(enabled: bool) -> std::io::Result<()> {
    mutate_settings(|settings| settings.auto_update = Some(enabled))
}

pub(crate) fn github_default_prompt_seen() -> bool {
    load_settings()
        .and_then(|settings| settings.github_default_prompt_seen)
        .unwrap_or(false)
}

pub(crate) fn set_github_default_prompt_seen(seen: bool) -> std::io::Result<()> {
    mutate_settings(|settings| settings.github_default_prompt_seen = Some(seen))
}

fn settings_path() -> PathBuf {
    crate::config::config_dir().join("settings.json")
}

pub(crate) fn ssh_settings() -> crate::error::Result<crate::config::SshSettings> {
    let raw = match std::fs::read_to_string(settings_path()) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Default::default()),
        Err(error) => return Err(error.into()),
    };
    let settings: Settings = serde_json::from_str(&raw)
        .map_err(|error| crate::error::anyhow!("Cannot read SSH settings: {error}"))?;
    for options in settings.ssh.hosts.values() {
        crate::jobs::ssh::validate_host_options(options)?;
    }
    Ok(settings.ssh)
}

pub(crate) fn set_ssh_host(
    host: String,
    options: crate::config::SshHostSettings,
) -> std::io::Result<()> {
    mutate_settings(|settings| {
        settings.ssh.hosts.insert(host, options);
    })
}

pub(crate) fn set_ssh_default(host: Option<String>) -> std::io::Result<()> {
    mutate_settings(|settings| settings.ssh.default_host = host)
}

enum SettingsState {
    Absent,
    Loaded(Box<Settings>),
    Corrupt,
}

fn read_settings_state() -> SettingsState {
    match std::fs::read_to_string(settings_path()) {
        Err(_) => SettingsState::Absent,
        Ok(raw) => match serde_json::from_str::<Settings>(&raw) {
            Ok(s) => SettingsState::Loaded(Box::new(s)),
            Err(_) => SettingsState::Corrupt,
        },
    }
}

pub(crate) fn load_settings() -> Option<Settings> {
    match read_settings_state() {
        SettingsState::Loaded(s) => Some(*s),
        _ => None,
    }
}

fn write_settings(settings: &Settings) -> std::io::Result<()> {
    let path = settings_path();
    let Some(parent) = path.parent() else {
        return Err(std::io::Error::other("settings path has no parent"));
    };
    std::fs::create_dir_all(parent)?;
    let body = serde_json::to_string_pretty(settings)
        .map(|s| format!("{s}\n"))
        .map_err(std::io::Error::other)?;
    let tmp = parent.join(format!(".settings.json.{}.tmp", uuid::Uuid::new_v4()));
    if let Err(e) = std::fs::write(&tmp, body) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = std::fs::rename(&tmp, &path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(())
}

static SETTINGS_LOCK: OnceLock<std::sync::Mutex<()>> = OnceLock::new();

fn settings_lock_path() -> PathBuf {
    crate::config::config_dir().join("settings.lock")
}

fn lock_settings_file() -> Option<fd_lock::RwLock<std::fs::File>> {
    let path = settings_lock_path();
    std::fs::create_dir_all(path.parent()?).ok()?;
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .ok()?;
    Some(fd_lock::RwLock::new(file))
}

fn mutate_settings<F: FnOnce(&mut Settings)>(f: F) -> std::io::Result<()> {
    let _guard = SETTINGS_LOCK
        .get_or_init(|| std::sync::Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let mut settings_flock = lock_settings_file();
    let _flock = settings_flock.as_mut().and_then(|l| l.write().ok());

    let mut settings = match read_settings_state() {
        SettingsState::Absent => Settings::default(),
        SettingsState::Loaded(s) => *s,
        SettingsState::Corrupt => {
            return Err(std::io::Error::other(
                "settings.json is unreadable; refusing to overwrite",
            ));
        }
    };
    f(&mut settings);
    write_settings(&settings)
}
