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
