//! Disk cache for OpenCode's discovered model catalog (`#1383`).
//!
//! Hydrates the snapshot pass immediately after restart or during transient
//! database/probe hiccups so the model picker never flashes empty, while the
//! background full pass still refreshes live state whenever possible.

use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::super::detect::ModelInfo;

const CACHE_VERSION: u32 = 1;
const CACHE_TTL_MS: u64 = 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CachedCatalog {
    pub version: u32,
    pub binary_path: String,
    #[serde(default)]
    pub binary_version: Option<String>,
    pub config_fingerprint: String,
    pub updated_at_ms: u64,
    pub supports_steering: bool,
    pub authenticated: bool,
    pub models: Vec<ModelInfo>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(super) fn cache_path() -> PathBuf {
    crate::store::data_dir()
        .join("cache")
        .join("opencode-catalog.json")
}

fn fingerprint_files(paths: &[PathBuf]) -> String {
    let mut hasher = Sha256::new();
    for path in paths {
        hasher.update(path.to_string_lossy().as_bytes());
        hasher.update([0]);
        match std::fs::read(path) {
            Ok(bytes) => {
                hasher.update([1]);
                hasher.update((bytes.len() as u64).to_le_bytes());
                hasher.update(&bytes);
            }
            Err(_) => {
                hasher.update([0]);
            }
        }
        hasher.update([0xff]);
    }
    format!("{:x}", hasher.finalize())
}

pub(super) fn config_fingerprint() -> String {
    let config_dir = crate::local::opencode::runtime_config_dir();
    let mut paths = vec![
        config_dir.join("opencode.json"),
        config_dir.join("opencode.jsonc"),
        crate::store::data_dir().join("platform-gateway.json"),
        crate::store::data_dir().join("local-models.json"),
    ];
    if let Some(data_dir) = crate::local::opencode::runtime_data_dir() {
        paths.push(data_dir.join("auth.json"));
    }
    fingerprint_files(&paths)
}

pub(super) fn load_at(
    path: &Path,
    binary_path: &Path,
    expected_fingerprint: &str,
    now: u64,
) -> Option<CachedCatalog> {
    let raw = std::fs::read(path).ok()?;
    let entry: CachedCatalog = serde_json::from_slice(&raw).ok()?;
    if entry.version != CACHE_VERSION {
        return None;
    }
    if entry.models.is_empty() {
        return None;
    }
    if entry.binary_path != binary_path.to_string_lossy() {
        return None;
    }
    if entry.config_fingerprint != expected_fingerprint {
        return None;
    }
    if now.saturating_sub(entry.updated_at_ms) > CACHE_TTL_MS {
        return None;
    }
    Some(entry)
}

pub(super) fn save_at(path: &Path, entry: &CachedCatalog) -> std::io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "no parent dir"))?;
    std::fs::create_dir_all(parent)?;
    let tmp = parent.join(format!(
        ".{}.tmp-{}",
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("opencode-catalog.json"),
        uuid::Uuid::new_v4().simple()
    ));
    let bytes = serde_json::to_vec(entry)
        .map_err(|err| std::io::Error::new(std::io::ErrorKind::InvalidData, err))?;
    std::fs::write(&tmp, bytes)?;
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

pub(super) fn load(binary_path: &Path) -> Option<CachedCatalog> {
    load_at(
        &cache_path(),
        binary_path,
        &config_fingerprint(),
        now_ms(),
    )
}

pub(super) fn save(
    binary_path: &Path,
    binary_version: Option<&str>,
    supports_steering: bool,
    authenticated: bool,
    models: &[ModelInfo],
) {
    if models.is_empty() {
        return;
    }
    let entry = CachedCatalog {
        version: CACHE_VERSION,
        binary_path: binary_path.to_string_lossy().into_owned(),
        binary_version: binary_version.map(str::to_string),
        config_fingerprint: config_fingerprint(),
        updated_at_ms: now_ms(),
        supports_steering,
        authenticated,
        models: models.to_vec(),
    };
    let _ = save_at(&cache_path(), &entry);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_entry(binary: &Path, fp: &str, updated_at_ms: u64) -> CachedCatalog {
        CachedCatalog {
            version: CACHE_VERSION,
            binary_path: binary.to_string_lossy().into_owned(),
            binary_version: Some("2.6.6".into()),
            config_fingerprint: fp.into(),
            updated_at_ms,
            supports_steering: true,
            authenticated: true,
            models: vec![ModelInfo::new("openai/gpt-5").with_image_input(Some(true))],
        }
    }

    #[test]
    fn roundtrips_valid_catalog_cache() {
        let dir = crate::local::git::TemporaryDirectory::new("orx-oc-cache-rt").unwrap();
        let path = dir.path().join("cache").join("opencode-catalog.json");
        let bin = Path::new("/usr/local/bin/opencode");
        let entry = sample_entry(bin, "abc123", 10_000);
        save_at(&path, &entry).unwrap();
        let loaded = load_at(&path, bin, "abc123", 10_000 + 5_000).unwrap();
        assert_eq!(loaded, entry);
    }

    #[test]
    fn invalidates_on_fingerprint_or_binary_change() {
        let dir = crate::local::git::TemporaryDirectory::new("orx-oc-cache-fp").unwrap();
        let path = dir.path().join("opencode-catalog.json");
        let bin = Path::new("/usr/local/bin/opencode");
        save_at(&path, &sample_entry(bin, "fp-1", 10_000)).unwrap();
        assert!(load_at(&path, bin, "fp-2", 10_000 + 1).is_none());
        assert!(load_at(&path, Path::new("/opt/opencode"), "fp-1", 10_000 + 1).is_none());
    }

    #[test]
    fn invalidates_after_ttl() {
        let dir = crate::local::git::TemporaryDirectory::new("orx-oc-cache-ttl").unwrap();
        let path = dir.path().join("opencode-catalog.json");
        let bin = Path::new("/usr/local/bin/opencode");
        save_at(&path, &sample_entry(bin, "fp-1", 1_000)).unwrap();
        assert!(load_at(&path, bin, "fp-1", 1_000 + CACHE_TTL_MS + 1).is_none());
        assert!(load_at(&path, bin, "fp-1", 1_000 + CACHE_TTL_MS).is_some());
    }

    #[test]
    fn ignores_corrupt_json_and_wrong_version() {
        let dir = crate::local::git::TemporaryDirectory::new("orx-oc-cache-bad").unwrap();
        let path = dir.path().join("opencode-catalog.json");
        let bin = Path::new("/usr/local/bin/opencode");
        std::fs::write(&path, b"{not json").unwrap();
        assert!(load_at(&path, bin, "fp-1", 1_000).is_none());
        let mut entry = sample_entry(bin, "fp-1", 1_000);
        entry.version = 99;
        save_at(&path, &entry).unwrap();
        assert!(load_at(&path, bin, "fp-1", 1_000).is_none());
    }
}
