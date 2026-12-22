//! Single source of truth for MobileSci's machine-local OS namespace.
//!
//! These identifiers isolate MobileSci from upstream OpenResearch when both
//! apps are installed or running on the same machine (config/data/cache dirs,
//! desktop loopback port, instance guards, updater/backend locks, remote-host
//! runtime sockets, native-store symlink lock, and SSH sharing files).
//!
//! Deliberately *not* placed here:
//! - Hosted/CLI `orx up` default port `4791` (expected by executor containers
//!   and `scripts/start-mobilesci.mjs`).
//! - External `openresearch.sh` cloud compute backend identifiers.

/// Directory slug used under XDG config/data/cache roots.
pub const DIR_SLUG: &str = "mobilesci";

/// Independent terminal CLI command name linked by `install-cli`.
/// Keeps `Contents/MacOS/orx` as an internal agent alias without colliding
/// with OpenResearch's `~/.local/bin/orx`.
pub const CLI_BIN_NAME: &str = "msci";

/// Primary MobileSci data-dir environment variable (takes precedence over
/// process-only `ORX_DATA_DIR` compatibility fallback).
pub const DATA_DIR_ENV: &str = "MOBILESCI_DATA_DIR";

/// Primary MobileSci cache-dir environment variable (takes precedence over
/// process-only `ORX_CACHE_DIR` compatibility fallback).
pub const CACHE_DIR_ENV: &str = "MOBILESCI_CACHE_DIR";

/// Primary MobileSci config-dir environment variable (overrides `XDG_CONFIG_HOME/mobilesci`).
pub const CONFIG_DIR_ENV: &str = "MOBILESCI_CONFIG_DIR";

/// Default loopback port for the desktop GUI app.
/// Distinct from CLI/hosted `orx up` (`4791`) and upstream OpenResearch (`4792`).
#[cfg(desktop_app)]
pub const DESKTOP_APP_PORT: u16 = 4793;

/// Linux single-instance lock/socket base name.
#[cfg(all(desktop_app, target_os = "linux"))]
pub const LINUX_INSTANCE_NAME: &str = "mobilesci-app";

/// Windows single-instance mutex name.
#[cfg(all(desktop_app, windows))]
pub const WINDOWS_INSTANCE_MUTEX: &str = r"Local\MobileSciApp";

/// Windows focus-event name paired with [`WINDOWS_INSTANCE_MUTEX`].
#[cfg(all(desktop_app, windows))]
pub const WINDOWS_FOCUS_EVENT: &str = r"Local\MobileSciAppFocus";

/// Lock file placed beside the installed binary/bundle to coordinate updates.
pub const BACKEND_LOCK_FILE: &str = ".mobilesci-backend.lock";

/// Lock file guarding managed symlink reconciliation in native agent stores.
pub const NATIVE_LINKS_LOCK_FILE: &str = ".mobilesci-native-links.lock";

/// Prefix for per-uid runtime directories under `/tmp` used by `remote-host`.
#[cfg(unix)]
pub const REMOTE_RUNTIME_DIR_PREFIX: &str = "mobilesci-";

/// Prefix for shared `remote-host` lock/descriptor files beside the data dir.
pub const REMOTE_LOCK_PREFIX: &str = ".mobilesci-remote-";

/// Lock file serializing edits to `~/.ssh/config`.
#[cfg(unix)]
pub const SSH_CONFIG_LOCK_FILE: &str = ".mobilesci-ssh-config.lock";

/// Managed SSH config fragment filename inside `~/.ssh/`.
#[cfg(unix)]
pub const SSH_MANAGED_CONFIG_FILE: &str = "mobilesci_config";

/// Managed SSH `Match ... exec` helper script filename inside `~/.ssh/`.
#[cfg(unix)]
pub const SSH_MANAGED_MATCH_FILE: &str = "mobilesci_match";

/// Managed SSH connections registry filename inside `~/.ssh/`.
#[cfg(unix)]
pub const SSH_CONNECTIONS_REGISTRY_FILE: &str = "mobilesci_connections.json";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_namespace_is_decoupled_from_openresearch() {
        assert_eq!(DIR_SLUG, "mobilesci");
        assert_eq!(CLI_BIN_NAME, "msci");
        assert!(DATA_DIR_ENV.starts_with("MOBILESCI_"));
        assert!(CACHE_DIR_ENV.starts_with("MOBILESCI_"));
        assert!(CONFIG_DIR_ENV.starts_with("MOBILESCI_"));
        for name in [
            BACKEND_LOCK_FILE,
            NATIVE_LINKS_LOCK_FILE,
            REMOTE_LOCK_PREFIX,
        ] {
            let lower = name.to_ascii_lowercase();
            assert!(
                !lower.contains("openresearch"),
                "leaked openresearch in {name}"
            );
            assert!(!lower.contains(".orx-"), "leaked .orx- in {name}");
        }
        #[cfg(unix)]
        for name in [
            REMOTE_RUNTIME_DIR_PREFIX,
            SSH_CONFIG_LOCK_FILE,
            SSH_MANAGED_CONFIG_FILE,
            SSH_MANAGED_MATCH_FILE,
            SSH_CONNECTIONS_REGISTRY_FILE,
        ] {
            let lower = name.to_ascii_lowercase();
            assert!(
                !lower.contains("openresearch"),
                "leaked openresearch in {name}"
            );
            assert!(!lower.contains(".orx-"), "leaked .orx- in {name}");
        }
        #[cfg(desktop_app)]
        {
            assert_ne!(DESKTOP_APP_PORT, 4791);
            assert_ne!(DESKTOP_APP_PORT, 4792);
        }
    }
}
