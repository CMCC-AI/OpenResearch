//! Local hardware detection and live resource utilization telemetry.
//!
//! Zero dependency on `tokio`, `axum`, or `rusqlite`. Every probe degrades
//! independently so missing tools (e.g. `nvidia-smi`) or restricted `/proc`
//! never fail the caller.

use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

/// What "this machine" is, for the Compute settings card: the hardware a
/// `--backend local` run gets.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalHardware {
    pub hostname: String,
    pub os: &'static str,
    pub arch: &'static str,
    /// CPU brand string on macOS (e.g. "Apple M2 Pro"); NVIDIA-less Linux
    /// boxes just show cores/RAM.
    pub chip: Option<String>,
    pub cpu_count: usize,
    pub mem_bytes: Option<u64>,
    pub gpus: Vec<Gpu>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Gpu {
    pub name: String,
    pub mem_mib: Option<u64>,
}

/// Live utilization snapshot for a single GPU.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalGpuUsage {
    pub index: u32,
    pub name: String,
    pub util_percent: Option<f64>,
    pub mem_used_mib: Option<u64>,
    pub mem_total_mib: Option<u64>,
    pub temp_c: Option<u32>,
}

/// Live host CPU, memory, and GPU utilization snapshot.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalUsage {
    pub sampled_at_ms: u64,
    pub cpu_count: usize,
    pub load_avg_1m: Option<f64>,
    pub cpu_percent: Option<f64>,
    pub mem_total_bytes: Option<u64>,
    pub mem_used_bytes: Option<u64>,
    pub mem_available_bytes: Option<u64>,
    pub gpus: Vec<LocalGpuUsage>,
}

fn run_cmd(name: &str, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new(name).args(args).output().ok()?;
    out.status
        .success()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// Best-effort hardware probe. Every field degrades independently — a missing
/// `nvidia-smi` (or any probe failure) is an empty GPU list, never an error.
/// Blocking (subprocesses); call via `spawn_blocking` from async handlers.
pub fn hardware_info() -> LocalHardware {
    let mem_bytes = if cfg!(target_os = "macos") {
        run_cmd("sysctl", &["-n", "hw.memsize"]).and_then(|s| s.parse().ok())
    } else {
        std::fs::read_to_string("/proc/meminfo")
            .ok()
            .and_then(|raw| parse_proc_meminfo(&raw).0)
    };
    LocalHardware {
        hostname: run_cmd("hostname", &[]).unwrap_or_else(|| "unknown".to_string()),
        os: std::env::consts::OS,
        arch: std::env::consts::ARCH,
        chip: if cfg!(target_os = "macos") {
            run_cmd("sysctl", &["-n", "machdep.cpu.brand_string"])
        } else {
            None
        },
        cpu_count: std::thread::available_parallelism().map_or(0, |n| n.get()),
        mem_bytes,
        gpus: run_cmd(
            "nvidia-smi",
            &[
                "--query-gpu=name,memory.total",
                "--format=csv,noheader,nounits",
            ],
        )
        .map(|out| parse_nvidia_smi_csv(&out))
        .unwrap_or_default(),
    }
}

/// Best-effort live utilization probe (CPU load, RAM used/available, GPU usage).
/// Instant and non-sleeping; blocking subprocesses should be wrapped in
/// `spawn_blocking` when called from async handlers.
pub fn live_usage() -> LocalUsage {
    let cpu_count = std::thread::available_parallelism().map_or(0, |n| n.get());
    let (load_avg_1m, mem_total_bytes, mem_available_bytes) = if cfg!(target_os = "macos") {
        let load = run_cmd("sysctl", &["-n", "vm.loadavg"]).and_then(|s| parse_macos_loadavg(&s));
        let total = run_cmd("sysctl", &["-n", "hw.memsize"]).and_then(|s| s.parse().ok());
        let avail = run_cmd("vm_stat", &[]).and_then(|s| parse_macos_vm_stat(&s));
        (load, total, avail)
    } else {
        let load = std::fs::read_to_string("/proc/loadavg")
            .ok()
            .and_then(|raw| parse_proc_loadavg(&raw));
        let (total, avail) = std::fs::read_to_string("/proc/meminfo")
            .ok()
            .map(|raw| parse_proc_meminfo(&raw))
            .unwrap_or((None, None));
        (load, total, avail)
    };
    let cpu_percent = load_avg_1m
        .filter(|_| cpu_count > 0)
        .map(|load| ((load / cpu_count as f64) * 100.0).clamp(0.0, 100.0));
    let mem_used_bytes = match (mem_total_bytes, mem_available_bytes) {
        (Some(total), Some(avail)) => Some(total.saturating_sub(avail)),
        _ => None,
    };
    let gpus = run_cmd(
        "nvidia-smi",
        &[
            "--query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu",
            "--format=csv,noheader,nounits",
        ],
    )
    .map(|out| parse_nvidia_smi_usage_csv(&out))
    .unwrap_or_default();

    LocalUsage {
        sampled_at_ms: now_epoch_ms(),
        cpu_count,
        load_avg_1m,
        cpu_percent,
        mem_total_bytes,
        mem_used_bytes,
        mem_available_bytes,
        gpus,
    }
}

/// Parse Linux `/proc/meminfo` returning `(MemTotal bytes, MemAvailable bytes)`.
pub fn parse_proc_meminfo(raw: &str) -> (Option<u64>, Option<u64>) {
    let mut total = None;
    let mut avail = None;
    for line in raw.lines() {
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

/// Parse Linux `/proc/loadavg` returning the 1-minute load average.
pub fn parse_proc_loadavg(raw: &str) -> Option<f64> {
    raw.split_whitespace()
        .next()
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
}

/// Parse macOS `sysctl -n vm.loadavg` (format: `{ 1.23 1.45 1.67 }`).
pub fn parse_macos_loadavg(raw: &str) -> Option<f64> {
    let inner = raw.trim().trim_start_matches('{').trim_end_matches('}');
    inner
        .split_whitespace()
        .next()
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
}

/// Parse macOS `vm_stat` output, summing free + inactive + speculative + purgeable
/// pages multiplied by the reported page size as estimated available bytes.
pub fn parse_macos_vm_stat(raw: &str) -> Option<u64> {
    let page_size = raw
        .lines()
        .next()
        .and_then(|l| l.split("page size of ").nth(1))
        .and_then(|s| s.split_whitespace().next())
        .and_then(|n| n.parse::<u64>().ok())
        .unwrap_or(16_384);
    let mut available_pages = 0_u64;
    let mut saw_any = false;
    for line in raw.lines() {
        for prefix in [
            "Pages free:",
            "Pages inactive:",
            "Pages speculative:",
            "Pages purgeable:",
        ] {
            if let Some(rest) = line.strip_prefix(prefix) {
                if let Ok(pages) = rest.trim().trim_end_matches('.').parse::<u64>() {
                    available_pages = available_pages.saturating_add(pages);
                    saw_any = true;
                }
            }
        }
    }
    saw_any.then(|| available_pages.saturating_mul(page_size))
}

/// Parse `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`.
pub fn parse_nvidia_smi_csv(out: &str) -> Vec<Gpu> {
    out.lines()
        .filter(|l| !l.trim().is_empty())
        .map(|line| match line.rsplit_once(',') {
            Some((name, mem)) => Gpu {
                name: name.trim().to_string(),
                mem_mib: mem.trim().parse().ok(),
            },
            None => Gpu {
                name: line.trim().to_string(),
                mem_mib: None,
            },
        })
        .collect()
}

fn parse_optional_num<T: std::str::FromStr>(raw: &str) -> Option<T> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("[n/a]")
        || trimmed.eq_ignore_ascii_case("n/a")
        || trimmed.eq_ignore_ascii_case("[not supported]")
    {
        return None;
    }
    trimmed.parse::<T>().ok()
}

/// Parse `nvidia-smi --query-gpu=index,name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`.
pub fn parse_nvidia_smi_usage_csv(out: &str) -> Vec<LocalGpuUsage> {
    out.lines()
        .filter(|l| !l.trim().is_empty())
        .enumerate()
        .filter_map(|(fallback_idx, line)| {
            let fields: Vec<&str> = line.split(',').map(str::trim).collect();
            if fields.len() < 2 {
                return None;
            }
            let index = parse_optional_num::<u32>(fields[0]).unwrap_or(fallback_idx as u32);
            let name = fields[1].to_string();
            let util_percent = fields
                .get(2)
                .and_then(|v| parse_optional_num::<f64>(v))
                .filter(|v| v.is_finite())
                .map(|v| v.clamp(0.0, 100.0));
            let mem_used_mib = fields.get(3).and_then(|v| parse_optional_num::<u64>(v));
            let mem_total_mib = fields.get(4).and_then(|v| parse_optional_num::<u64>(v));
            let temp_c = fields.get(5).and_then(|v| parse_optional_num::<u32>(v));
            Some(LocalGpuUsage {
                index,
                name,
                util_percent,
                mem_used_mib,
                mem_total_mib,
                temp_c,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nvidia_smi_csv_two_gpus() {
        let parsed =
            parse_nvidia_smi_csv("NVIDIA A100-SXM4-80GB, 81920\nNVIDIA A100-SXM4-80GB, 81920\n");
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].name, "NVIDIA A100-SXM4-80GB");
        assert_eq!(parsed[0].mem_mib, Some(81920));
    }

    #[test]
    fn nvidia_smi_csv_empty_and_malformed() {
        assert!(parse_nvidia_smi_csv("").is_empty());
        assert!(parse_nvidia_smi_csv("\n  \n").is_empty());
        let odd = parse_nvidia_smi_csv("Tesla T4");
        assert_eq!(odd.len(), 1, "GPU kept even without a memory field");
        assert_eq!(odd[0].name, "Tesla T4");
        assert_eq!(odd[0].mem_mib, None);
    }

    #[test]
    fn nvidia_smi_usage_csv_parses_metrics_and_tolerates_na() {
        let raw = "\
0, NVIDIA A100-SXM4-80GB, 67, 40960, 81920, 58
1, Tesla T4, [N/A], 1024, 16384, [Not Supported]
";
        let parsed = parse_nvidia_smi_usage_csv(raw);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].index, 0);
        assert_eq!(parsed[0].util_percent, Some(67.0));
        assert_eq!(parsed[0].mem_used_mib, Some(40960));
        assert_eq!(parsed[0].mem_total_mib, Some(81920));
        assert_eq!(parsed[0].temp_c, Some(58));
        assert_eq!(parsed[1].index, 1);
        assert_eq!(parsed[1].util_percent, None);
        assert_eq!(parsed[1].temp_c, None);
    }

    #[test]
    fn parses_linux_proc_meminfo_and_loadavg() {
        let meminfo = "MemTotal:       32763528 kB\nMemFree:         123456 kB\nMemAvailable:   16381764 kB\n";
        let (total, avail) = parse_proc_meminfo(meminfo);
        assert_eq!(total, Some(32_763_528 * 1024));
        assert_eq!(avail, Some(16_381_764 * 1024));
        assert_eq!(parse_proc_loadavg("2.45 1.80 1.20 3/842 12345"), Some(2.45));
        assert_eq!(parse_proc_loadavg(""), None);
    }

    #[test]
    fn parses_macos_vm_stat_and_loadavg() {
        let vm = "\
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               1000.
Pages active:                             5000.
Pages inactive:                           2000.
Pages speculative:                         500.
Pages purgeable:                           250.
";
        assert_eq!(parse_macos_vm_stat(vm), Some(3_750 * 16_384));
        assert_eq!(parse_macos_loadavg("{ 1.23 1.45 1.67 }"), Some(1.23));
        assert_eq!(parse_macos_loadavg("invalid"), None);
    }
}
