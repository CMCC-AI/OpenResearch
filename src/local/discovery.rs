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
pub const REQUIRED_MSP_FILES: [&str; 4] = [
    "MSMS-Public_experimentspectra-pos-VS19.msp",
    "MSMS-Public_experimentspectra-neg-VS19.msp",
    "MSMS-Pos-GNPS.msp",
    "MSMS-Neg-GNPS.msp",
];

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
    pub database_dir: Option<String>,
    #[serde(default)]
    pub authorized_roots: Vec<AuthorizedRoot>,
}

impl Default for LocalCapabilitiesConfig {
    fn default() -> Self {
        Self {
            node_id: uuid::Uuid::new_v4().to_string(),
            software_overrides: BTreeMap::new(),
            database_dir: None,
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
pub struct MspFileStatus {
    pub name: String,
    pub present: bool,
    pub size_bytes: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetabolomicsDatabaseStatus {
    pub path: Option<String>,
    pub source: &'static str,
    pub msp_ready: bool,
    pub required_msp_count: usize,
    pub present_msp_count: usize,
    pub msp_files: Vec<MspFileStatus>,
    pub hsa_pathway_ready: bool,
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
    pub same_email_other_env_project_count: usize,
    pub hardware: HardwareInfo,
    pub software: Vec<SoftwareStatus>,
    pub database: MetabolomicsDatabaseStatus,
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

pub fn python_override() -> Option<String> {
    load_config()
        .ok()
        .and_then(|c| c.software_overrides.get("python").cloned())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && Path::new(s).is_file())
}

pub fn database_dir_override() -> Option<PathBuf> {
    load_config()
        .ok()
        .and_then(|c| c.database_dir)
        .map(|s| PathBuf::from(s.trim()))
        .filter(|p| p.is_dir())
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

/// Read the active local `orx` HTTP server port from `local-runtime.json`, if present.
pub fn read_runtime_manifest_port() -> Option<u16> {
    let raw = std::fs::read_to_string(runtime_manifest_path()).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    let port = val.get("port")?.as_u64()?;
    u16::try_from(port).ok().filter(|p| *p != 0)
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
fn read_win_reg_str(
    hkey: windows_sys::Win32::System::Registry::HKEY,
    name: &str,
) -> Option<String> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{RegGetValueW, RRF_RT_REG_SZ};
    let val: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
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

#[cfg(windows)]
fn proteowizard_registry_dirs() -> Vec<PathBuf> {
    use windows_sys::Win32::Foundation::{ERROR_NO_MORE_ITEMS, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
        KEY_READ,
    };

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
        let base_wide: Vec<u16> = base_path.encode_utf16().chain(Some(0)).collect();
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
                let disp = read_win_reg_str(sub_key, "DisplayName").unwrap_or_default();
                if disp.to_ascii_lowercase().contains("proteowizard") {
                    if let Some(loc) = read_win_reg_str(sub_key, "InstallLocation") {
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

#[cfg(windows)]
fn r_registry_dirs() -> Vec<PathBuf> {
    use windows_sys::Win32::Foundation::{ERROR_NO_MORE_ITEMS, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE,
        KEY_READ,
    };

    let mut dirs = Vec::new();
    for (root, base_path) in [
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\R-core\R"),
        (HKEY_CURRENT_USER, r"Software\R-core\R"),
        (HKEY_LOCAL_MACHINE, r"SOFTWARE\WOW6432Node\R-core\R"),
    ] {
        let base_wide: Vec<u16> = base_path.encode_utf16().chain(Some(0)).collect();
        let mut parent: HKEY = std::ptr::null_mut();
        if unsafe { RegOpenKeyExW(root, base_wide.as_ptr(), 0, KEY_READ, &mut parent) }
            != ERROR_SUCCESS
        {
            continue;
        }
        if let Some(inst) = read_win_reg_str(parent, "InstallPath") {
            dirs.push(PathBuf::from(inst));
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
                if let Some(inst) = read_win_reg_str(sub_key, "InstallPath") {
                    dirs.push(PathBuf::from(inst));
                }
                unsafe { RegCloseKey(sub_key) };
            }
        }
        unsafe { RegCloseKey(parent) };
    }
    dirs
}

#[cfg(not(windows))]
fn r_registry_dirs() -> Vec<PathBuf> {
    Vec::new()
}

#[derive(Clone, Debug, Default)]
struct DotnetRuntimeInfo {
    root: Option<PathBuf>,
    source: &'static str,
    versions: Vec<String>,
    has_net8: bool,
    has_net10: bool,
}

pub(crate) fn parse_dotnet_list_runtimes(stdout: &str) -> Vec<String> {
    let mut out = BTreeSet::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("Microsoft.NETCore.App ")
            || trimmed.starts_with("Microsoft.WindowsDesktop.App ")
        {
            if let Some(ver) = trimmed.split_whitespace().nth(1) {
                if !ver.is_empty() {
                    out.insert(ver.to_string());
                }
            }
        }
    }
    out.into_iter().collect()
}

pub(crate) fn parse_required_dotnet_major(json_text: &str) -> Option<u32> {
    let v: Value = serde_json::from_str(json_text).ok()?;
    let opts = v.get("runtimeOptions")?;
    if let Some(ver) = opts
        .get("framework")
        .and_then(|f| f.get("version"))
        .and_then(Value::as_str)
    {
        return ver.split('.').next()?.parse::<u32>().ok();
    }
    if let Some(arr) = opts.get("frameworks").and_then(Value::as_array) {
        for item in arr {
            let name = item.get("name").and_then(Value::as_str);
            if name == Some("Microsoft.NETCore.App") || name == Some("Microsoft.WindowsDesktop.App")
            {
                if let Some(ver) = item.get("version").and_then(Value::as_str) {
                    if let Ok(major) = ver.split('.').next().unwrap_or_default().parse::<u32>() {
                        return Some(major);
                    }
                }
            }
        }
    }
    None
}

fn required_dotnet_major_for_exe(exe: &Path) -> Option<u32> {
    let dir = exe.parent()?;
    if dir.join("coreclr.dll").is_file() || dir.join("libcoreclr.so").is_file() {
        return None;
    }
    let stem = exe.file_stem()?.to_string_lossy();
    let cfg_path = dir.join(format!("{stem}.runtimeconfig.json"));
    let raw = std::fs::read_to_string(cfg_path).ok()?;
    parse_required_dotnet_major(&raw)
}

fn collect_dotnet_versions_under(root: &Path, out: &mut BTreeSet<String>) {
    for sub in ["Microsoft.NETCore.App", "Microsoft.WindowsDesktop.App"] {
        let shared = root.join("shared").join(sub);
        let Ok(entries) = std::fs::read_dir(shared) else {
            continue;
        };
        for entry in entries.flatten() {
            if entry.path().is_dir() {
                let name = entry.file_name().to_string_lossy().trim().to_string();
                if name.chars().next().is_some_and(|c| c.is_ascii_digit()) {
                    out.insert(name);
                }
            }
        }
    }
}

fn discover_dotnet_runtime() -> DotnetRuntimeInfo {
    let mut candidates: Vec<(PathBuf, &'static str)> = Vec::new();
    for env_key in ["DOTNET_ROOT", "DOTNET_ROOT(x86)"] {
        if let Ok(val) = std::env::var(env_key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                candidates.push((PathBuf::from(trimmed), "env"));
            }
        }
    }
    if let Some(dotnet_exe) = find_in_path(&["dotnet.exe", "dotnet"]) {
        if let Some(parent) = dotnet_exe.parent() {
            candidates.push((parent.to_path_buf(), "path"));
        }
    }
    if cfg!(windows) {
        if let Ok(pf) = std::env::var("ProgramFiles") {
            candidates.push((PathBuf::from(pf).join("dotnet"), "scan"));
        }
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            candidates.push((PathBuf::from(local_app).join("Microsoft/dotnet"), "scan"));
        }
        for fixed in [
            r"C:\Program Files\dotnet",
            r"D:\Software\dotnet8",
            r"D:\Software\dotnet",
            r"D:\dotnet",
        ] {
            candidates.push((PathBuf::from(fixed), "scan"));
        }
    } else {
        candidates.push((PathBuf::from("/usr/share/dotnet"), "scan"));
        candidates.push((PathBuf::from("/usr/local/share/dotnet"), "scan"));
        if let Some(home) = dirs::home_dir() {
            candidates.push((home.join(".dotnet"), "scan"));
        }
    }

    let mut versions_set = BTreeSet::new();
    let mut primary_root: Option<PathBuf> = None;
    let mut primary_source = "missing";
    let mut seen_dirs = BTreeSet::new();

    for (dir, source) in candidates {
        if !dir.is_dir() || !seen_dirs.insert(dir.clone()) {
            continue;
        }
        let before = versions_set.len();
        collect_dotnet_versions_under(&dir, &mut versions_set);
        if versions_set.len() > before && primary_root.is_none() {
            primary_root = Some(dir);
            primary_source = source;
        }
    }

    if versions_set.is_empty() {
        let cli = primary_root
            .as_ref()
            .map(|r| {
                r.join(if cfg!(windows) {
                    "dotnet.exe"
                } else {
                    "dotnet"
                })
            })
            .filter(|p| p.is_file())
            .or_else(|| find_in_path(&["dotnet.exe", "dotnet"]));
        if let Some(exe) = cli {
            let mut cmd = std::process::Command::new(&exe);
            cmd.arg("--list-runtimes");
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            if let Ok(output) = cmd.output() {
                if output.status.success() {
                    let parsed =
                        parse_dotnet_list_runtimes(&String::from_utf8_lossy(&output.stdout));
                    if !parsed.is_empty() {
                        versions_set.extend(parsed);
                        if primary_root.is_none() {
                            primary_root = exe.parent().map(Path::to_path_buf);
                            primary_source = "path";
                        }
                    }
                }
            }
        }
    }

    let versions: Vec<String> = versions_set.into_iter().collect();
    let has_net8 = versions.iter().any(|v| v.starts_with("8."));
    let has_net10 = versions.iter().any(|v| v.starts_with("10."));
    DotnetRuntimeInfo {
        root: primary_root,
        source: primary_source,
        versions,
        has_net8,
        has_net10,
    }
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

fn msconvert_status_for_path(
    p: PathBuf,
    source: &'static str,
    default_hint: String,
    dotnet: &DotnetRuntimeInfo,
) -> SoftwareStatus {
    let req_major = if cfg!(windows) {
        required_dotnet_major_for_exe(&p)
    } else {
        None
    };
    if cfg!(windows) && req_major == Some(10) && !dotnet.has_net10 {
        return SoftwareStatus {
            id: "msconvert".into(),
            name: "ProteoWizard msconvert".into(),
            ready: false,
            path: Some(p.to_string_lossy().into_owned()),
            version: None,
            source,
            hint: "已发现 msconvert.exe，但本机缺少 .NET 10 Runtime；请安装 .NET 10 Runtime 或配置 DOTNET_ROOT".into(),
            gui_only_path: None,
        };
    }
    SoftwareStatus {
        id: "msconvert".into(),
        name: "ProteoWizard msconvert".into(),
        ready: true,
        path: Some(p.to_string_lossy().into_owned()),
        version: None,
        source,
        hint: default_hint,
        gui_only_path: None,
    }
}

fn detect_msconvert(cfg: &LocalCapabilitiesConfig, dotnet: &DotnetRuntimeInfo) -> SoftwareStatus {
    if let Some(override_path) = cfg.software_overrides.get("msconvert") {
        let p = PathBuf::from(override_path);
        if p.is_file() {
            return msconvert_status_for_path(
                p,
                "override",
                "已使用手动配置的 msconvert 路径".into(),
                dotnet,
            );
        }
    }
    if let Ok(env_val) = std::env::var("MSCONVERT_PATH") {
        let p = PathBuf::from(env_val.trim());
        if !env_val.trim().is_empty() && p.is_file() {
            return msconvert_status_for_path(
                p,
                "env",
                "通过 MSCONVERT_PATH 环境变量就绪".into(),
                dotnet,
            );
        }
    }
    for reg_dir in proteowizard_registry_dirs() {
        let candidate = reg_dir.join(if cfg!(windows) {
            "msconvert.exe"
        } else {
            "msconvert"
        });
        if candidate.is_file() {
            return msconvert_status_for_path(
                candidate,
                "registry",
                "通过 Windows 注册表自动发现 ProteoWizard".into(),
                dotnet,
            );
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
        for drive in [r"C:\", r"D:\", r"D:\Software", r"D:\Tools", r"E:\Software"] {
            let p = PathBuf::from(drive);
            if p.is_dir() {
                roots.push(p);
            }
        }
        if let Some(found) = scan_subdirs_for_exe(
            &roots,
            "proteowizard",
            &["msconvert.exe"],
            2,
            MSDIAL_SCAN_BUDGET,
        ) {
            return msconvert_status_for_path(
                found,
                "scan",
                "通过本机安装目录扫描发现 ProteoWizard msconvert.exe".into(),
                dotnet,
            );
        }
    }
    if let Some(found) = find_in_path(&["msconvert.exe", "msconvert"]) {
        return msconvert_status_for_path(found, "path", "通过系统 PATH 自动发现".into(), dotnet);
    }
    SoftwareStatus {
        id: "msconvert".into(),
        name: "ProteoWizard msconvert".into(),
        ready: false,
        path: None,
        version: None,
        source: "missing",
        hint: if cfg!(windows) {
            "未自动发现 msconvert.exe（支持 Thermo/Agilent/SCIEX/Shimadzu 原始转码）；若已安装 ProteoWizard，请点击选择目录或输入 msconvert.exe 路径".into()
        } else {
            "未配置本地 msconvert（若处理已导出的 .mzML 可跳过此项）".into()
        },
        gui_only_path: None,
    }
}

fn msdial_status_for_path(
    p: PathBuf,
    source: &'static str,
    default_hint: String,
    dotnet: &DotnetRuntimeInfo,
) -> SoftwareStatus {
    let is_self_contained = p
        .parent()
        .is_some_and(|d| d.join("coreclr.dll").is_file() || d.join("libcoreclr.so").is_file());
    let req_major = if cfg!(windows) && !is_self_contained {
        required_dotnet_major_for_exe(&p)
            .or_else(|| p.with_extension("deps.json").is_file().then_some(8))
    } else {
        None
    };
    if cfg!(windows) && req_major == Some(8) && !dotnet.has_net8 {
        return SoftwareStatus {
            id: "msdial".into(),
            name: "MS-DIAL Console (MSDIALCUI / MsdialConsoleApp)".into(),
            ready: false,
            path: Some(p.to_string_lossy().into_owned()),
            version: None,
            source,
            hint: "已发现 MS-DIAL Console，但本机缺少 .NET 8 Runtime；请安装 .NET 8 Runtime 或设置 DOTNET_ROOT".into(),
            gui_only_path: None,
        };
    }
    SoftwareStatus {
        id: "msdial".into(),
        name: "MS-DIAL Console (MSDIALCUI / MsdialConsoleApp)".into(),
        ready: true,
        path: Some(p.to_string_lossy().into_owned()),
        version: None,
        source,
        hint: default_hint,
        gui_only_path: None,
    }
}

fn detect_msdial(cfg: &LocalCapabilitiesConfig, dotnet: &DotnetRuntimeInfo) -> SoftwareStatus {
    if let Some(override_path) = cfg.software_overrides.get("msdial") {
        let p = PathBuf::from(override_path);
        if p.is_file() {
            return msdial_status_for_path(
                p,
                "override",
                "已使用手动配置的 MS-DIAL Console 路径".into(),
                dotnet,
            );
        }
    }
    if let Ok(env_val) = std::env::var("MSDIAL_PATH") {
        let p = PathBuf::from(env_val.trim());
        if !env_val.trim().is_empty() && p.is_file() {
            return msdial_status_for_path(
                p,
                "env",
                "通过 MSDIAL_PATH 环境变量就绪".into(),
                dotnet,
            );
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
            &["MSDIALCUI.exe", "MsdialConsoleApp.exe"],
            2,
            MSDIAL_SCAN_BUDGET,
        ) {
            return msdial_status_for_path(
                found,
                "scan",
                "通过 Windows 本机目录扫描发现 MS-DIAL Console".into(),
                dotnet,
            );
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
            "/opt/msdial/MSDIALCUI",
            "/opt/msdial/MsdialConsoleApp",
            "/usr/local/bin/MSDIALCUI",
            "/usr/local/bin/MsdialConsoleApp",
        ] {
            let p = PathBuf::from(candidate);
            if p.is_file() {
                return msdial_status_for_path(
                    p,
                    "scan",
                    "通过标准 Linux 路径发现 MS-DIAL Console".into(),
                    dotnet,
                );
            }
        }
    }

    if let Some(found) = find_in_path(&[
        "MSDIALCUI.exe",
        "MsdialConsoleApp.exe",
        "MSDIALCUI",
        "MsdialConsoleApp",
    ]) {
        return msdial_status_for_path(found, "path", "通过系统 PATH 自动发现".into(), dotnet);
    }

    let gui_hint = gui_only.as_ref().map(|p| p.to_string_lossy().into_owned());
    SoftwareStatus {
        id: "msdial".into(),
        name: "MS-DIAL Console (MSDIALCUI / MsdialConsoleApp)".into(),
        ready: false,
        path: None,
        version: None,
        source: "missing",
        hint: if let Some(gui) = &gui_hint {
            format!(
                "检测到桌面版 MS-DIAL（{gui}），但同目录缺少命令行执行器 MSDIALCUI.exe / MsdialConsoleApp.exe；请下载 MSDIAL.console.v5.5.*-windows-net8.zip 并选择其目录"
            )
        } else {
            "未自动发现 MSDIALCUI.exe / MsdialConsoleApp.exe；请解压 MS-DIAL Console 版并选择目录或输入可执行文件路径".into()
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

fn find_rscript_in_install_dir(root: &Path) -> Option<PathBuf> {
    for rel in ["bin/Rscript.exe", "bin/x64/Rscript.exe", "Rscript.exe"] {
        let candidate = root.join(rel);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn detect_rscript(cfg: &LocalCapabilitiesConfig) -> SoftwareStatus {
    if let Some(override_path) = cfg.software_overrides.get("rscript") {
        let p = PathBuf::from(override_path);
        if p.is_file() {
            return SoftwareStatus {
                id: "rscript".into(),
                name: "R / MetaboAnalystR".into(),
                ready: true,
                path: Some(p.to_string_lossy().into_owned()),
                version: None,
                source: "override",
                hint: "已使用手动配置的 Rscript 路径".into(),
                gui_only_path: None,
            };
        }
    }
    if let Ok(env_val) = std::env::var("RSCRIPT_PATH") {
        let p = PathBuf::from(env_val.trim());
        if !env_val.trim().is_empty() && p.is_file() {
            return SoftwareStatus {
                id: "rscript".into(),
                name: "R / MetaboAnalystR".into(),
                ready: true,
                path: Some(p.to_string_lossy().into_owned()),
                version: None,
                source: "env",
                hint: "通过 RSCRIPT_PATH 环境变量就绪".into(),
                gui_only_path: None,
            };
        }
    }
    for reg_dir in r_registry_dirs() {
        if let Some(exe) = find_rscript_in_install_dir(&reg_dir) {
            return SoftwareStatus {
                id: "rscript".into(),
                name: "R / MetaboAnalystR".into(),
                ready: true,
                path: Some(exe.to_string_lossy().into_owned()),
                version: None,
                source: "registry",
                hint: "通过 Windows 注册表自动发现 Rscript.exe".into(),
                gui_only_path: None,
            };
        }
    }
    if cfg!(windows) {
        let mut base_dirs = Vec::new();
        if let Ok(pf) = std::env::var("ProgramFiles") {
            base_dirs.push(PathBuf::from(pf).join("R"));
        }
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            base_dirs.push(PathBuf::from(local_app).join("Programs/R"));
        }
        base_dirs.push(PathBuf::from(r"C:\Program Files\R"));
        base_dirs.push(PathBuf::from(r"D:\Software\R"));
        for base in base_dirs {
            if !base.is_dir() {
                continue;
            }
            let Ok(entries) = std::fs::read_dir(&base) else {
                continue;
            };
            let mut subdirs: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            subdirs.sort();
            subdirs.reverse();
            for dir in subdirs {
                if let Some(exe) = find_rscript_in_install_dir(&dir) {
                    return SoftwareStatus {
                        id: "rscript".into(),
                        name: "R / MetaboAnalystR".into(),
                        ready: true,
                        path: Some(exe.to_string_lossy().into_owned()),
                        version: None,
                        source: "scan",
                        hint: "通过 Windows R 默认安装目录自动发现 Rscript.exe".into(),
                        gui_only_path: None,
                    };
                }
            }
        }
    }
    if let Some(found) = find_in_path(&["Rscript.exe", "Rscript"]) {
        return SoftwareStatus {
            id: "rscript".into(),
            name: "R / MetaboAnalystR".into(),
            ready: true,
            path: Some(found.to_string_lossy().into_owned()),
            version: None,
            source: "path",
            hint: "通过系统 PATH 自动发现".into(),
            gui_only_path: None,
        };
    }
    SoftwareStatus {
        id: "rscript".into(),
        name: "R / MetaboAnalystR".into(),
        ready: false,
        path: None,
        version: None,
        source: "missing",
        hint:
            "可选：仅在正式 KEGG 通路富集分析时安装 R（如 4.6.1）+ MetaboAnalystR 4.x（如 4.3.0）"
                .into(),
        gui_only_path: None,
    }
}

fn detect_dotnet_status(dotnet: &DotnetRuntimeInfo) -> SoftwareStatus {
    let version = (!dotnet.versions.is_empty()).then(|| dotnet.versions.join(", "));
    let hint = if dotnet.has_net8 && dotnet.has_net10 {
        ".NET 8 与 .NET 10 运行时均已就绪（MS-DIAL 5.5 与 ProteoWizard 4.x 可用）".into()
    } else if dotnet.has_net8 {
        "已检测到 .NET 8 Runtime（满足 MS-DIAL 5.5）；若使用 ProteoWizard 4.x 需另装 .NET 10".into()
    } else if dotnet.has_net10 {
        "已检测到 .NET 10 Runtime，但缺少 MS-DIAL 5.5 所需的 .NET 8 Runtime".into()
    } else if cfg!(windows) {
        "未检测到 .NET 8 Runtime（MS-DIAL 5.5 启动前提），请安装 .NET 8 或设置 DOTNET_ROOT".into()
    } else {
        "可选：仅 Windows MS-DIAL 5.5 / ProteoWizard 4.x 依赖本机 .NET Runtime".into()
    };
    SoftwareStatus {
        id: "dotnet".into(),
        name: ".NET Runtime (8 / 10)".into(),
        ready: dotnet.has_net8,
        path: dotnet
            .root
            .as_ref()
            .map(|p| p.to_string_lossy().into_owned()),
        version,
        source: dotnet.source,
        hint,
        gui_only_path: None,
    }
}

fn detect_python_status(cfg: &LocalCapabilitiesConfig) -> SoftwareStatus {
    if let Some(override_path) = cfg.software_overrides.get("python") {
        let p = PathBuf::from(override_path);
        if p.is_file() {
            return SoftwareStatus {
                id: "python".into(),
                name: "Python 科学计算运行时".into(),
                ready: true,
                path: Some(p.to_string_lossy().into_owned()),
                version: None,
                source: "override",
                hint: "已使用手动配置的独立 Python / venv 解释器".into(),
                gui_only_path: None,
            };
        }
    }
    if let Ok(env_val) = std::env::var("ORX_METABOLOMICS_PYTHON") {
        let p = PathBuf::from(env_val.trim());
        if !env_val.trim().is_empty() && p.is_file() {
            return SoftwareStatus {
                id: "python".into(),
                name: "Python 科学计算运行时".into(),
                ready: true,
                path: Some(p.to_string_lossy().into_owned()),
                version: None,
                source: "env",
                hint: "通过 ORX_METABOLOMICS_PYTHON 环境变量就绪".into(),
                gui_only_path: None,
            };
        }
    }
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
            "Python 代谢组学调度内核就绪（也可指定独立 venv 目录或 python.exe）".into()
        } else {
            "未发现可用 Python 解释器；请选择独立 venv 目录（含 Scripts/python.exe）或设置 ORX_METABOLOMICS_PYTHON".into()
        },
        gui_only_path: None,
    }
}

pub fn discover_software(cfg: &LocalCapabilitiesConfig) -> Vec<SoftwareStatus> {
    let dotnet = discover_dotnet_runtime();
    vec![
        detect_msconvert(cfg, &dotnet),
        detect_msdial(cfg, &dotnet),
        detect_dotnet_status(&dotnet),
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
        detect_python_status(cfg),
        detect_rscript(cfg),
    ]
}

fn find_msp_in_db_dir(db_dir: &Path, filename: &str) -> Option<PathBuf> {
    [
        db_dir.join("msdial_lib").join(filename),
        db_dir.join(filename),
    ]
    .into_iter()
    .find(|candidate| candidate.is_file())
}

fn normalize_database_dir(p: PathBuf) -> PathBuf {
    if p.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|n| n.eq_ignore_ascii_case("msdial_lib"))
    {
        if let Some(parent) = p.parent().filter(|parent| parent.is_dir()) {
            return parent.to_path_buf();
        }
    }
    p
}

fn env_database_dir() -> Option<(PathBuf, &'static str)> {
    if let Ok(env_val) = std::env::var("METABOLOMICS_DATABASE_DIR") {
        let trimmed = env_val.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.is_dir() {
                return Some((normalize_database_dir(p), "env"));
            }
        }
    }
    if let Some(reg_val) = crate::local::shell_env::registry_env_var("METABOLOMICS_DATABASE_DIR") {
        let p = PathBuf::from(reg_val.trim());
        if p.is_dir() {
            return Some((normalize_database_dir(p), "registry"));
        }
    }
    None
}

pub fn inspect_database_status(cfg: &LocalCapabilitiesConfig) -> MetabolomicsDatabaseStatus {
    let pkg_dir = crate::local::metabolomics::resolve_package_dir().ok();
    let (resolved_dir, source): (Option<PathBuf>, &'static str) = if let Some(dir_str) = cfg
        .database_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let p = PathBuf::from(dir_str);
        if p.is_dir() {
            (Some(normalize_database_dir(p)), "override")
        } else {
            (None, "missing")
        }
    } else if let Some((p, src)) = env_database_dir() {
        (Some(p), src)
    } else if let Some(pkg) = pkg_dir.as_ref() {
        match crate::local::metabolomics::resolve_database_dir(pkg) {
            Some(p) => (Some(p), "bundled"),
            None => (None, "missing"),
        }
    } else {
        (None, "missing")
    };

    let mut present_msp_count = 0_usize;
    let msp_files = REQUIRED_MSP_FILES
        .iter()
        .map(|&name| {
            let found = resolved_dir
                .as_ref()
                .and_then(|dir| find_msp_in_db_dir(dir, name));
            let size_bytes = found
                .as_ref()
                .and_then(|p| std::fs::metadata(p).ok())
                .map(|m| m.len());
            let present = found.is_some();
            if present {
                present_msp_count += 1;
            }
            MspFileStatus {
                name: name.to_string(),
                present,
                size_bytes,
            }
        })
        .collect::<Vec<_>>();

    let hsa_pathway_ready = resolved_dir.as_ref().is_some_and(|dir| {
        dir.join("pathway/metaboanalyst/hsa/current/hsa.qs")
            .is_file()
    }) || pkg_dir.as_ref().is_some_and(|pkg| {
        pkg.join("database/pathway/metaboanalyst/hsa/current/hsa.qs")
            .is_file()
    });

    MetabolomicsDatabaseStatus {
        path: resolved_dir.map(|p| p.to_string_lossy().into_owned()),
        source,
        msp_ready: present_msp_count == REQUIRED_MSP_FILES.len(),
        required_msp_count: REQUIRED_MSP_FILES.len(),
        present_msp_count,
        msp_files,
        hsa_pathway_ready,
    }
}

pub fn set_database_dir(raw_path: Option<&str>) -> Result<MetabolomicsDatabaseStatus> {
    let cfg = {
        let _lock = CONFIG_LOCK
            .lock()
            .map_err(|_| anyhow!("本地能力配置锁不可用"))?;
        let mut cfg = load_config_unlocked()?;
        match raw_path.map(str::trim).filter(|s| !s.is_empty()) {
            Some(dir_str) => {
                let p = crate::paths::canonicalize(Path::new(dir_str))
                    .map_err(|e| anyhow!("无法访问谱库目录 {dir_str}：{e}"))?;
                if !p.is_dir() {
                    return Err(anyhow!("谱库路径必须是文件夹：{}", p.display()));
                }
                let normalized = if p
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.eq_ignore_ascii_case("msdial_lib"))
                {
                    p.parent().map(Path::to_path_buf).unwrap_or(p)
                } else {
                    p
                };
                cfg.database_dir = Some(normalized.to_string_lossy().into_owned());
            }
            None => {
                cfg.database_dir = None;
            }
        }
        save_config_unlocked(&cfg)?;
        cfg
    };
    Ok(inspect_database_status(&cfg))
}

pub fn resolved_env_overrides() -> Vec<(&'static str, String)> {
    let Ok(cfg) = load_config() else {
        return Vec::new();
    };
    let mut vars = Vec::new();
    let mappings = [
        ("msconvert", "MSCONVERT_PATH"),
        ("msdial", "MSDIAL_PATH"),
        ("thermorawfileparser", "THERMORAWFILEPARSER_PATH"),
        ("rscript", "RSCRIPT_PATH"),
        ("python", "ORX_METABOLOMICS_PYTHON"),
    ];
    let mut need_scan = false;
    for (id, env_key) in mappings {
        if let Some(override_path) = cfg.software_overrides.get(id) {
            let p = override_path.trim();
            if !p.is_empty() && Path::new(p).is_file() {
                vars.push((env_key, p.to_string()));
                continue;
            }
        }
        if std::env::var_os(env_key).is_none_or(|v| v.is_empty()) {
            if let Some(reg_val) = crate::local::shell_env::registry_env_var(env_key) {
                if Path::new(&reg_val).exists() {
                    vars.push((env_key, reg_val));
                    continue;
                }
            }
            need_scan = true;
        }
    }
    if need_scan {
        let discovered = discover_software(&cfg);
        for (id, env_key) in mappings {
            if cfg
                .software_overrides
                .get(id)
                .is_some_and(|p| Path::new(p.trim()).is_file())
            {
                continue;
            }
            if vars.iter().any(|(k, _)| *k == env_key) {
                continue;
            }
            if std::env::var_os(env_key).is_none_or(|v| v.is_empty()) {
                if let Some(path) = discovered
                    .iter()
                    .find(|s| s.id == id && s.ready)
                    .and_then(|s| s.path.as_ref())
                {
                    vars.push((env_key, path.clone()));
                }
            }
        }
    }
    if let Some(db_dir) = cfg
        .database_dir
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && Path::new(s).is_dir())
    {
        vars.push(("METABOLOMICS_DATABASE_DIR", db_dir.to_string()));
    } else if std::env::var_os("METABOLOMICS_DATABASE_DIR").is_none_or(|v| v.is_empty()) {
        if let Some((reg_dir, "registry")) = env_database_dir() {
            vars.push((
                "METABOLOMICS_DATABASE_DIR",
                reg_dir.to_string_lossy().into_owned(),
            ));
        }
    }
    vars
}

fn resolve_dir_executable(id: &str, dir: &Path) -> Result<PathBuf> {
    let candidates: &[&str] = match id {
        "msdial" => &[
            "MSDIALCUI.exe",
            "MsdialConsoleApp.exe",
            "MSDIALCUI",
            "MsdialConsoleApp",
        ],
        "msconvert" => &["msconvert.exe", "msconvert"],
        "rscript" => &[
            "bin/Rscript.exe",
            "bin/x64/Rscript.exe",
            "Rscript.exe",
            "bin/Rscript",
            "Rscript",
        ],
        "python" => &[
            "Scripts/python.exe",
            "python.exe",
            "bin/python3",
            "bin/python",
            "python",
        ],
        "thermorawfileparser" => &["ThermoRawFileParser.exe", "ThermoRawFileParser"],
        _ => &[],
    };
    for rel in candidates {
        let p = dir.join(rel);
        if p.is_file() {
            return Ok(p);
        }
    }
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten().take(32) {
            let sub = entry.path();
            if !sub.is_dir() {
                continue;
            }
            for rel in candidates {
                let p = sub.join(rel);
                if p.is_file() {
                    return Ok(p);
                }
            }
        }
    }
    if id == "msdial" {
        for gui_name in ["MSDIAL.exe", "MsdialGuiApp.exe"] {
            if dir.join(gui_name).is_file() {
                return Err(anyhow!(
                    "该目录仅包含 MS-DIAL 桌面界面程序（{gui_name}），请选择包含 MSDIALCUI.exe 或 MsdialConsoleApp.exe 的 Console 版目录"
                ));
            }
        }
    }
    Err(anyhow!("在目录 {} 中未找到 {id} 可执行程序", dir.display()))
}

pub fn set_software_override(id: &str, raw_path: Option<&str>) -> Result<Vec<SoftwareStatus>> {
    let allowed = [
        "msconvert",
        "msdial",
        "thermorawfileparser",
        "rscript",
        "python",
    ];
    if !allowed.contains(&id) {
        return Err(anyhow!("不支持的软件标识符：{id}"));
    }
    let cfg = {
        let _lock = CONFIG_LOCK
            .lock()
            .map_err(|_| anyhow!("本地能力配置锁不可用"))?;
        let mut cfg = load_config_unlocked()?;
        match raw_path.map(str::trim).filter(|s| !s.is_empty()) {
            Some(path_str) => {
                let p = crate::paths::canonicalize(Path::new(path_str))
                    .map_err(|e| anyhow!("无法访问软件路径 {path_str}：{e}"))?;
                let resolved = if p.is_dir() {
                    resolve_dir_executable(id, &p)?
                } else if p.is_file() {
                    p
                } else {
                    return Err(anyhow!("软件路径必须是文件或目录：{}", p.display()));
                };
                let file_name = resolved
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if id == "msdial" && (file_name == "msdial.exe" || file_name == "msdialguiapp.exe")
                {
                    return Err(anyhow!(
                        "所选为 MS-DIAL 桌面界面程序，请选择同目录下的 MSDIALCUI.exe / MsdialConsoleApp.exe（或命令行版本）"
                    ));
                }
                cfg.software_overrides
                    .insert(id.to_string(), resolved.to_string_lossy().into_owned());
            }
            None => {
                cfg.software_overrides.remove(id);
            }
        }
        save_config_unlocked(&cfg)?;
        cfg
    };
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

pub fn migrate_authorized_roots_owner(
    old_owners: &[String],
    include_unowned: bool,
    include_other_owners: bool,
    target_owner_user_id: &str,
) -> Result<usize> {
    let target = target_owner_user_id.trim();
    if target.is_empty() {
        return Ok(0);
    }
    let old_set: BTreeSet<&str> = old_owners
        .iter()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && *s != target)
        .collect();
    if old_set.is_empty() && !include_unowned && !include_other_owners {
        return Ok(0);
    }
    let _lock = CONFIG_LOCK
        .lock()
        .map_err(|_| anyhow!("本地能力配置锁不可用"))?;
    let mut cfg = load_config_unlocked()?;
    let mut migrated = 0usize;
    let mut seen_target_paths: BTreeSet<String> = cfg
        .authorized_roots
        .iter()
        .filter(|r| r.owner_user_id.as_deref() == Some(target))
        .map(|r| r.path.clone())
        .collect();
    let mut next_roots = Vec::with_capacity(cfg.authorized_roots.len());
    for mut root in cfg.authorized_roots.drain(..) {
        let should_migrate = match root.owner_user_id.as_deref().map(str::trim) {
            None | Some("") => include_unowned,
            Some(owner) if owner == target => false,
            Some(owner) => include_other_owners || old_set.contains(owner),
        };
        if should_migrate {
            migrated += 1;
            if seen_target_paths.contains(&root.path) {
                continue;
            }
            root.owner_user_id = Some(target.to_string());
            seen_target_paths.insert(root.path.clone());
        }
        next_roots.push(root);
    }
    cfg.authorized_roots = next_roots;
    if migrated > 0 {
        save_config_unlocked(&cfg)?;
    }
    Ok(migrated)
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
    let database = inspect_database_status(&cfg);
    let discovered_datasets = scan_authorized_roots(&cfg, owner_uid);
    let unowned_project_count = store.count_unowned_local_projects()?;
    let same_email_other_env_project_count = match gw.user.as_ref() {
        Some(u) => store.count_same_email_other_owner_projects(&u.id, &u.email)?,
        None => 0,
    };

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
            .unwrap_or_else(|| gw.configured_account_url.clone()),
        offline: gw.offline,
        unowned_project_count,
        same_email_other_env_project_count,
        hardware,
        software,
        database,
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
            "databaseReady": manifest.database.msp_ready,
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
            database_dir: None,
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
        assert!(err.to_string().contains("MSDIALCUI.exe"));
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn resolves_folder_overrides_and_database_dir() {
        let _guard = CONFIG_LOCK.lock().unwrap();
        let temp = std::env::temp_dir().join(format!("orx-win-disc-{}", uuid::Uuid::new_v4()));
        let msdial_dir = temp.join("MSDIAL.console.v5.5");
        let venv_dir = temp.join("venv-metabolomics/Scripts");
        let r_dir = temp.join("R/R-4.6.1/bin");
        let msp_dir = temp.join("db/msdial_lib");
        std::fs::create_dir_all(&msdial_dir).unwrap();
        std::fs::create_dir_all(&venv_dir).unwrap();
        std::fs::create_dir_all(&r_dir).unwrap();
        std::fs::create_dir_all(&msp_dir).unwrap();

        let cui = msdial_dir.join("MSDIALCUI.exe");
        std::fs::write(&cui, b"cui").unwrap();
        let py = venv_dir.join("python.exe");
        std::fs::write(&py, b"py").unwrap();
        let rscript = r_dir.join("Rscript.exe");
        std::fs::write(&rscript, b"r").unwrap();
        for name in REQUIRED_MSP_FILES {
            std::fs::write(msp_dir.join(name), b"NAME: Demo\n").unwrap();
        }
        drop(_guard);

        let mut cfg = LocalCapabilitiesConfig::default();
        let cui_found = resolve_dir_executable("msdial", &msdial_dir).unwrap();
        assert_eq!(cui_found, cui);
        let py_found = resolve_dir_executable("python", venv_dir.parent().unwrap()).unwrap();
        assert_eq!(py_found, py);
        let r_found = resolve_dir_executable("rscript", r_dir.parent().unwrap()).unwrap();
        assert_eq!(r_found, rscript);

        cfg.software_overrides
            .insert("msdial".into(), cui.to_string_lossy().into_owned());
        cfg.database_dir = Some(msp_dir.parent().unwrap().to_string_lossy().into_owned());
        let db_status = inspect_database_status(&cfg);
        assert!(db_status.msp_ready);
        assert_eq!(db_status.present_msp_count, 4);
        assert_eq!(db_status.source, "override");

        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn set_software_and_database_overrides_do_not_deadlock() {
        let data_tmp = std::env::temp_dir().join(format!("orx-disc-lock-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&data_tmp).unwrap();
        let msdial_dir = data_tmp.join("msdial");
        let msp_dir = data_tmp.join("db/msdial_lib");
        std::fs::create_dir_all(&msdial_dir).unwrap();
        std::fs::create_dir_all(&msp_dir).unwrap();
        std::fs::write(msdial_dir.join("MSDIALCUI.exe"), b"cui").unwrap();
        for name in REQUIRED_MSP_FILES {
            std::fs::write(msp_dir.join(name), b"NAME: Demo\n").unwrap();
        }

        let prev_data_dir = std::env::var_os("ORX_DATA_DIR");
        let prev_py = std::env::var_os("ORX_METABOLOMICS_PYTHON");
        std::env::set_var("ORX_DATA_DIR", &data_tmp);
        std::env::remove_var("ORX_METABOLOMICS_PYTHON");

        let sw = set_software_override("msdial", Some(msdial_dir.to_str().unwrap())).unwrap();
        assert!(sw.iter().any(|s| s.id == "msdial" && s.ready));
        let db = set_database_dir(Some(msp_dir.to_str().unwrap())).unwrap();
        assert!(db.msp_ready);
        let cleared = set_database_dir(None).unwrap();
        assert_ne!(cleared.source, "override");

        match prev_data_dir {
            Some(v) => std::env::set_var("ORX_DATA_DIR", v),
            None => std::env::remove_var("ORX_DATA_DIR"),
        }
        match prev_py {
            Some(v) => std::env::set_var("ORX_METABOLOMICS_PYTHON", v),
            None => std::env::remove_var("ORX_METABOLOMICS_PYTHON"),
        }
        let _ = std::fs::remove_dir_all(&data_tmp);
    }

    #[test]
    fn parses_dotnet_runtimes_and_runtimeconfig() {
        let out = "Microsoft.NETCore.App 8.0.24 [D:\\Software\\dotnet8\\shared\\Microsoft.NETCore.App]\nMicrosoft.NETCore.App 10.0.16 [D:\\Software\\dotnet8\\shared\\Microsoft.NETCore.App]\n";
        let versions = parse_dotnet_list_runtimes(out);
        assert_eq!(versions, vec!["10.0.16", "8.0.24"]);
        assert_eq!(
            parse_required_dotnet_major(r#"{"runtimeOptions":{"framework":{"version":"8.0.0"}}}"#),
            Some(8)
        );
        assert_eq!(
            parse_required_dotnet_major(
                r#"{"runtimeOptions":{"frameworks":[{"name":"Microsoft.NETCore.App","version":"10.0.1"}]}}"#
            ),
            Some(10)
        );
    }

    #[test]
    fn migrate_authorized_roots_owner_deduplicates_and_updates() {
        let _guard = CONFIG_LOCK.lock().unwrap();
        let data_tmp = std::env::temp_dir().join(format!("orx-root-mig-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&data_tmp).unwrap();
        let prev_data_dir = std::env::var_os("ORX_DATA_DIR");
        std::env::set_var("ORX_DATA_DIR", &data_tmp);

        let cfg = LocalCapabilitiesConfig {
            node_id: "node-1".into(),
            software_overrides: BTreeMap::new(),
            database_dir: None,
            authorized_roots: vec![
                AuthorizedRoot {
                    id: "r1".into(),
                    path: "/data/a".into(),
                    label: "A".into(),
                    owner_user_id: Some("staging-u".into()),
                    added_at: 1,
                },
                AuthorizedRoot {
                    id: "r2".into(),
                    path: "/data/a".into(),
                    label: "A prod".into(),
                    owner_user_id: Some("prod-u".into()),
                    added_at: 2,
                },
                AuthorizedRoot {
                    id: "r3".into(),
                    path: "/data/b".into(),
                    label: "B".into(),
                    owner_user_id: Some("staging-u".into()),
                    added_at: 3,
                },
                AuthorizedRoot {
                    id: "r4".into(),
                    path: "/data/c".into(),
                    label: "C".into(),
                    owner_user_id: Some("colleague-u".into()),
                    added_at: 4,
                },
            ],
        };
        save_config_unlocked(&cfg).unwrap();
        drop(_guard);

        let migrated =
            migrate_authorized_roots_owner(&["staging-u".into()], false, false, "prod-u").unwrap();
        assert_eq!(migrated, 2);
        let reloaded = load_config().unwrap();
        assert_eq!(reloaded.authorized_roots.len(), 3);
        assert!(reloaded
            .authorized_roots
            .iter()
            .any(|r| r.path == "/data/b" && r.owner_user_id.as_deref() == Some("prod-u")));
        assert!(reloaded
            .authorized_roots
            .iter()
            .any(|r| r.path == "/data/c" && r.owner_user_id.as_deref() == Some("colleague-u")));

        match prev_data_dir {
            Some(v) => std::env::set_var("ORX_DATA_DIR", v),
            None => std::env::remove_var("ORX_DATA_DIR"),
        }
        let _ = std::fs::remove_dir_all(&data_tmp);
    }
}
