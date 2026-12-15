//! Local hardware, software (ProteoWizard `msconvert` / MS-DIAL / Python / R),
//! authorized data root discovery, and runtime service manifest.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::{anyhow, Result};
use crate::store::{now_ms, Store};

static CONFIG_LOCK: Mutex<()> = Mutex::new(());

const CONFIG_FILE: &str = "local-capabilities.json";
const RUNTIME_MANIFEST_FILE: &str = "runtime-service.json";
const MAX_SCAN_DEPTH: usize = 3;
const MAX_SCAN_ENTRIES_PER_ROOT: usize = 5_000;
const MSDIAL_SCAN_BUDGET: Duration = Duration::from_millis(1_500);

#[derive(Clone, Debug, Deserialize, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizedRoot {
    pub id: String,
    pub path: String,
    pub label: String,
    #[serde(default)]
    pub owner_user_id: Option<String>,
    pub added_at: i64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalCapabilitiesConfig {
    pub node_id: String,
    #[serde(default)]
    pub software_overrides: BTreeMap<String, String>,
    #[serde(default)]
    pub authorized_roots: Vec<AuthorizedRoot>,
}

impl Default for LocalCapabilitiesConfig {
    fn default() -> Self {
        Self {
            node_id: uuid::Uuid::new_v4().to_string(),
            software_overrides: BTreeMap::new(),
            authorized_roots: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskVolumeInfo {
    pub mount_point: String,
    pub total_bytes: u64,
    pub available_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareInfo {
    pub os: &'static str,
    pub arch: &'static str,
    pub hostname: String,
    pub cpu_cores: usize,
    pub total_memory_bytes: Option<u64>,
    pub available_memory_bytes: Option<u64>,
    pub volumes: Vec<DiskVolumeInfo>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SoftwareStatus {
    pub id: String,
    pub name: String,
    pub ready: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub source: &'static str,
    pub hint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gui_only_path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredDataset {
    pub root_id: String,
    pub path: String,
    pub name: String,
    pub raw_count: usize,
    pub mzml_count: usize,
    pub msdial_count: usize,
    pub total_bytes: u64,
    pub volume_available_bytes: Option<u64>,
    pub space_sufficient: bool,
    pub recommended_start: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalServiceManifest {
    pub node_id: String,
    pub app_version: &'static str,
    pub hostname: String,
    pub os: &'static str,
    pub arch: &'static str,
    pub account_connected: bool,
    pub account_user_id: Option<String>,
    pub account_email: Option<String>,
    pub account_url: String,
    pub offline: bool,
    pub unowned_project_count: usize,
    pub hardware: HardwareInfo,
    pub software: Vec<SoftwareStatus>,
    pub authorized_roots: Vec<AuthorizedRoot>,
    pub discovered_datasets: Vec<DiscoveredDataset>,
    pub scanned_at_ms: i64,
}

fn config_path() -> PathBuf {
    crate::store::data_dir().join(CONFIG_FILE)
}

fn runtime_manifest_path() -> PathBuf {
    crate::store::data_dir().join(RUNTIME_MANIFEST_FILE)
}

pub fn load_config() -> Result<LocalCapabilitiesConfig> {
    let _lock = CONFIG_LOCK
        .lock()
        .map_err(|_| anyhow!("本地能力配置锁不可用"))?;
    load_config_unlocked()
}

fn load_config_unlocked() -> Result<LocalCapabilitiesConfig> {
    let path = config_path();
    match std::fs::read(&path) {
        Ok(bytes) => {
            let mut cfg = serde_json::from_slice::<LocalCapabilitiesConfig>(&bytes)
                .map_err(|e| anyhow!("{} 解析失败：{e}", path.display()))?;
            if cfg.node_id.trim().is_empty() {
                cfg.node_id = uuid::Uuid::new_v4().to_string();
                let _ = save_config_unlocked(&cfg);
            }
            Ok(cfg)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let cfg = LocalCapabilitiesConfig::default();
            let _ = save_config_unlocked(&cfg);
            Ok(cfg)
        }
        Err(e) => Err(anyhow!("无法读取 {}：{e}", path.display())),
    }
}

fn save_config_unlocked(cfg: &LocalCapabilitiesConfig) -> Result<()> {
    std::fs::create_dir_all(crate::store::data_dir())?;
    crate::local::git::atomic_write_with_mode(
        &config_path(),
        &serde_json::to_vec_pretty(cfg)?,
        Some(0o600),
    )
}

pub fn node_id() -> String {
    load_config()
        .map(|c| c.node_id)
        .unwrap_or_else(|_| uuid::Uuid::new_v4().to_string())
}

pub fn write_runtime_manifest(port: u16) -> Result<()> {
    std::fs::create_dir_all(crate::store::data_dir())?;
    let payload = json!({
        "pid": std::process::id(),
        "port": port,
        "origin": format!("http://127.0.0.1:{port}"),
        "nodeId": node_id(),
        "version": env!("CARGO_PKG_VERSION"),
        "protocolVersion": 1,
        "startedAtMs": now_ms(),
    });
    crate::local::git::atomic_write_with_mode(
        &runtime_manifest_path(),
        &serde_json::to_vec_pretty(&payload)?,
        Some(0o600),
    )
}

pub fn remove_runtime_manifest() {
    let _ = std::fs::remove_file(runtime_manifest_path());
}

fn hostname_string() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::fs::read_to_string("/etc/hostname")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "MobileSci-Workstation".to_string())
}

#[cfg(windows)]
fn memory_stats() -> (Option<u64>, Option<u64>) {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    // SAFETY: MEMORYSTATUSEX is POD and dwLength is set before calling GlobalMemoryStatusEx.
    unsafe {
        let mut status: MEMORYSTATUSEX = std::mem::zeroed();
        status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut status) != 0 {
            (Some(status.ullTotalPhys), Some(status.ullAvailPhys))
        } else {
            (None, None)
        }
    }
}

#[cfg(target_os = "linux")]
fn memory_stats() -> (Option<u64>, Option<u64>) {
    let Ok(text) = std::fs::read_to_string("/proc/meminfo") else {
        return (None, None);
    };
    let mut total = None;
    let mut avail = None;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("MemTotal:") {
            total = rest
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<u64>().ok())
                .map(|kb| kb * 1024);
        } else if let Some(rest) = line.strip_prefix("MemAvailable:") {
            avail = rest
                .split_whitespace()
                .next()
                .and_then(|v| v.parse::<u64>().ok())
                .map(|kb| kb * 1024);
        }
    }
    (total, avail)
}

#[cfg(target_os = "macos")]
fn memory_stats() -> (Option<u64>, Option<u64>) {
    let total = std::process::Command::new("sysctl")
        .args(["-n", "hw.memsize"])
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| {
            String::from_utf8_lossy(&o.stdout)
                .trim()
                .parse::<u64>()
                .ok()
        });
    let avail = std::process::Command::new("vm_stat")
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| {
            let text = String::from_utf8_lossy(&o.stdout);
            let page_size = text
                .lines()
                .next()
                .and_then(|l| l.split("page size of ").nth(1))
                .and_then(|s| s.split_whitespace().next())
                .and_then(|n| n.parse::<u64>().ok())
                .unwrap_or(16384);
            let mut free_pages = 0_u64;
            let mut inactive_pages = 0_u64;
            for line in text.lines() {
                if let Some(v) = line.strip_prefix("Pages free:") {
                    free_pages = v.trim().trim_end_matches('.').parse::<u64>().unwrap_or(0);
                } else if let Some(v) = line.strip_prefix("Pages inactive:") {
                    inactive_pages = v.trim().trim_end_matches('.').parse::<u64>().unwrap_or(0);
                }
            }
            let sum = (free_pages + inactive_pages).saturating_mul(page_size);
            (sum > 0).then_some(sum)
        });
    (total, avail)
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn memory_stats() -> (Option<u64>, Option<u64>) {
    (None, None)
}

#[cfg(windows)]
pub fn free_space_for_path(path: &Path) -> Option<u64> {
    volume_stats_windows(path).map(|(_, avail)| avail)
}

#[cfg(windows)]
fn volume_stats_windows(path: &Path) -> Option<(u64, u64)> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let mut probe = path;
    while !probe.exists() {
        probe = probe.parent()?;
    }
    let wide: Vec<u16> = probe.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut avail_caller = 0_u64;
    let mut total_bytes = 0_u64;
    let mut total_free = 0_u64;
    // SAFETY: `wide` is NUL-terminated and output pointers are valid stack locals.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut avail_caller,
            &mut total_bytes,
            &mut total_free,
        )
    };
    (ok != 0).then_some((total_bytes, avail_caller))
}

#[cfg(unix)]
pub fn free_space_for_path(path: &Path) -> Option<u64> {
    volume_stats_unix(path).map(|(_, avail)| avail)
}

#[cfg(unix)]
fn volume_stats_unix(path: &Path) -> Option<(u64, u64)> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let mut probe = path;
    while !probe.exists() {
        probe = probe.parent()?;
    }
    let c = CString::new(probe.as_os_str().as_bytes()).ok()?;
    // SAFETY: zeroed statvfs buffer filled by OS syscall.
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c.as_ptr(), &mut stat) };
    if rc != 0 {
        return None;
    }
    #[allow(clippy::useless_conversion)]
    let block = u64::from(stat.f_frsize);
    let total = u64::from(stat.f_blocks).saturating_mul(block);
    let avail = u64::from(stat.f_bavail).saturating_mul(block);
    Some((total, avail))
}

#[cfg(windows)]
fn enumerate_volumes(extra_paths: &[PathBuf]) -> Vec<DiskVolumeInfo> {
    use windows_sys::Win32::Storage::FileSystem::GetLogicalDrives;
    let mut out = Vec::new();
    let mut seen = BTreeSet::new();
    // SAFETY: no pointers or preconditions.
    let mask = unsafe { GetLogicalDrives() };
    for bit in 0..26_u32 {
        if (mask & (1 << bit)) != 0 {
            let letter = (b'A' + bit as u8) as char;
            let mount = format!("{letter}:\\");
            if seen.insert(mount.clone()) {
                if let Some((total, avail)) = volume_stats_windows(Path::new(&mount)) {
                    out.push(DiskVolumeInfo {
                        mount_point: mount,
                        total_bytes: total,
                        available_bytes: avail,
                    });
                }
            }
        }
    }
    for path in extra_paths {
        let key = path.to_string_lossy().into_owned();
        if seen.insert(key.clone()) {
            if let Some((total, avail)) = volume_stats_windows(path) {
                out.push(DiskVolumeInfo {
                    mount_point: key,
                    total_bytes: total,
                    available_bytes: avail,
                });
            }
        }
    }
    out
}

#[cfg(unix)]
fn enumerate_volumes(extra_paths: &[PathBuf]) -> Vec<DiskVolumeInfo> {
    let mut candidates = vec![PathBuf::from("/")];
    if let Some(home) = dirs::home_dir() {
        candidates.push(home);
    }
    candidates.push(crate::store::data_dir());
    candidates.extend(extra_paths.iter().cloned());
    let mut seen_devs = BTreeSet::new();
    let mut out = Vec::new();
    use std::os::unix::fs::MetadataExt;
    for path in candidates {
        let Ok(meta) = std::fs::metadata(&path) else {
            continue;
        };
        if !seen_devs.insert(meta.dev()) {
            continue;
        }
        if let Some((total, avail)) = volume_stats_unix(&path) {
            out.push(DiskVolumeInfo {
                mount_point: path.to_string_lossy().into_owned(),
                total_bytes: total,
                available_bytes: avail,
            });
        }
    }
    out
}

pub fn probe_hardware(extra_paths: &[PathBuf]) -> HardwareInfo {
    let (total_memory_bytes, available_memory_bytes) = memory_stats();
    HardwareInfo {
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        hostname: hostname_string(),
        cpu_cores: std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1),
        total_memory_bytes,
        available_memory_bytes,
        volumes: enumerate_volumes(extra_paths),
    }
}

fn find_in_path(names: &[&str]) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                let lower = candidate.to_string_lossy().to_ascii_lowercase();
                if cfg!(windows)
                    && (lower.contains("\\microsoft\\windowsapps\\python")
                        || lower.contains("/microsoft/windowsapps/python"))
                {
                    continue;
                }
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(windows)]
fn proteowizard_registry_dirs() -> Vec<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::{ERROR_NO_MORE_ITEMS, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER,
        HKEY_LOCAL_MACHINE, KEY_READ, RRF_RT_REG_SZ,
    };

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(Some(0)).collect()
    }
    fn read_str(hkey: HKEY, name: &str) -> Option<String> {
        let val = wide(name);
        let mut buf = vec![0_u16; 1024];
        let mut bytes = u32::try_from(buf.len() * 2).ok()?;
        let rc = unsafe {
            RegGetValueW(
                hkey,
                std::ptr::null(),
                val.as_ptr(),
                RRF_RT_REG_SZ,
                std::ptr::null_mut(),
                buf.as_mut_ptr().cast(),
                &mut bytes,
            )
        };
        if rc != ERROR_SUCCESS {
            return None;
        }
        let len = (bytes as usize / 2).min(buf.len());
        let slice = &buf[..len];
        let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        let text = std::ffi::OsString::from_wide(&slice[..end])
            .to_string_lossy()
            .trim()
            .to_string();
        (!text.is_empty()).then_some(text)
    }

    let mut dirs = Vec::new();
    for (root, base_path) in [
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
        (
            HKEY_LOCAL_MACHINE,
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
        (
            HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Uninstall",
        ),
    ] {
        let base_wide = wide(base_path);
        let mut parent: HKEY = std::ptr::null_mut();
        if unsafe { RegOpenKeyExW(root, base_wide.as_ptr(), 0, KEY_READ, &mut parent) }
            != ERROR_SUCCESS
        {
            continue;
        }
        let mut idx = 0_u32;
        loop {
            let mut sub_buf = [0_u16; 256];
            let mut sub_len = sub_buf.len() as u32;
            let rc = unsafe {
                RegEnumKeyExW(
                    parent,
                    idx,
                    sub_buf.as_mut_ptr(),
                    &mut sub_len,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                )
            };
            if rc == ERROR_NO_MORE_ITEMS || rc != ERROR_SUCCESS {
                break;
            }
            idx += 1;
            let mut sub_key: HKEY = std::ptr::null_mut();
            let sub_name: Vec<u16> = sub_buf[..sub_len as usize]
                .iter()
                .copied()
                .chain(Some(0))
                .collect();
            if unsafe { RegOpenKeyExW(parent, sub_name.as_ptr(), 0, KEY_READ, &mut sub_key) }
                == ERROR_SUCCESS
            {
                let disp = read_str(sub_key, "DisplayName").unwrap_or_default();
                if disp.to_ascii_lowercase().contains("proteowizard") {
                    if let Some(loc) = read_str(sub_key, "InstallLocation") {
                        dirs.push(PathBuf::from(loc));
                    }
                }
                unsafe { RegCloseKey(sub_key) };
            }
        }
        unsafe { RegCloseKey(parent) };
    }
    dirs
}

#[cfg(not(windows))]
fn proteowizard_registry_dirs() -> Vec<PathBuf> {
    Vec::new()
}

fn scan_subdirs_for_exe(
    roots: &[PathBuf],
    dir_needle: &str,
    exe_names: &[&str],
    max_depth: usize,
    budget: Duration,
) -> Option<PathBuf> {
    let start = Instant::now();
    let mut stack: Vec<(PathBuf, usize)> = roots
        .iter()
        .filter(|p| p.is_dir())
        .map(|p| (p.clone(), 0))
        .collect();
    while let Some((dir, depth)) = stack.pop() {
        if start.elapsed() > budget {
            break;
        }
        for name in exe_names {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
        if depth >= max_depth {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten().take(128) {
            if start.elapsed() > budget {
                break;
            }
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            let name_lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
            if depth == 0 && !dir_needle.is_empty() && !name_lower.contains(dir_needle) {
                continue;
            }
            stack.push((path, depth + 1));
        }
    }
    None
}

fn detect_msconvert(cfg: &LocalCapabilitiesConfig) -> SoftwareStatus {
    if let Some(override_path) = cfg.software_overrides.get("msconvert") {
        let p = PathBuf::from(override_path);
        if p.is_file() {
            return SoftwareStatus {
                id: "msconvert".into(),
                name: "ProteoWizard msconvert".into(),
                ready: true,
                path: Some(p.to_string_lossy().into_owned()),
                version: None,
                source: "override",
                hint: "已使用手动配置的 msconvert 路径".into(),
                gui_only_path: None,
            };
        }
    }
    if let Ok(env_val) = std::env::var("MSCONVERT_PATH") {
        let p = PathBuf::from(env_val.trim());
        if !env_val.trim().is_empty() && p.is_file() {
            return SoftwareStatus {
                id: "msconvert".into(),
                name: "ProteoWizard msconvert".into(),
                ready: true,
                path: Some(p.to_string_lossy().into_owned()),
                version: None,
                source: "env",
                hint: "通过 MSCONVERT_PATH 环境变量就绪".into(),
                gui_only_path: None,
            };
        }
    }
    for reg_dir in proteowizard_registry_dirs() {
        let candidate = reg_dir.join(if cfg!(windows) {
            "msconvert.exe"
        } else {
            "msconvert"
        });
        if candidate.is_file() {
            return SoftwareStatus {
                id: "msconvert".into(),
                name: "ProteoWizard msconvert".into(),
                ready: true,
                path: Some(candidate.to_string_lossy().into_owned()),
                version: None,
                source: "registry",
                hint: "通过 Windows 注册表自动发现 ProteoWizard".into(),
                gui_only_path: None,
            };
        }
    }
    if cfg!(windows) {
        let mut roots = Vec::new();
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            roots.push(PathBuf::from(&local_app).join("Apps"));
            roots.push(PathBuf::from(local_app));
        }
        if let Ok(pf) = std::env::var("ProgramFiles") {
            roots.push(PathBuf::from(pf));
        }
        if let Ok(pf86) = std::env::var("ProgramFiles(x86)") {
            roots.push(PathBuf::from(pf86));
        }
        if let Some(found) = scan_subdirs_for_exe(
            &roots,
            "proteowizard",
            &["msconvert.exe"],
            2,
            MSDIAL_SCAN_BUDGET,
        ) {
            return SoftwareStatus {
                id: "msconvert".into(),
                name: "ProteoWizard msconvert".into(),
                ready: true,
                path: Some(found.to_string_lossy().into_owned()),
                version: None,
                source: "scan",
                hint: "通过本机安装目录扫描发现 ProteoWizard msconvert.exe".into(),
                gui_only_path: None,
            };
        }
    }
    if let Some(found) = find_in_path(&["msconvert.exe", "msconvert"]) {
        return SoftwareStatus {
            id: "msconvert".into(),
            name: "ProteoWizard msconvert".into(),
            ready: true,
            path: Some(found.to_string_lossy().into_owned()),
            version: None,
            source: "path",
            hint: "通过系统 PATH 自动发现".into(),
            gui_only_path: None,
        };
    }
    SoftwareStatus {
        id: "msconvert".into(),
        name: "ProteoWizard msconvert".into(),
        ready: false,
        path: None,
        version: None,
        source: "missing",
        hint: if cfg!(windows) {
            "未自动发现 msconvert.exe（支持 Thermo/Agilent/SCIEX/Shimadzu 原始转码）；若已安装 ProteoWizard，请点击定位 msconvert.exe".into()
        } else {
            "未配置本地 msconvert（若处理已导出的 .mzML 可跳过此项）".into()
        },
        gui_only_path: None,
    }
}

fn detect_msdial(cfg: &LocalCapabilitiesConfig) -> SoftwareStatus {
    if let Some(override_path) = cfg.software_overrides.get("msdial") {
        let p = PathBuf::from(override_path);
        if p.is_file() {
            return SoftwareStatus {
                id: "msdial".into(),
                name: "MS-DIAL Console (MsdialConsoleApp)".into(),
                ready: true,
                path: Some(p.to_string_lossy().into_owned()),
                version: None,
                source: "override",
                hint: "已使用手动配置的 MsdialConsoleApp 路径".into(),
                gui_only_path: None,
            };
        }
    }
    if let Ok(env_val) = std::env::var("MSDIAL_PATH") {
        let p = PathBuf::from(env_val.trim());
        if !env_val.trim().is_empty() && p.is_file() {
            return SoftwareStatus {
                id: "msdial".into(),
                name: "MS-DIAL Console (MsdialConsoleApp)".into(),
                ready: true,
                path: Some(p.to_string_lossy().into_owned()),
                version: None,
                source: "env",
                hint: "通过 MSDIAL_PATH 环境变量就绪".into(),
                gui_only_path: None,
            };
        }
    }

    let mut gui_only: Option<PathBuf> = None;
    if cfg!(windows) {
        let mut roots = Vec::new();
        for env_key in ["LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"] {
            if let Ok(val) = std::env::var(env_key) {
                roots.push(PathBuf::from(val));
            }
        }
        if let Some(home) = dirs::home_dir() {
            roots.push(home.join("Desktop"));
            roots.push(home.join("Downloads"));
            roots.push(home.join("Software"));
        }
        for drive in ["C:\\", "D:\\", "D:\\Software", "D:\\Tools", "E:\\Software"] {
            let p = PathBuf::from(drive);
            if p.is_dir() {
                roots.push(p);
            }
        }
        if let Some(found) = scan_subdirs_for_exe(
            &roots,
            "msdial",
            &["MsdialConsoleApp.exe"],
            2,
            MSDIAL_SCAN_BUDGET,
        ) {
            return SoftwareStatus {
                id: "msdial".into(),
                name: "MS-DIAL Console (MsdialConsoleApp)".into(),
                ready: true,
                path: Some(found.to_string_lossy().into_owned()),
                version: None,
                source: "scan",
                hint: "通过 Windows 本机目录扫描发现 MsdialConsoleApp.exe".into(),
                gui_only_path: None,
            };
        }
        gui_only = scan_subdirs_for_exe(
            &roots,
            "msdial",
            &["MSDIAL.exe", "MsdialGuiApp.exe"],
            2,
            Duration::from_millis(600),
        );
    } else {
        for candidate in [
            "/opt/msdial/MsdialConsoleApp",
            "/usr/local/bin/MsdialConsoleApp",
        ] {
            let p = PathBuf::from(candidate);
            if p.is_file() {
                return SoftwareStatus {
                    id: "msdial".into(),
                    name: "MS-DIAL Console (MsdialConsoleApp)".into(),
                    ready: true,
                    path: Some(candidate.into()),
                    version: None,
                    source: "scan",
                    hint: "通过标准 Linux 路径发现 MsdialConsoleApp".into(),
                    gui_only_path: None,
                };
            }
        }
    }

    if let Some(found) = find_in_path(&["MsdialConsoleApp.exe", "MsdialConsoleApp"]) {
        return SoftwareStatus {
            id: "msdial".into(),
            name: "MS-DIAL Console (MsdialConsoleApp)".into(),
            ready: true,
            path: Some(found.to_string_lossy().into_owned()),
            version: None,
            source: "path",
            hint: "通过系统 PATH 自动发现".into(),
            gui_only_path: None,
        };
    }

    let gui_hint = gui_only.as_ref().map(|p| p.to_string_lossy().into_owned());
    SoftwareStatus {
        id: "msdial".into(),
        name: "MS-DIAL Console (MsdialConsoleApp)".into(),
        ready: false,
        path: None,
        version: None,
        source: "missing",
        hint: if let Some(gui) = &gui_hint {
            format!(
                "检测到桌面版 MS-DIAL（{gui}），但同目录缺少命令行执行器 MsdialConsoleApp.exe；请下载包含 MsdialConsoleApp.exe 的 MS-DIAL 5.x 完整包或手动定位其路径"
            )
        } else {
            "未自动发现 MsdialConsoleApp；绿色版 MS-DIAL 请点击“定位软件路径”选择 MsdialConsoleApp.exe".into()
        },
        gui_only_path: gui_hint,
    }
}

fn detect_simple_tool(
    cfg: &LocalCapabilitiesConfig,
    id: &str,
    name: &str,
    env_key: &str,
    names: &[&str],
    extra_candidates: &[&str],
    missing_hint: &str,
) -> SoftwareStatus {
    if let Some(override_path) = cfg.software_overrides.get(id) {
        let p = PathBuf::from(override_path);
        if p.is_file() {
            return SoftwareStatus {
                id: id.into(),
                name: name.into(),
                ready: true,
                path: Some(p.to_string_lossy().into_owned()),
                version: None,
                source: "override",
                hint: "已使用手动配置路径".into(),
                gui_only_path: None,
            };
        }
    }
    if let Ok(env_val) = std::env::var(env_key) {
        let p = PathBuf::from(env_val.trim());
        if !env_val.trim().is_empty() && p.is_file() {
            return SoftwareStatus {
                id: id.into(),
                name: name.into(),
                ready: true,
                path: Some(p.to_string_lossy().into_owned()),
                version: None,
                source: "env",
                hint: format!("通过 {env_key} 环境变量就绪"),
                gui_only_path: None,
            };
        }
    }
    for candidate in extra_candidates {
        let p = PathBuf::from(candidate);
        if p.is_file() {
            return SoftwareStatus {
                id: id.into(),
                name: name.into(),
                ready: true,
                path: Some((*candidate).into()),
                version: None,
                source: "scan",
                hint: "通过默认路径自动发现".into(),
                gui_only_path: None,
            };
        }
    }
    if let Some(found) = find_in_path(names) {
        return SoftwareStatus {
            id: id.into(),
            name: name.into(),
            ready: true,
            path: Some(found.to_string_lossy().into_owned()),
            version: None,
            source: "path",
            hint: "通过系统 PATH 自动发现".into(),
            gui_only_path: None,
        };
    }
    SoftwareStatus {
        id: id.into(),
        name: name.into(),
        ready: false,
        path: None,
        version: None,
        source: "missing",
        hint: missing_hint.into(),
        gui_only_path: None,
    }
}

pub fn discover_software(cfg: &LocalCapabilitiesConfig) -> Vec<SoftwareStatus> {
    let py_status = {
        let resolved = crate::local::metabolomics::resolve_package_dir()
            .ok()
            .map(|pkg| crate::local::metabolomics::resolve_python_executable(&pkg));
        let path_ok = resolved
            .as_deref()
            .is_some_and(|exe| Path::new(exe).is_file() || find_in_path(&[exe]).is_some());
        SoftwareStatus {
            id: "python".into(),
            name: "Python 科学计算运行时".into(),
            ready: path_ok,
            path: resolved,
            version: None,
            source: if path_ok { "scan" } else { "missing" },
            hint: if path_ok {
                "Python 代谢组学调度内核就绪".into()
            } else {
                "未发现可用 Python 解释器".into()
            },
            gui_only_path: None,
        }
    };
    vec![
        detect_msconvert(cfg),
        detect_msdial(cfg),
        detect_simple_tool(
            cfg,
            "thermorawfileparser",
            "ThermoRawFileParser",
            "THERMORAWFILEPARSER_PATH",
            &[
                "ThermoRawFileParser.exe",
                "ThermoRawFileParser",
                "thermorawfileparser",
            ],
            &["/opt/thermorawfileparser/ThermoRawFileParser"],
            "可选：仅用于 Thermo .raw 快速原生转码",
        ),
        py_status,
        detect_simple_tool(
            cfg,
            "rscript",
            "R / MetaboAnalystR",
            "RSCRIPT_PATH",
            &["Rscript.exe", "Rscript"],
            &[],
            "可选：用于下游通路富集分析（MetaboAnalystR）",
        ),
    ]
}

pub fn resolved_env_overrides() -> Vec<(&'static str, String)> {
    let Ok(cfg) = load_config() else {
        return Vec::new();
    };
    let mut vars = Vec::new();
    for sw in discover_software(&cfg) {
        let Some(path) = sw.path else {
            continue;
        };
        if !sw.ready {
            continue;
        }
        let env_key = match sw.id.as_str() {
            "msconvert" => "MSCONVERT_PATH",
            "msdial" => "MSDIAL_PATH",
            "thermorawfileparser" => "THERMORAWFILEPARSER_PATH",
            "rscript" => "RSCRIPT_PATH",
            _ => continue,
        };
        if std::env::var_os(env_key).is_none_or(|v| v.is_empty()) {
            vars.push((env_key, path));
        }
    }
    vars
}

pub fn set_software_override(id: &str, raw_path: Option<&str>) -> Result<Vec<SoftwareStatus>> {
    let allowed = ["msconvert", "msdial", "thermorawfileparser", "rscript"];
    if !allowed.contains(&id) {
        return Err(anyhow!("不支持的软件标识符：{id}"));
    }
    let _lock = CONFIG_LOCK
        .lock()
        .map_err(|_| anyhow!("本地能力配置锁不可用"))?;
    let mut cfg = load_config_unlocked()?;
    match raw_path.map(str::trim).filter(|s| !s.is_empty()) {
        Some(path_str) => {
            let p = crate::paths::canonicalize(Path::new(path_str))
                .map_err(|e| anyhow!("无法访问软件路径 {path_str}：{e}"))?;
            if !p.is_file() {
                return Err(anyhow!("软件路径必须是可执行文件：{}", p.display()));
            }
            let file_name = p
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            if id == "msdial" && (file_name == "msdial.exe" || file_name == "msdialguiapp.exe") {
                return Err(anyhow!(
                    "所选为 MS-DIAL 桌面界面程序，请选择同目录下的 MsdialConsoleApp.exe（或命令行版本）"
                ));
            }
            cfg.software_overrides
                .insert(id.to_string(), p.to_string_lossy().into_owned());
        }
        None => {
            cfg.software_overrides.remove(id);
        }
    }
    save_config_unlocked(&cfg)?;
    Ok(discover_software(&cfg))
}

pub fn visible_roots<'a>(
    cfg: &'a LocalCapabilitiesConfig,
    owner_user_id: Option<&str>,
) -> Vec<&'a AuthorizedRoot> {
    cfg.authorized_roots
        .iter()
        .filter(|root| match (&root.owner_user_id, owner_user_id) {
            (None, _) => true,
            (Some(owner), Some(uid)) => owner == uid,
            (Some(_), None) => false,
        })
        .collect()
}

pub fn add_authorized_root(
    raw_path: &str,
    label: Option<&str>,
    owner_user_id: Option<String>,
) -> Result<Vec<AuthorizedRoot>> {
    let canonical = crate::paths::canonicalize(Path::new(raw_path.trim()))
        .map_err(|e| anyhow!("无法访问授权目录 {raw_path}：{e}"))?;
    if !canonical.is_dir() {
        return Err(anyhow!("授权扫描路径必须是目录：{}", canonical.display()));
    }
    let canonical_str = canonical.to_string_lossy().into_owned();
    let display_label = label
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            canonical
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
                .unwrap_or_else(|| canonical_str.clone())
        });
    let _lock = CONFIG_LOCK
        .lock()
        .map_err(|_| anyhow!("本地能力配置锁不可用"))?;
    let mut cfg = load_config_unlocked()?;
    if !cfg
        .authorized_roots
        .iter()
        .any(|r| r.path == canonical_str && r.owner_user_id == owner_user_id)
    {
        cfg.authorized_roots.push(AuthorizedRoot {
            id: uuid::Uuid::new_v4().to_string(),
            path: canonical_str,
            label: display_label,
            owner_user_id: owner_user_id.clone(),
            added_at: now_ms(),
        });
        save_config_unlocked(&cfg)?;
    }
    Ok(visible_roots(&cfg, owner_user_id.as_deref())
        .into_iter()
        .cloned()
        .collect())
}

pub fn remove_authorized_root(
    id: &str,
    owner_user_id: Option<&str>,
) -> Result<Vec<AuthorizedRoot>> {
    let _lock = CONFIG_LOCK
        .lock()
        .map_err(|_| anyhow!("本地能力配置锁不可用"))?;
    let mut cfg = load_config_unlocked()?;
    let idx = cfg
        .authorized_roots
        .iter()
        .position(|r| r.id == id)
        .ok_or_else(|| anyhow!("未找到授权目录：{id}"))?;
    if let Some(owner) = &cfg.authorized_roots[idx].owner_user_id {
        if owner_user_id != Some(owner.as_str()) {
            return Err(anyhow!("无权移除其他账号授权的本地目录"));
        }
    }
    cfg.authorized_roots.remove(idx);
    save_config_unlocked(&cfg)?;
    Ok(visible_roots(&cfg, owner_user_id)
        .into_iter()
        .cloned()
        .collect())
}

fn dir_size_bounded(path: &Path, limit_entries: &mut usize) -> u64 {
    let mut total = 0_u64;
    let mut stack = vec![path.to_path_buf()];
    while let Some(cur) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&cur) else {
            continue;
        };
        for entry in entries.flatten() {
            if *limit_entries == 0 {
                return total;
            }
            *limit_entries -= 1;
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_file() {
                total = total.saturating_add(meta.len());
            } else if meta.is_dir() {
                stack.push(entry.path());
            }
        }
    }
    total
}

fn inspect_dataset_dir(root_id: &str, dir: &Path, budget: &mut usize) -> Option<DiscoveredDataset> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return None;
    };
    let mut raw_count = 0_usize;
    let mut mzml_count = 0_usize;
    let mut msdial_count = 0_usize;
    let mut total_bytes = 0_u64;
    for entry in entries.flatten() {
        if *budget == 0 {
            break;
        }
        *budget -= 1;
        let p = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        let lower = name.to_ascii_lowercase();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() && (lower.ends_with(".d") || lower.ends_with(".raw")) {
            raw_count += 1;
            total_bytes = total_bytes.saturating_add(dir_size_bounded(&p, budget));
        } else if meta.is_file() {
            if lower.ends_with(".raw")
                || lower.ends_with(".wiff")
                || lower.ends_with(".wiff2")
                || lower.ends_with(".lcd")
            {
                raw_count += 1;
                total_bytes = total_bytes.saturating_add(meta.len());
            } else if lower.ends_with(".mzml") {
                mzml_count += 1;
                total_bytes = total_bytes.saturating_add(meta.len());
            } else if matches!(
                lower.as_str(),
                "peak_area_zero.csv"
                    | "peak_area_baseline.csv"
                    | "processing_manifest.json"
                    | "peak_annotation_table.csv"
            ) {
                msdial_count += 1;
                total_bytes = total_bytes.saturating_add(meta.len());
            }
        }
    }
    if raw_count == 0 && mzml_count == 0 && msdial_count == 0 {
        return None;
    }
    let avail = free_space_for_path(dir);
    let required = total_bytes.saturating_mul(5) / 2;
    let space_sufficient = avail.is_none_or(|free| free >= required);
    let recommended_start = if msdial_count > 0 {
        "qc_preprocessing"
    } else if mzml_count > 0 {
        "msdial_annotation"
    } else {
        "raw_conversion"
    };
    Some(DiscoveredDataset {
        root_id: root_id.to_string(),
        path: dir.to_string_lossy().into_owned(),
        name: dir
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| dir.to_string_lossy().into_owned()),
        raw_count,
        mzml_count,
        msdial_count,
        total_bytes,
        volume_available_bytes: avail,
        space_sufficient,
        recommended_start: recommended_start.into(),
    })
}

pub fn scan_authorized_roots(
    cfg: &LocalCapabilitiesConfig,
    owner_user_id: Option<&str>,
) -> Vec<DiscoveredDataset> {
    let mut datasets = Vec::new();
    for root in visible_roots(cfg, owner_user_id) {
        let root_path = Path::new(&root.path);
        if !root_path.is_dir() {
            continue;
        }
        let mut budget = MAX_SCAN_ENTRIES_PER_ROOT;
        let mut queue = vec![(root_path.to_path_buf(), 0_usize)];
        while let Some((dir, depth)) = queue.pop() {
            if budget == 0 {
                break;
            }
            if let Some(ds) = inspect_dataset_dir(&root.id, &dir, &mut budget) {
                datasets.push(ds);
            }
            if depth >= MAX_SCAN_DEPTH {
                continue;
            }
            let Ok(entries) = std::fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                if budget == 0 {
                    break;
                }
                let p = entry.path();
                let lower = entry.file_name().to_string_lossy().to_ascii_lowercase();
                if p.is_dir()
                    && !lower.starts_with('.')
                    && !lower.ends_with(".d")
                    && !lower.ends_with(".raw")
                {
                    queue.push((p, depth + 1));
                }
            }
        }
    }
    datasets
}

pub fn build_manifest(store: &Store) -> Result<LocalServiceManifest> {
    let cfg = load_config()?;
    let gw = crate::local::platform_gateway::status()?;
    let owner_uid = gw.user.as_ref().map(|u| u.id.as_str());
    let roots: Vec<AuthorizedRoot> = visible_roots(&cfg, owner_uid)
        .into_iter()
        .cloned()
        .collect();
    let extra_paths: Vec<PathBuf> = roots.iter().map(|r| PathBuf::from(&r.path)).collect();
    let hardware = probe_hardware(&extra_paths);
    let software = discover_software(&cfg);
    let discovered_datasets = scan_authorized_roots(&cfg, owner_uid);
    let unowned_project_count = store.count_unowned_local_projects()?;

    Ok(LocalServiceManifest {
        node_id: cfg.node_id,
        app_version: env!("CARGO_PKG_VERSION"),
        hostname: hardware.hostname.clone(),
        os: hardware.os,
        arch: hardware.arch,
        account_connected: gw.connected,
        account_user_id: gw.user.as_ref().map(|u| u.id.clone()),
        account_email: gw.user.as_ref().map(|u| u.email.clone()),
        account_url: gw
            .account_url
            .unwrap_or_else(crate::local::platform_gateway::default_account_url),
        offline: gw.offline,
        unowned_project_count,
        hardware,
        software,
        authorized_roots: roots,
        discovered_datasets,
        scanned_at_ms: now_ms(),
    })
}

pub fn build_sanitized_heartbeat_payload(store: &Store) -> Result<Value> {
    let manifest = build_manifest(store)?;
    let owner_uid = manifest.account_user_id.as_deref();
    let owners = store.list_local_project_owners()?;
    let projects = store
        .list_local_projects()?
        .into_iter()
        .filter(|p| !p.is_quick_chat())
        .filter(|p| {
            let proj_owner = owners.get(&p.id).and_then(|o| o.as_deref());
            match (owner_uid, proj_owner) {
                (Some(uid), Some(owner)) => uid == owner,
                _ => false,
            }
        })
        .take(20)
        .map(|p| {
            json!({
                "id": p.id,
                "name": p.name,
                "updatedAt": p.updated_at,
            })
        })
        .collect::<Vec<_>>();
    let active_jobs = store
        .list_active_local_jobs()?
        .into_iter()
        .filter(|job| owner_uid.is_some() && job.owner_user_id.as_deref() == owner_uid)
        .take(10)
        .map(|job| {
            json!({
                "id": job.id,
                "projectId": job.project_id,
                "toolName": job.tool_name,
                "status": job.status,
                "phase": job.phase,
                "currentItem": job.current_item,
                "updatedAt": job.updated_at,
            })
        })
        .collect::<Vec<_>>();

    Ok(json!({
        "nodeId": manifest.node_id,
        "deviceName": manifest.hostname,
        "os": manifest.os,
        "arch": manifest.arch,
        "appVersion": manifest.app_version,
        "capabilities": {
            "cpuCores": manifest.hardware.cpu_cores,
            "totalMemoryBytes": manifest.hardware.total_memory_bytes,
            "availableMemoryBytes": manifest.hardware.available_memory_bytes,
            "software": manifest.software.iter().map(|sw| json!({
                "id": sw.id,
                "name": sw.name,
                "ready": sw.ready,
                "source": sw.source,
            })).collect::<Vec<_>>(),
            "datasetCount": manifest.discovered_datasets.len(),
        },
        "projectsSummary": projects,
        "activeJobs": active_jobs,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_nested_metabolomics_datasets_within_authorized_root() {
        let temp =
            std::env::temp_dir().join(format!("orx-discovery-test-{}", uuid::Uuid::new_v4()));
        let pos = temp.join("StudyA/POS");
        let neg = temp.join("StudyA/NEG");
        std::fs::create_dir_all(&pos).unwrap();
        std::fs::create_dir_all(&neg).unwrap();
        std::fs::write(pos.join("S01_POS.mzML"), "<mzML/>").unwrap();
        std::fs::create_dir_all(neg.join("S02_NEG.d/AcqData")).unwrap();
        std::fs::write(neg.join("S02_NEG.d/AcqData/MS.bin"), b"123456").unwrap();

        let cfg = LocalCapabilitiesConfig {
            node_id: "node-1".into(),
            software_overrides: BTreeMap::new(),
            authorized_roots: vec![AuthorizedRoot {
                id: "root-1".into(),
                path: temp.to_string_lossy().into_owned(),
                label: "TestRoot".into(),
                owner_user_id: Some("u1".into()),
                added_at: 1,
            }],
        };

        let found = scan_authorized_roots(&cfg, Some("u1"));
        assert_eq!(found.len(), 2);
        assert!(found.iter().any(|d| d.name == "POS" && d.mzml_count == 1));
        assert!(found
            .iter()
            .any(|d| d.name == "NEG" && d.raw_count == 1 && d.total_bytes >= 6));
        assert!(scan_authorized_roots(&cfg, Some("u2")).is_empty());

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn rejects_msdial_gui_exe_override() {
        let temp = std::env::temp_dir().join(format!("orx-sw-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&temp).unwrap();
        let gui = temp.join("MSDIAL.exe");
        std::fs::write(&gui, b"mz").unwrap();
        let err = set_software_override("msdial", Some(gui.to_str().unwrap())).unwrap_err();
        assert!(err.to_string().contains("MsdialConsoleApp"));
        let _ = std::fs::remove_dir_all(&temp);
    }
}
