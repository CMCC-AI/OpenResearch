//! Persistent desktop client preferences (`~/.config/mobilesci/desktop-prefs.json`).
//!
//! Shared between the in-process HTTP server (`/api/settings/desktop`),
//! `src/net.rs` (application-level HTTP/HTTPS proxy), and `src/commands/app.rs`
//! (native window bounds, always-on-top, close behavior, tray icon, zoom,
//! keep-awake, downloads, and launch at login).

use std::path::PathBuf;
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    OnceLock, RwLock,
};

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};

pub const MIN_ZOOM_FACTOR: f64 = 0.80;
pub const MAX_ZOOM_FACTOR: f64 = 1.50;
pub const DEFAULT_WINDOW_WIDTH: u32 = 1280;
pub const DEFAULT_WINDOW_HEIGHT: u32 = 820;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowBounds {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloseBehavior {
    Hide,
    Tray,
    Taskbar,
    Quit,
}

impl CloseBehavior {
    pub fn platform_default() -> Self {
        if cfg!(target_os = "macos") {
            Self::Hide
        } else if cfg!(windows) {
            Self::Tray
        } else {
            Self::Quit
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ProxyMode {
    #[default]
    Direct,
    System,
    Custom,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ProxyProtocol {
    #[default]
    Http,
    Https,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ExternalLinkPolicy {
    #[default]
    SystemBrowser,
    Ask,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DownloadPolicy {
    #[default]
    Ask,
    DefaultDir,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DesktopPrefs {
    pub remember_window_bounds: bool,
    pub window_bounds: Option<WindowBounds>,
    pub always_on_top: bool,
    pub close_behavior: CloseBehavior,
    pub confirm_quit_with_active_tasks: bool,
    pub zoom_factor: f64,
    pub prevent_sleep_while_running: bool,
    pub launch_at_login: bool,
    pub tray_enabled: bool,
    pub tray_show_active_count: bool,
    pub desktop_notifications: bool,
    pub notification_sound: bool,
    pub proxy_mode: ProxyMode,
    pub proxy_protocol: ProxyProtocol,
    pub proxy_host: String,
    pub proxy_port: u16,
    pub proxy_bypass: String,
    pub external_link_policy: ExternalLinkPolicy,
    pub download_policy: DownloadPolicy,
    pub download_dir: String,
}

impl Default for DesktopPrefs {
    fn default() -> Self {
        Self {
            remember_window_bounds: true,
            window_bounds: None,
            always_on_top: false,
            close_behavior: CloseBehavior::platform_default(),
            confirm_quit_with_active_tasks: true,
            zoom_factor: 1.0,
            prevent_sleep_while_running: true,
            launch_at_login: false,
            tray_enabled: true,
            tray_show_active_count: true,
            desktop_notifications: true,
            notification_sound: false,
            proxy_mode: ProxyMode::Direct,
            proxy_protocol: ProxyProtocol::Http,
            proxy_host: String::new(),
            proxy_port: 7890,
            proxy_bypass: "localhost,127.0.0.1".to_string(),
            external_link_policy: ExternalLinkPolicy::SystemBrowser,
            download_policy: DownloadPolicy::Ask,
            download_dir: String::new(),
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DesktopPrefsPatch {
    pub remember_window_bounds: Option<bool>,
    pub always_on_top: Option<bool>,
    pub close_behavior: Option<CloseBehavior>,
    pub confirm_quit_with_active_tasks: Option<bool>,
    pub zoom_factor: Option<f64>,
    pub prevent_sleep_while_running: Option<bool>,
    pub launch_at_login: Option<bool>,
    pub tray_enabled: Option<bool>,
    pub tray_show_active_count: Option<bool>,
    pub desktop_notifications: Option<bool>,
    pub notification_sound: Option<bool>,
    pub proxy_mode: Option<ProxyMode>,
    pub proxy_protocol: Option<ProxyProtocol>,
    pub proxy_host: Option<String>,
    pub proxy_port: Option<u16>,
    pub proxy_bypass: Option<String>,
    pub external_link_policy: Option<ExternalLinkPolicy>,
    pub download_policy: Option<DownloadPolicy>,
    pub download_dir: Option<String>,
}

type ChangeListener = Box<dyn Fn(&DesktopPrefs) + Send + Sync>;

static PREFS_CACHE: OnceLock<RwLock<DesktopPrefs>> = OnceLock::new();
static CHANGE_LISTENERS: OnceLock<RwLock<Vec<ChangeListener>>> = OnceLock::new();
static ACTIVE_TASKS: AtomicUsize = AtomicUsize::new(0);

pub fn clamp_zoom(value: f64) -> f64 {
    if !value.is_finite() {
        1.0
    } else {
        (value.clamp(MIN_ZOOM_FACTOR, MAX_ZOOM_FACTOR) * 100.0).round() / 100.0
    }
}

pub fn prefs_path() -> PathBuf {
    crate::config::config_dir().join("desktop-prefs.json")
}

fn normalize_prefs(mut prefs: DesktopPrefs) -> DesktopPrefs {
    prefs.zoom_factor = clamp_zoom(prefs.zoom_factor);
    prefs.proxy_host = prefs.proxy_host.trim().to_string();
    prefs.proxy_bypass = prefs.proxy_bypass.trim().to_string();
    prefs.download_dir = prefs.download_dir.trim().to_string();
    if prefs.proxy_port == 0 {
        prefs.proxy_port = 7890;
    }
    prefs
}

fn read_from_disk() -> DesktopPrefs {
    let path = prefs_path();
    let Ok(bytes) = std::fs::read(&path) else {
        return DesktopPrefs::default();
    };
    serde_json::from_slice::<DesktopPrefs>(&bytes)
        .map(normalize_prefs)
        .unwrap_or_default()
}

fn write_to_disk(prefs: &DesktopPrefs) -> Result<()> {
    let path = prefs_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    }
    let json = serde_json::to_vec_pretty(prefs).context("serialize desktop prefs")?;
    let tmp = path.with_extension(format!("json.tmp.{}", std::process::id()));
    std::fs::write(&tmp, &json).with_context(|| format!("write {}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&tmp, &path)
        .with_context(|| format!("rename {} to {}", tmp.display(), path.display()))?;
    Ok(())
}

fn cache() -> &'static RwLock<DesktopPrefs> {
    PREFS_CACHE.get_or_init(|| RwLock::new(read_from_disk()))
}

fn notify_listeners(prefs: &DesktopPrefs) {
    if let Some(listeners) = CHANGE_LISTENERS.get() {
        if let Ok(guard) = listeners.read() {
            for listener in guard.iter() {
                listener(prefs);
            }
        }
    }
}

pub fn register_change_listener(listener: ChangeListener) {
    let listeners = CHANGE_LISTENERS.get_or_init(|| RwLock::new(Vec::new()));
    if let Ok(mut guard) = listeners.write() {
        guard.push(listener);
    }
}

pub fn load() -> DesktopPrefs {
    cache()
        .read()
        .map(|guard| guard.clone())
        .unwrap_or_default()
}

pub fn set_active_tasks_count(count: usize) {
    ACTIVE_TASKS.store(count, Ordering::Relaxed);
}

pub fn active_tasks_count() -> usize {
    ACTIVE_TASKS.load(Ordering::Relaxed)
}

pub fn proxy_url_for(
    mode: ProxyMode,
    protocol: ProxyProtocol,
    host: &str,
    port: u16,
) -> Result<Option<String>> {
    match mode {
        ProxyMode::Direct | ProxyMode::System => Ok(None),
        ProxyMode::Custom => {
            let trimmed = host.trim();
            if trimmed.is_empty() {
                return Err(anyhow!("请输入代理服务器地址"));
            }
            if trimmed.contains(char::is_whitespace)
                || trimmed.contains('/')
                || trimmed.contains('@')
                || trimmed.contains('?')
                || trimmed.contains('#')
            {
                return Err(anyhow!("代理服务器地址格式无效，请填写主机名或 IP"));
            }
            if port == 0 {
                return Err(anyhow!("代理端口必须在 1–65535 之间"));
            }
            let scheme = match protocol {
                ProxyProtocol::Http => "http",
                ProxyProtocol::Https => "https",
            };
            let formatted_host = if trimmed.contains(':') && !trimmed.starts_with('[') {
                format!("[{trimmed}]")
            } else {
                trimmed.to_string()
            };
            Ok(Some(format!("{scheme}://{formatted_host}:{port}")))
        }
    }
}

pub fn apply_proxy_to_builder(builder: reqwest::ClientBuilder) -> reqwest::ClientBuilder {
    let prefs = load();
    apply_explicit_proxy(
        builder,
        prefs.proxy_mode,
        prefs.proxy_protocol,
        &prefs.proxy_host,
        prefs.proxy_port,
        &prefs.proxy_bypass,
    )
}

pub fn apply_explicit_proxy(
    builder: reqwest::ClientBuilder,
    mode: ProxyMode,
    protocol: ProxyProtocol,
    host: &str,
    port: u16,
    bypass: &str,
) -> reqwest::ClientBuilder {
    match mode {
        ProxyMode::Direct => builder.no_proxy(),
        ProxyMode::System => builder,
        ProxyMode::Custom => {
            let Ok(Some(url)) = proxy_url_for(mode, protocol, host, port) else {
                return builder;
            };
            let Ok(mut proxy) = reqwest::Proxy::all(&url) else {
                return builder;
            };
            let bypass_trimmed = bypass.trim();
            if !bypass_trimmed.is_empty() {
                proxy = proxy.no_proxy(reqwest::NoProxy::from_string(bypass_trimmed));
            }
            builder.proxy(proxy)
        }
    }
}

pub fn default_download_dir() -> String {
    dirs::download_dir()
        .or_else(dirs::home_dir)
        .map(|p| p.display().to_string())
        .unwrap_or_default()
}

pub fn update(patch: DesktopPrefsPatch) -> Result<DesktopPrefs> {
    let mut next = load();
    if let Some(v) = patch.remember_window_bounds {
        next.remember_window_bounds = v;
    }
    if let Some(v) = patch.always_on_top {
        next.always_on_top = v;
    }
    if let Some(v) = patch.close_behavior {
        next.close_behavior = v;
    }
    if let Some(v) = patch.confirm_quit_with_active_tasks {
        next.confirm_quit_with_active_tasks = v;
    }
    if let Some(v) = patch.zoom_factor {
        next.zoom_factor = clamp_zoom(v);
    }
    if let Some(v) = patch.prevent_sleep_while_running {
        next.prevent_sleep_while_running = v;
    }
    if let Some(v) = patch.launch_at_login {
        next.launch_at_login = v;
    }
    if let Some(v) = patch.tray_enabled {
        next.tray_enabled = v;
    }
    if let Some(v) = patch.tray_show_active_count {
        next.tray_show_active_count = v;
    }
    if let Some(v) = patch.desktop_notifications {
        next.desktop_notifications = v;
    }
    if let Some(v) = patch.notification_sound {
        next.notification_sound = v;
    }
    if let Some(v) = patch.proxy_mode {
        next.proxy_mode = v;
    }
    if let Some(v) = patch.proxy_protocol {
        next.proxy_protocol = v;
    }
    if let Some(v) = patch.proxy_host {
        next.proxy_host = v.trim().to_string();
    }
    if let Some(v) = patch.proxy_port {
        if v == 0 {
            return Err(anyhow!("代理端口必须在 1–65535 之间"));
        }
        next.proxy_port = v;
    }
    if let Some(v) = patch.proxy_bypass {
        next.proxy_bypass = v.trim().to_string();
    }
    if let Some(v) = patch.external_link_policy {
        next.external_link_policy = v;
    }
    if let Some(v) = patch.download_policy {
        next.download_policy = v;
    }
    if let Some(v) = patch.download_dir {
        next.download_dir = v.trim().to_string();
    }

    if next.proxy_mode == ProxyMode::Custom {
        let _ = proxy_url_for(
            next.proxy_mode,
            next.proxy_protocol,
            &next.proxy_host,
            next.proxy_port,
        )?;
    }

    next = normalize_prefs(next);
    write_to_disk(&next)?;
    if let Ok(mut guard) = cache().write() {
        *guard = next.clone();
    }
    notify_listeners(&next);
    Ok(next)
}

pub fn save_window_bounds(bounds: WindowBounds) -> Result<()> {
    if bounds.width < 400 || bounds.height < 300 {
        return Ok(());
    }
    let mut next = load();
    if next.window_bounds == Some(bounds) {
        return Ok(());
    }
    next.window_bounds = Some(bounds);
    write_to_disk(&next)?;
    if let Ok(mut guard) = cache().write() {
        *guard = next;
    }
    Ok(())
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn macos_launch_agent_plist(exe_path: &str) -> String {
    let escaped = exe_path
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;");
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.mobilesci.desktop</string>
  <key>ProgramArguments</key>
  <array>
    <string>{escaped}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
"#
    )
}

pub fn apply_launch_at_login(enabled: bool) -> Result<()> {
    #[cfg(target_os = "macos")]
    {
        let home = dirs::home_dir().ok_or_else(|| anyhow!("无法定位用户主目录"))?;
        let dir = home.join("Library/LaunchAgents");
        let plist_path = dir.join("com.mobilesci.desktop.plist");
        if !enabled {
            if plist_path.exists() {
                std::fs::remove_file(&plist_path)
                    .with_context(|| format!("remove {}", plist_path.display()))?;
            }
            return Ok(());
        }
        let exe = std::env::current_exe().context("resolve current executable")?;
        let exe_str = exe.to_string_lossy();
        std::fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
        std::fs::write(&plist_path, macos_launch_agent_plist(&exe_str))
            .with_context(|| format!("write {}", plist_path.display()))?;
        Ok(())
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::ERROR_SUCCESS;
        use windows_sys::Win32::System::Registry::{
            RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER,
            KEY_SET_VALUE, REG_SZ,
        };
        let to_wide = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
        let subkey = to_wide(r"Software\Microsoft\Windows\CurrentVersion\Run");
        let value_name = to_wide("MobileSci");
        let mut hkey: HKEY = std::ptr::null_mut();
        // SAFETY: standard Win32 registry key open on NUL-terminated UTF-16 strings.
        let status = unsafe {
            RegOpenKeyExW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                0,
                KEY_SET_VALUE,
                &mut hkey,
            )
        };
        if status != ERROR_SUCCESS {
            return Err(anyhow!("打开启动项注册表失败 (code {status})"));
        }
        let result = if !enabled {
            // SAFETY: valid open key handle and NUL-terminated value name.
            let del = unsafe { RegDeleteValueW(hkey, value_name.as_ptr()) };
            if del == ERROR_SUCCESS || del == 2 {
                Ok(())
            } else {
                Err(anyhow!("移除开机自启项失败 (code {del})"))
            }
        } else {
            let exe = std::env::current_exe().context("resolve current executable")?;
            let launcher = exe
                .parent()
                .map(|dir| dir.join("MobileSci.exe"))
                .filter(|p| p.exists())
                .unwrap_or(exe);
            let quoted = format!("\"{}\"", launcher.display());
            let data = to_wide(&quoted);
            let bytes = (data.len() * std::mem::size_of::<u16>()) as u32;
            // SAFETY: valid open key handle, NUL-terminated value name and UTF-16 REG_SZ buffer.
            let set = unsafe {
                RegSetValueExW(
                    hkey,
                    value_name.as_ptr(),
                    0,
                    REG_SZ,
                    data.as_ptr().cast(),
                    bytes,
                )
            };
            if set == ERROR_SUCCESS {
                Ok(())
            } else {
                Err(anyhow!("写入开机自启项失败 (code {set})"))
            }
        };
        // SAFETY: closes handle obtained from RegOpenKeyExW above.
        unsafe { RegCloseKey(hkey) };
        result
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let Some(cfg) = dirs::config_dir() else {
            return Err(anyhow!("无法定位 XDG 配置目录"));
        };
        let dir = cfg.join("autostart");
        let path = dir.join("mobilesci.desktop");
        if !enabled {
            if path.exists() {
                std::fs::remove_file(&path)
                    .with_context(|| format!("remove {}", path.display()))?;
            }
            return Ok(());
        }
        let exe = std::env::current_exe().context("resolve current executable")?;
        std::fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
        let content = format!(
            "[Desktop Entry]\nType=Application\nName=MobileSci\nExec=\"{}\" app\nX-GNOME-Autostart-enabled=true\n",
            exe.display()
        );
        std::fs::write(&path, content).with_context(|| format!("write {}", path.display()))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zoom_clamps_to_safe_bounds() {
        assert_eq!(clamp_zoom(0.2), MIN_ZOOM_FACTOR);
        assert_eq!(clamp_zoom(1.0), 1.0);
        assert_eq!(clamp_zoom(1.254), 1.25);
        assert_eq!(clamp_zoom(3.0), MAX_ZOOM_FACTOR);
        assert_eq!(clamp_zoom(f64::NAN), 1.0);
    }

    #[test]
    fn proxy_url_validation_rejects_bad_hosts_and_formats_ipv6() {
        assert_eq!(
            proxy_url_for(ProxyMode::Direct, ProxyProtocol::Http, "", 7890).unwrap(),
            None
        );
        assert_eq!(
            proxy_url_for(ProxyMode::Custom, ProxyProtocol::Http, "127.0.0.1", 7890).unwrap(),
            Some("http://127.0.0.1:7890".into())
        );
        assert_eq!(
            proxy_url_for(ProxyMode::Custom, ProxyProtocol::Https, "::1", 8443).unwrap(),
            Some("https://[::1]:8443".into())
        );
        assert!(proxy_url_for(ProxyMode::Custom, ProxyProtocol::Http, "", 7890).is_err());
        assert!(proxy_url_for(ProxyMode::Custom, ProxyProtocol::Http, "bad/host", 7890).is_err());
        assert!(proxy_url_for(ProxyMode::Custom, ProxyProtocol::Http, "127.0.0.1", 0).is_err());
    }

    #[test]
    fn desktop_prefs_round_trip_json() {
        let prefs = DesktopPrefs {
            always_on_top: true,
            zoom_factor: 1.25,
            proxy_mode: ProxyMode::Custom,
            proxy_host: "127.0.0.1".into(),
            window_bounds: Some(WindowBounds {
                x: 100,
                y: 80,
                width: 1400,
                height: 900,
                maximized: false,
            }),
            ..DesktopPrefs::default()
        };
        let encoded = serde_json::to_string(&prefs).unwrap();
        let decoded: DesktopPrefs = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded, prefs);
    }

    #[test]
    fn macos_plist_escapes_xml_characters() {
        let plist = macos_launch_agent_plist("/Applications/M&S <App>.app/Contents/MacOS/M");
        assert!(plist.contains("com.mobilesci.desktop"));
        assert!(plist.contains("/Applications/M&amp;S &lt;App&gt;.app/Contents/MacOS/M"));
    }
}
