//! Shared wire enums and DTOs mirrored to TypeScript via [`crate::ts_codegen`].

use serde::{Deserialize, Serialize};

/// Persisted execution status of a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Starting,
    Running,
    Done,
    Failed,
    Cancelled,
}

/// Display status of a run including transient cancellation state.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunDisplayStatus {
    Starting,
    Running,
    Done,
    Failed,
    Cancelled,
    Cancelling,
}

/// Origin of the active local data directory resolution.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DataDirSource {
    Env,
    Config,
    Default,
}

/// Static GPU descriptor reported by `/api/settings/local`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalGpu {
    pub name: String,
    pub mem_mib: Option<u64>,
}

/// Static local host hardware reported by `/api/settings/local`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMachine {
    pub hostname: String,
    pub os: String,
    pub arch: String,
    pub chip: Option<String>,
    pub cpu_count: usize,
    pub mem_bytes: Option<u64>,
    pub gpus: Vec<LocalGpu>,
}

/// Live GPU utilization reported by `/api/settings/local/usage`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalGpuUsage {
    pub index: u32,
    pub name: String,
    pub util_percent: Option<f64>,
    pub mem_used_mib: Option<u64>,
    pub mem_total_mib: Option<u64>,
    pub temp_c: Option<u32>,
}

/// Live local host utilization reported by `/api/settings/local/usage`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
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
