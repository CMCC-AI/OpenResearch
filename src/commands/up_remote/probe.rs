use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;

use super::RemoteInstallPathsInfo;
use crate::commands::remote_host::{
    ControlResponse, HostDescriptor, HOST_MARKER, HOST_NOT_RESPONDING,
};
use crate::error::{anyhow, Result};
use crate::jobs::ssh::{HostKeyPolicy, SshTarget};

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RemoteOrx {
    pub path: String,
    pub version: String,
}

pub(super) const REMOTE_PATH_MARKER: &str = "ORX_REMOTE_PATH=";
pub(super) const REMOTE_VERSION_MARKER: &str = "ORX_REMOTE_VERSION=";
pub(super) const REMOTE_REJECTED_MARKER: &str = "ORX_REMOTE_REJECTED=";
pub(super) const REMOTE_REJECTED_OWNER_MARKER: &str = "ORX_REMOTE_REJECTED_OWNER=";
pub(super) const REMOTE_REJECTED_WRITABLE_MARKER: &str = "ORX_REMOTE_REJECTED_WRITABLE=";
pub(super) const REMOTE_INSTALL_PATH_MARKER: &str = "ORX_REMOTE_INSTALL_PATH=";
pub(super) const REMOTE_DATABASE_PATH_MARKER: &str = "ORX_REMOTE_DATABASE_PATH=";
pub(super) const REMOTE_CACHE_PATH_MARKER: &str = "ORX_REMOTE_CACHE_PATH=";
pub(super) const REMOTE_SETTINGS_PATH_MARKER: &str = "ORX_REMOTE_SETTINGS_PATH=";
pub(super) const REMOTE_USER_MARKER: &str = "ORX_REMOTE_USER=";

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RemoteInstallPaths {
    pub user: String,
    pub binary: String,
    pub database: String,
    pub cache: String,
    pub(super) settings: String,
}

impl RemoteInstallPaths {
    pub(crate) fn with_requested(
        mut self,
        binary: String,
        database: String,
        cache: String,
    ) -> Self {
        self.binary = binary;
        self.database = database;
        self.cache = cache;
        self
    }
}

pub(super) fn install_paths_for_request(
    mut current: RemoteInstallPaths,
    requested: RemoteInstallPathsInfo,
    update_binary: Option<String>,
) -> RemoteInstallPaths {
    if let Some(binary) = update_binary {
        current.binary = binary;
        current
    } else {
        current.with_requested(requested.binary, requested.database, requested.cache)
    }
}

pub(super) fn parse_remote_orx(output: &str) -> Option<RemoteOrx> {
    let path = output
        .lines()
        .find_map(|line| line.strip_prefix(REMOTE_PATH_MARKER))?
        .to_string();
    if !path.starts_with('/') {
        return None;
    }
    let version = output
        .lines()
        .find_map(|line| line.strip_prefix(REMOTE_VERSION_MARKER))?;
    let version = version.strip_prefix("orx ").unwrap_or(version).to_string();
    (!version.is_empty()).then_some(RemoteOrx { path, version })
}

/// What the remote trust probe found at one candidate path.
pub(super) enum RemoteOrxProbe {
    /// Nothing executable there, or the candidate vanished mid-check.
    Missing,
    /// A binary that passed the ownership and permission checks.
    Trusted(RemoteOrx),
    /// A binary that exists but may not be executed; the reason it was refused.
    Rejected(RemoteOrxRejection),
}

/// A remote `orx` candidate the probe refused to run, with the remote-reported
/// reasons so the diagnostic can name the offending paths.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct RemoteOrxRejection {
    pub(super) path: String,
    /// Not owned by the remote user or root.
    pub(super) not_owned: bool,
    /// Group- or world-writable paths (the binary and/or its directory).
    pub(super) writable: Vec<String>,
}

impl RemoteOrxRejection {
    /// The `chmod` that clears every writable entry, when the rejection is one
    /// chmod can address. Ownership problems still need a manual repair.
    pub(super) fn repair_command(&self) -> Option<String> {
        (!self.writable.is_empty()).then(|| {
            format!(
                "chmod go-w {}",
                self.writable
                    .iter()
                    .map(|path| crate::jobs::ssh::sh_quote(path))
                    .collect::<Vec<_>>()
                    .join(" ")
            )
        })
    }
}

/// The rejection packaged as an error so the repair command travels with the
/// diagnostic to the session state that reports it.
#[derive(Debug)]
pub(super) struct RemoteOrxRejected {
    host: String,
    rejection: RemoteOrxRejection,
}

impl std::fmt::Display for RemoteOrxRejected {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&remote_orx_rejection_message(&self.host, &self.rejection))
    }
}

impl std::error::Error for RemoteOrxRejected {}

pub(super) fn repair_command_for(error: &crate::error::Error) -> Option<String> {
    error
        .downcast_ref::<RemoteOrxRejected>()
        .and_then(|rejected| rejected.rejection.repair_command())
}

pub(super) fn parse_remote_orx_rejection(output: &str) -> Option<RemoteOrxRejection> {
    let path = marker_value(output, REMOTE_REJECTED_MARKER)?;
    // Multiple path records mean a newline split the path; no fragment is safe to repair.
    let repairable = output
        .lines()
        .filter(|line| line.starts_with(REMOTE_REJECTED_MARKER))
        .count()
        == 1;
    // The probe's `find "$p" "$(dirname "$p")" -prune` can only report the
    // binary or its directory; any other writable marker is an injected line
    // and must not become a chmod target in the repair command.
    let parent = path
        .rsplit_once('/')
        .map(|(dir, _)| if dir.is_empty() { "/" } else { dir });
    Some(RemoteOrxRejection {
        writable: output
            .lines()
            .filter_map(|line| line.strip_prefix(REMOTE_REJECTED_WRITABLE_MARKER))
            .map(str::to_string)
            .filter(|entry| repairable && (entry == &path || Some(entry.as_str()) == parent))
            .collect(),
        path,
        not_owned: output
            .lines()
            .any(|line| line.starts_with(REMOTE_REJECTED_OWNER_MARKER)),
    })
}

/// Explain a refused `orx` candidate: what is wrong, how to inspect it, and
/// that fixing ownership or permissions is an explicit manual step — a shared
/// install directory is never modified automatically.
pub(super) fn remote_orx_rejection_error(
    host: &str,
    rejection: &RemoteOrxRejection,
) -> crate::error::Error {
    crate::error::Error::new(RemoteOrxRejected {
        host: host.to_string(),
        rejection: rejection.clone(),
    })
}

pub(super) fn remote_orx_rejection_message(host: &str, rejection: &RemoteOrxRejection) -> String {
    let mut problems = Vec::new();
    if rejection.not_owned {
        problems.push(format!(
            "{} is owned by neither the remote user nor root",
            rejection.path
        ));
    }
    problems.extend(
        rejection
            .writable
            .iter()
            .map(|entry| format!("{entry} is group- or world-writable")),
    );
    let problems = if problems.is_empty() {
        format!("{} failed the executable trust checks", rejection.path)
    } else {
        problems.join("; ")
    };
    let inspect = std::iter::once(&rejection.path)
        .chain(
            rejection
                .writable
                .iter()
                .filter(|entry| *entry != &rejection.path),
        )
        .map(|path| crate::jobs::ssh::sh_quote(path))
        .collect::<Vec<_>>()
        .join(" ");
    format!(
        "An `orx` binary exists on '{host}' at {path}, but MobileSci will not run it: {problems}. \
         Inspect it over SSH with `ls -ld {inspect}` and repair the permissions or ownership yourself \
         (for example `chmod go-w` on writable paths); MobileSci does not modify an intentionally shared directory.",
        path = rejection.path,
    )
}

pub(super) fn marker_value(output: &str, marker: &str) -> Option<String> {
    output
        .lines()
        .find_map(|line| line.strip_prefix(marker))
        .filter(|path| path.starts_with('/'))
        .map(str::to_string)
}

pub(super) fn marker_text(output: &str, marker: &str) -> Option<String> {
    output
        .lines()
        .find_map(|line| line.strip_prefix(marker))
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

pub(super) fn parse_remote_install_paths(output: &str) -> Option<RemoteInstallPaths> {
    Some(RemoteInstallPaths {
        user: marker_text(output, REMOTE_USER_MARKER)?,
        binary: marker_value(output, REMOTE_INSTALL_PATH_MARKER)?,
        database: marker_value(output, REMOTE_DATABASE_PATH_MARKER)?,
        cache: marker_value(output, REMOTE_CACHE_PATH_MARKER)?,
        settings: marker_value(output, REMOTE_SETTINGS_PATH_MARKER)?,
    })
}

pub(super) fn is_posix_absolute(path: &str) -> bool {
    path.starts_with('/') && !path.split('/').any(|part| part == "..")
}

pub(super) fn posix_join(dir: &str, file: &str) -> String {
    format!("{}/{}", dir.trim_end_matches('/'), file)
}

pub(super) fn posix_path_parent(path: &str) -> Option<String> {
    if !is_posix_absolute(path) || path == "/" {
        return None;
    }
    path.rsplit_once('/')
        .map(|(parent, _)| posix_parent(parent))
}

/// The parent directory of a path on the *remote* machine, checked as a string: the remote
/// is POSIX, and Windows `Path` rules would reject it or rejoin it with backslashes.
pub(super) fn storage_root(path: &str, filename: &str, label: &str) -> Result<String> {
    // Only `..` is refused; an interior `.` (which a probe can report) was always allowed.
    if !is_posix_absolute(path) {
        return Err(anyhow!("{label} must be an absolute path without . or .."));
    }
    let (parent, last) = path
        .rsplit_once('/')
        .expect("a leading slash guarantees one");
    if last != filename {
        return Err(anyhow!("{label} must end in /{filename}"));
    }
    Ok(posix_parent(parent))
}

/// An empty remainder from `rsplit_once` is the root itself.
pub(super) fn posix_parent(parent: &str) -> String {
    if parent.is_empty() {
        "/".to_string()
    } else {
        parent.to_string()
    }
}

pub(super) fn validated_roots(paths: &RemoteInstallPaths) -> Result<(String, String, String)> {
    let bin = storage_root(&paths.binary, "orx", "MobileSci binary")?;
    let (cargo, last) = bin
        .rsplit_once('/')
        .ok_or_else(|| anyhow!("MobileSci binary has no install directory"))?;
    if last != "bin" {
        return Err(anyhow!("MobileSci binary must end in /bin/orx"));
    }
    let cargo = posix_parent(cargo);
    let data = storage_root(&paths.database, "orx.db", "Database")?;
    let cache = storage_root(&paths.cache, "repos", "Repository storage path")?;
    Ok((cargo, data, cache))
}

pub(super) async fn read_remote_settings(
    target: &SshTarget,
    host: &str,
    path: &str,
) -> Result<serde_json::Value> {
    let quoted = crate::jobs::ssh::sh_quote(path);
    let command = remote_orx_cmd(&format!(
        "if [ -f {quoted} ]; then cat {quoted}; else printf '{{}}'; fi"
    ));
    let raw = crate::jobs::ssh::ssh_run(target, &command, None)
        .await
        .map_err(|error| anyhow!("Could not read MobileSci settings on '{host}': {error}"))?;
    let settings: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|error| anyhow!("MobileSci settings on '{host}' are invalid: {error}"))?;
    if !settings.is_object() {
        return Err(anyhow!("MobileSci settings on '{host}' are invalid."));
    }
    Ok(settings)
}

pub(super) async fn write_remote_json(
    target: &SshTarget,
    host: &str,
    path: &str,
    value: &serde_json::Value,
) -> Result<()> {
    let body = format!("{}\n", serde_json::to_string_pretty(value)?);
    let quoted_path = crate::jobs::ssh::sh_quote(path);
    let parent = posix_path_parent(path)
        .ok_or_else(|| anyhow!("Remote settings path has no parent directory"))?;
    let parent = crate::jobs::ssh::sh_quote(&parent);
    let command = remote_orx_cmd(&format!(
        "mkdir -p {parent} && umask 077 && tmp={quoted_path}.tmp.$$ && \
         trap 'rm -f \"$tmp\"' EXIT && cat > \"$tmp\" && chmod 600 \"$tmp\" && \
         mv \"$tmp\" {quoted_path} && trap - EXIT"
    ));
    crate::jobs::ssh::ssh_run(target, &command, Some(&body))
        .await
        .map_err(|error| anyhow!("Could not save MobileSci settings on '{host}': {error}"))?;
    Ok(())
}

pub(crate) async fn save_remote_install_paths(
    target: &SshTarget,
    host: &str,
    paths: &RemoteInstallPaths,
) -> Result<()> {
    let (_, data, cache) = validated_roots(paths)?;
    let mut settings = read_remote_settings(target, host, &paths.settings).await?;
    let object = settings
        .as_object_mut()
        .ok_or_else(|| anyhow!("MobileSci settings on '{host}' are invalid."))?;
    object.insert("orxBinaryPath".into(), paths.binary.clone().into());
    object.insert("dataDir".into(), data.clone().into());
    object.insert("cacheDir".into(), cache.clone().into());
    write_remote_json(target, host, &paths.settings, &settings).await
}

pub(crate) async fn remote_install_paths(
    target: &SshTarget,
    host: &str,
) -> Result<RemoteInstallPaths> {
    let slug = crate::product::DIR_SLUG;
    let probe = remote_login_orx_cmd(&format!(
        "abs_path() {{ case \"$1\" in /*) printf '%s' \"$1\" ;; *) printf '%s/%s' \"$HOME\" \"$1\" ;; esac; }}; \
         cargo_root=${{CARGO_HOME:-$HOME/.cargo}}; \
         data_root=${{MOBILESCI_DATA_DIR:-${{ORX_DATA_DIR:-${{XDG_DATA_HOME:-$HOME/.local/share}}/{slug}}}}}; \
         cache_root=${{MOBILESCI_CACHE_DIR:-${{ORX_CACHE_DIR:-$HOME/.cache/{slug}}}}}; \
         settings_dir=${{MOBILESCI_CONFIG_DIR:-${{XDG_CONFIG_HOME:-$HOME/.config}}/{slug}}}; \
         printf '{}%s\n{}%s/bin/orx\n{}%s/orx.db\n{}%s/repos\n{}%s/settings.json\n' \
         \"$(id -un)\" \"$(abs_path \"$cargo_root\")\" \"$(abs_path \"$data_root\")\" \
         \"$(abs_path \"$cache_root\")\" \"$(abs_path \"$settings_dir\")\"",
        REMOTE_USER_MARKER,
        REMOTE_INSTALL_PATH_MARKER,
        REMOTE_DATABASE_PATH_MARKER,
        REMOTE_CACHE_PATH_MARKER,
        REMOTE_SETTINGS_PATH_MARKER,
    ));
    let output = crate::jobs::ssh::ssh_run(target, &probe, None)
        .await
        .map_err(|error| anyhow!("Can't resolve MobileSci paths on '{host}': {error}"))?;
    let paths = parse_remote_install_paths(&output)
        .ok_or_else(|| anyhow!("Could not resolve MobileSci paths on '{host}'."))?;
    let settings = read_remote_settings(target, host, &paths.settings).await?;
    Ok(apply_remote_settings(paths, &settings))
}

pub(super) fn apply_remote_settings(
    mut paths: RemoteInstallPaths,
    settings: &serde_json::Value,
) -> RemoteInstallPaths {
    if let Some(binary) = settings
        .get("orxBinaryPath")
        .and_then(|value| value.as_str())
    {
        if is_posix_absolute(binary) {
            paths.binary = binary.to_string();
        }
    }
    if let Some(data) = settings.get("dataDir").and_then(|value| value.as_str()) {
        if is_posix_absolute(data) {
            paths.database = posix_join(data, "orx.db");
        }
    }
    if let Some(cache) = settings.get("cacheDir").and_then(|value| value.as_str()) {
        if is_posix_absolute(cache) {
            paths.cache = posix_join(cache, "repos");
        }
    }
    paths
}

/// Resolve the authenticated remote user's existing binary once, then launch
/// that exact path so a different non-interactive PATH cannot select another.
pub(crate) async fn find_remote_orx(target: &SshTarget, host: &str) -> Result<Option<RemoteOrx>> {
    let probe = remote_login_orx_cmd(&remote_orx_probe(
        "p=$(command -v orx 2>/dev/null || true); \
         p=$(readlink -f \"$p\" 2>/dev/null || realpath \"$p\" 2>/dev/null || true);",
    ));
    let output = crate::jobs::ssh::ssh_run(target, &probe, None)
        .await
        .map_err(|e| anyhow!("Can't reach '{host}' over SSH: {e}"))?;
    let discovery_rejection = match classify_probe_output(&output) {
        RemoteOrxProbe::Trusted(orx) => return Ok(Some(orx)),
        RemoteOrxProbe::Rejected(rejection) => Some(rejection),
        RemoteOrxProbe::Missing => None,
    };
    let paths = remote_install_paths(target, host).await?;
    match probe_remote_orx_path(target, host, &paths.binary).await? {
        RemoteOrxProbe::Trusted(orx) => Ok(Some(orx)),
        RemoteOrxProbe::Rejected(rejection) => Err(remote_orx_rejection_error(host, &rejection)),
        RemoteOrxProbe::Missing => match discovery_rejection {
            Some(rejection) => Err(remote_orx_rejection_error(host, &rejection)),
            None => Ok(None),
        },
    }
}

/// The remote trust probe shared by discovery and explicit-path checks.
/// `resolve_candidate` assigns the candidate path to `p`. For a candidate that
/// may be executed it prints the PATH/VERSION markers; for one that exists but
/// fails the ownership/permission checks it prints REJECTED markers instead —
/// the binary is never run, but the rejection reaches the user instead of
/// looking like "no binary installed".
///
/// Every value is emitted line-by-line through `orx_probe_emit`, which puts the
/// marker in front of *each* output line. A candidate path containing a newline
/// (a file an attacker could plant in a shared directory) therefore produces
/// extra marker-prefixed lines rather than raw lines that could forge a
/// trusted PATH/VERSION result.
pub(super) fn remote_orx_probe(resolve_candidate: &str) -> String {
    format!(
        "orx_probe_emit() {{ while IFS= read -r orx_line; do printf '%s%s\\n' \"$1\" \"$orx_line\"; done; }}; \
         {resolve_candidate} \
         if [ -n \"$p\" ] && [ -x \"$p\" ]; then \
         owner=$(find \"$p\" -prune \\( -user \"$(id -u)\" -o -user 0 \\) -print 2>/dev/null); \
         unsafe=$(find \"$p\" \"$(dirname \"$p\")\" -prune \\( -perm -020 -o -perm -002 \\) -print 2>/dev/null); \
         if [ -n \"$owner\" ] && [ -z \"$unsafe\" ]; then \
         v=$(\"$p\" --version 2>/dev/null || true); \
         printf '%s\\n' \"$p\" | orx_probe_emit '{}'; \
         printf '%s\\n' \"$v\" | orx_probe_emit '{}'; \
         else \
         printf '%s\\n' \"$p\" | orx_probe_emit '{}'; \
         if [ -z \"$owner\" ]; then printf '%s\\n' \"$p\" | orx_probe_emit '{}'; fi; \
         if [ -n \"$unsafe\" ]; then \
         printf '%s\\n' \"$unsafe\" | orx_probe_emit '{}'; \
         fi; fi; fi",
        REMOTE_PATH_MARKER,
        REMOTE_VERSION_MARKER,
        REMOTE_REJECTED_MARKER,
        REMOTE_REJECTED_OWNER_MARKER,
        REMOTE_REJECTED_WRITABLE_MARKER,
    )
}

/// Classify one probe result. Rejection markers take precedence over
/// PATH/VERSION markers: the probe never prints both for one candidate, so a
/// trusted-looking line next to a REJECTED marker was smuggled inside a value
/// the probe echoed back, not emitted by the checks.
pub(super) fn classify_probe_output(output: &str) -> RemoteOrxProbe {
    if let Some(rejection) = parse_remote_orx_rejection(output) {
        RemoteOrxProbe::Rejected(rejection)
    } else if let Some(orx) = parse_remote_orx(output) {
        RemoteOrxProbe::Trusted(orx)
    } else {
        RemoteOrxProbe::Missing
    }
}

pub(super) async fn probe_remote_orx_path(
    target: &SshTarget,
    host: &str,
    path: &str,
) -> Result<RemoteOrxProbe> {
    let path = crate::jobs::ssh::sh_quote(path);
    let probe = remote_login_orx_cmd(&remote_orx_probe(&format!(
        "p={path}; p=$(readlink -f \"$p\" 2>/dev/null || realpath \"$p\" 2>/dev/null || true);"
    )));
    let output = crate::jobs::ssh::ssh_run(target, &probe, None)
        .await
        .map_err(|error| anyhow!("Can't check MobileSci on '{host}': {error}"))?;
    Ok(classify_probe_output(&output))
}

pub(crate) async fn install_remote_orx(
    target: &SshTarget,
    host: &str,
    paths: &RemoteInstallPaths,
) -> Result<RemoteOrx> {
    let (cargo, _, _) = validated_roots(paths)?;
    let cargo = crate::jobs::ssh::sh_quote(&cargo);
    let version = env!("CARGO_PKG_VERSION");
    let installer = remote_installer(version);
    let command = remote_login_orx_cmd(&format!("export CARGO_HOME={cargo}; {installer}"));
    crate::jobs::ssh::ssh_run(target, &command, None)
        .await
        .map_err(|error| anyhow!("Could not install MobileSci on '{host}': {error}"))?;
    match probe_remote_orx_path(target, host, &paths.binary).await? {
        RemoteOrxProbe::Trusted(orx) => Ok(orx),
        RemoteOrxProbe::Rejected(rejection) => Err(remote_orx_rejection_error(host, &rejection)),
        RemoteOrxProbe::Missing => Err(anyhow!(
            "The installer finished, but no working `orx` binary was found on '{host}'."
        )),
    }
}

pub(super) fn remote_installer(version: &str) -> String {
    format!(
        "curl --proto '=https' --tlsv1.2 -LsSf {}/releases/download/v{version}/openresearch-cli-installer.sh | sh",
        crate::updates::REPO_URL
    )
}

/// Turn the `--remote` value into an [`SshTarget`], supporting a trailing
/// `:PORT` so boxes on a non-standard SSH port (RunPod / openresearch dev nodes,
/// reached as `root@1.2.3.4:38455`) work with no `~/.ssh/config` entry.
///
/// - `alias` / `user@host` (no port) → a bare alias: `~/.ssh/config` alone
///   decides everything, exactly as before.
/// - `user@<hostname>:PORT` → `-p PORT` only; the user's own config/known_hosts
///   still govern host-key checking, since a name they typed may be one they've
///   pinned. We must not silently weaken verification for it.
/// - `user@<ip>:PORT` → `-p PORT` plus `StrictHostKeyChecking=accept-new`
///   (trust-on-first-use against the real `known_hosts`). A raw IP is the
///   freshly-provisioned-box case (RunPod/openresearch): nothing is pinned yet,
///   so first-use auto-accept lets `orx up --remote` connect without a prompt,
///   while a later key change is still caught. Caveat: if a provider recycles
///   that IP:port onto a *different* box, the pin now mismatches and ssh refuses
///   until the user runs `ssh-keygen -R`; that loud failure is the safe choice
///   over silently trusting whatever answers.
///
/// A trailing `:PORT` is only recognized when it's `1..=65535` and the address
/// isn't a raw (unbracketed) IPv6 literal — so IPv6 hosts and aliases containing
/// colons are left untouched rather than mis-split into host + bogus port.
pub(super) fn parse_remote_target(host: &str) -> SshTarget {
    match split_host_port(host) {
        Some((dest, port)) => {
            let policy = if host_is_ip_literal(&dest) {
                HostKeyPolicy::AcceptNew
            } else {
                HostKeyPolicy::UserConfig
            };
            SshTarget::host_port(dest, port, policy)
        }
        None => SshTarget::alias(host),
    }
}

/// `(host, PORT)` when `host` ends in `:<port>` with `port` in `1..=65535` and
/// `host` is not a raw (unbracketed) IPv6 literal. Returns `None` for aliases,
/// bare `user@host`, `host:0`, out-of-range ports, and `2001:db8::1`-style
/// addresses, so those keep their exact prior behavior instead of being
/// mis-parsed into a host + spurious port.
pub(super) fn split_host_port(host: &str) -> Option<(String, u16)> {
    let (head, tail) = host.rsplit_once(':')?;
    // Reject if the port isn't purely numeric and in range (0 and >65535 are
    // not usable ports, so treat them as "no port here", not a silent -p 0).
    if tail.is_empty() || !tail.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let port = tail.parse::<u16>().ok().filter(|&p| p != 0)?;
    // Disambiguate IPv6: a `:` remaining in the host means the split colon was
    // *inside* an address (raw `2001:db8::1`, or an unclosed `[…`), not a port
    // separator. Only a bracketed literal (`[2001:db8::1]`) is a valid host half
    // here — mirroring how ssh requires brackets for an IPv6 host with a port.
    // Check the part *after* any `user@`, so `user@[::1]:2222` isn't mistaken for
    // an unbracketed literal (its `head` starts with `user@`, not `[`).
    let host_only = strip_user(head);
    let bracketed_v6 = host_only.starts_with('[') && host_only.ends_with(']');
    if host_only.contains(':') && !bracketed_v6 {
        return None;
    }
    Some((head.to_string(), port))
}

/// The host portion of a destination, dropping an optional leading `user@`.
pub(super) fn strip_user(dest: &str) -> &str {
    dest.rsplit_once('@').map_or(dest, |(_, h)| h)
}

/// Whether `dest` (an alias or `user@host`) resolves to a bare IP literal — the
/// signal that this is a freshly-provisioned box (nothing pinned) rather than a
/// hostname the user may already trust. Strips an optional `user@` and matched
/// IPv6 brackets before parsing.
pub(super) fn host_is_ip_literal(dest: &str) -> bool {
    use std::net::IpAddr;
    let host = strip_user(dest);
    // Strip brackets only as a matched pair, so a malformed one-sided `[…`
    // doesn't parse as an IP.
    let host = match (host.strip_prefix('['), host.strip_suffix(']')) {
        (Some(_), Some(_)) => &host[1..host.len() - 1],
        _ => host,
    };
    host.parse::<IpAddr>().is_ok()
}

/// Dirs prepended to the remote `PATH` so `orx` is found on a non-interactive
/// shell. These are *POSIX shell words* expanded on the remote (`$CARGO_HOME`,
/// `$HOME`), not locally — so they adapt to the remote user and a relocated
/// `CARGO_HOME`, whether that's `root` or `runpod`.
///
/// `${CARGO_HOME:-$HOME/.cargo}/bin` is where our installer lands `orx`
/// (dist-workspace.toml sets `install-path = "CARGO_HOME"`, i.e. `~/.cargo/bin`
/// unless the box overrides `$CARGO_HOME`); `$HOME/.local/bin` covers pip/uv-style
/// drops. The "not installed" error above names these as `~/.cargo/bin` and
/// `~/.local/bin` — keep the two in step.
pub(super) const REMOTE_ORX_PATH: &str = "${CARGO_HOME:-$HOME/.cargo}/bin:$HOME/.local/bin";

pub(super) fn remote_host_cmd(
    path: &str,
    paths: &RemoteInstallPaths,
    operation: &str,
) -> Result<String> {
    let (_, data, cache) = validated_roots(paths)?;
    Ok(remote_orx_cmd(&format!(
        "export ORX_DATA_DIR={} ORX_CACHE_DIR={}; exec {} remote-host {operation}",
        crate::jobs::ssh::sh_quote(&data),
        crate::jobs::ssh::sh_quote(&cache),
        crate::jobs::ssh::sh_quote(path),
    )))
}

pub(super) fn remote_attach_cmd(
    path: &str,
    instance_id: &str,
    paths: &RemoteInstallPaths,
) -> Result<String> {
    remote_host_cmd(
        path,
        paths,
        &format!(
            "attach --expected-instance {}",
            crate::jobs::ssh::sh_quote(instance_id)
        ),
    )
}

pub(super) async fn remote_host_status(
    target: &SshTarget,
    path: &str,
    paths: &RemoteInstallPaths,
) -> Result<Option<HostDescriptor>> {
    Ok(remote_host_control_status(target, path, paths)
        .await?
        .map(|(descriptor, _)| descriptor))
}

pub(super) async fn remote_host_control_status(
    target: &SshTarget,
    path: &str,
    paths: &RemoteInstallPaths,
) -> Result<Option<(HostDescriptor, crate::commands::remote_host::StopPreview)>> {
    let command = format!(
        "{} 2>/dev/null || true",
        remote_host_cmd(path, paths, "status")?
    );
    let output = crate::jobs::ssh::ssh_run(target, &command, None).await?;
    Ok(
        parse_control_response(&output).and_then(|response| match response {
            ControlResponse::Status {
                descriptor,
                preview,
            } => Some((descriptor, preview)),
            _ => None,
        }),
    )
}

pub(super) async fn ensure_remote_host(
    target: &SshTarget,
    path: &str,
    paths: &RemoteInstallPaths,
    expected_instance: Option<&str>,
) -> Result<HostDescriptor> {
    let operation = expected_instance.map_or_else(
        || "ensure".to_string(),
        |instance| {
            format!(
                "ensure --expected-instance {}",
                crate::jobs::ssh::sh_quote(instance)
            )
        },
    );
    let command = remote_host_cmd(path, paths, &operation)?;
    let output = retry_busy_host(|| crate::jobs::ssh::ssh_run(target, &command, None)).await?;
    output
        .lines()
        .find_map(|line| line.strip_prefix(HOST_MARKER))
        .and_then(|json| serde_json::from_str(json).ok())
        .ok_or_else(|| anyhow!("The remote MobileSci host returned an invalid descriptor."))
}

/// A host that misses one control timeout is busy, not gone: ask again before reporting it.
pub(super) async fn retry_busy_host<T, F, Fut>(run: F) -> Result<T>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    retry_busy_host_with_delay(Duration::from_secs(2), run).await
}

pub(super) async fn retry_busy_host_with_delay<T, F, Fut>(delay: Duration, mut run: F) -> Result<T>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    let mut retries = 2;
    loop {
        match run().await {
            Err(error) if retries > 0 && error.to_string().contains(HOST_NOT_RESPONDING) => {
                retries -= 1;
                if !delay.is_zero() {
                    tokio::time::sleep(delay).await;
                }
            }
            result => return result,
        }
    }
}

pub(super) fn parse_control_response(output: &str) -> Option<ControlResponse> {
    output
        .lines()
        .find_map(|line| line.strip_prefix(HOST_MARKER))
        .and_then(|json| serde_json::from_str(json).ok())
}

pub(super) async fn remote_dashboard_protocol(
    target: &SshTarget,
    host: &str,
    path: &str,
) -> Result<Option<u32>> {
    let path = crate::jobs::ssh::sh_quote(path);
    let command = remote_orx_cmd(&format!(
        "{path} version --dashboard-protocol 2>/dev/null || true"
    ));
    let output = crate::jobs::ssh::ssh_run(target, &command, None)
        .await
        .map_err(|error| anyhow!("Could not check MobileSci compatibility on '{host}': {error}"))?;
    Ok(output.lines().find_map(|line| {
        line.strip_prefix("ORX_DASHBOARD_PROTOCOL=")
            .and_then(|value| value.parse().ok())
    }))
}

/// Wrap a remote command so `orx` is found even though ssh runs it in a shell
/// that skips the box's `~/.bashrc`/`~/.profile`, and so it runs under POSIX
/// `sh` regardless of the remote user's login shell.
///
/// Two problems this solves, both hit on real boxes:
/// 1. **PATH.** ssh runs the command non-interactively, so `~/.bashrc`/`~/.profile`
///    aren't sourced; on a minimal image (RunPod's Ubuntu, etc.) `orx`'s install
///    dir isn't on the default `PATH`, so a bare `command -v orx` / `orx up` fails
///    even when `which orx` works when you're logged in. We prepend
///    [`REMOTE_ORX_PATH`].
/// 2. **Login shell.** ssh runs the command under the remote user's *login* shell,
///    which may be csh/tcsh/fish — none of which understand `export VAR=val`. We
///    hand the whole POSIX body to `sh -c` so it's interpreted by `/bin/sh`
///    whatever the login shell is. (This mirrors how the job backends run their
///    payload through an explicit `bash`/`sh`, never the bare login shell.)
///
/// The PATH dirs are left as literal `$…`/`${…}` shell words for the *inner* `sh`
/// to expand on the remote, so they adapt to that box's user and `CARGO_HOME`.
pub(super) fn remote_orx_cmd(cmd: &str) -> String {
    let body = format!(r#"export PATH="{REMOTE_ORX_PATH}:$PATH"; {cmd}"#);
    // `sh -c '<body>'`: the login shell sees three plain words and execs /bin/sh,
    // which parses the POSIX body. sh_quote wraps the body so its own quotes,
    // `$…`, and `;` reach `sh` intact rather than being eaten by the login shell.
    format!("sh -c {}", crate::jobs::ssh::sh_quote(&body))
}

/// Discover through the account's login environment, then hand the probe back
/// to POSIX sh so custom bash/zsh/fish startup syntax cannot change its meaning.
pub(super) fn remote_login_orx_cmd(cmd: &str) -> String {
    let body = format!(r#"export PATH="{REMOTE_ORX_PATH}:$PATH"; {cmd}"#);
    let login_command = format!("exec /bin/sh -c {}", crate::jobs::ssh::sh_quote(&body));
    let outer = format!(
        "exec \"${{SHELL:-/bin/sh}}\" -ilc {}",
        crate::jobs::ssh::sh_quote(&login_command)
    );
    format!("sh -c {}", crate::jobs::ssh::sh_quote(&outer))
}

/// The `-L` forward value. Local bind pinned to `127.0.0.1` (see the call site).
pub(crate) fn forward_spec(local_port: u16, remote_port: u16) -> String {
    format!("127.0.0.1:{local_port}:127.0.0.1:{remote_port}")
}

/// Build `ssh <opts> -L <forward> -- <dest> <remote_cmd>` over the settings
/// ControlMaster, where the platform has one. The session launcher replaces
/// stdin with its credential pipe.
pub(crate) fn ssh_forward_command(
    target: &SshTarget,
    forward: &str,
    remote_cmd: &str,
) -> Result<Command> {
    let mut cmd = Command::new("ssh");
    cmd.env("ORX_SSH_PROBE", "1");
    cmd.args(crate::jobs::ssh::forward_args(target, forward, remote_cmd)?)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    Ok(cmd)
}

pub(crate) fn ssh_spawn_error(error: std::io::Error, purpose: &str) -> crate::error::Error {
    if error.kind() == std::io::ErrorKind::NotFound {
        anyhow!("`ssh` not found on PATH — {purpose} needs the OpenSSH client.")
    } else {
        anyhow!("Could not run ssh: {error}")
    }
}
