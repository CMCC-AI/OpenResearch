//! The `update` command — update orx in place by re-running the release
//! installer.
//!
//! The mechanism mirrors what axoupdater (uv's `self update`) does: download
//! the `openresearch-cli-installer.sh` asset from the target release and run
//! it pinned to the existing install prefix via `CARGO_DIST_FORCE_INSTALL_DIR`.
//! The installer owns the hard parts — checksum verification and the atomic
//! rename into `~/.cargo/bin` (never an in-place overwrite, which on macOS
//! trips the kernel's per-inode code-signature cache and SIGKILLs the binary).
//! Windows runs the `.ps1` twin of that installer, which unpacks but does not
//! verify checksums, into a staging directory, then swaps the binary in itself
//! since Windows will not overwrite a running exe; see `updates::windows`.
//!
//! Guards, in order:
//!   - `OPENRESEARCH_CLI_DISABLE_UPDATE=1` refuses outright (same switch the
//!     installer honors).
//!   - an exclusive file lock, so concurrent `orx update` runs fail fast
//!     instead of corrupting each other.
//!   - `updates::preflight`, which classifies the install and refuses the
//!     channels orx doesn't own (cargo/Homebrew/Nix), the receipt mismatches
//!     that mean another copy is in play, and unwritable bin dirs.
//!
//! Inside the macOS `.app`, preflight resolves to the bundle instead and the
//! whole thing routes to `updates::macos_app` — same command, same guards,
//! different payload.

use std::time::Duration;

use crate::error::{anyhow, Result};
use crate::updates::{self, UpdateTarget};

/// Outcomes are recorded so a repeatedly failing update backs off instead of
/// respawning on every command. A foreground run records too — a user who fixes
/// the cause and updates by hand should not stay stuck behind the backoff.
pub async fn run(args: crate::UpdateArgs) -> Result<()> {
    if !updates::update_checks_enabled() {
        return Err(anyhow!(
            "Updates are disabled for this install (ORX_NO_UPDATE_CHECK / OPENRESEARCH_CLI_DISABLE_UPDATE)."
        ));
    }
    // Checked before `apply` so a switched-off install never records a failed
    // attempt — nothing was attempted, and the backoff must not be waiting on it
    // if the user turns updates back on.
    if std::env::var("OPENRESEARCH_CLI_DISABLE_UPDATE").as_deref() == Ok("1") {
        return Err(anyhow!(
            "Updates are disabled for this install (OPENRESEARCH_CLI_DISABLE_UPDATE=1)."
        ));
    }
    let (dry_run, background) = (args.dry_run, args.background);
    let result = apply(args).await;
    match &result {
        // A dry run changes nothing, so neither outcome is an attempt.
        _ if dry_run => {}
        // Someone else is mid-update; their outcome is the one that counts, and
        // recording either way here would skew the backoff they are building.
        // Nothing was installed or failed; this only damps the respawns.
        Ok(Outcome::Contended | Outcome::Deferred) => updates::record_contended(),
        Ok(Outcome::Done) => updates::record_attempt(true),
        Err(_) => updates::record_attempt(false),
    }
    match result {
        Ok(Outcome::Contended) if !background => {
            Err(anyhow!("Another `orx update` is already running."))
        }
        Ok(_) => Ok(()),
        Err(e) => Err(e),
    }
}

enum Outcome {
    Done,
    /// Another updater holds the lock.
    Contended,
    /// A running backend installs it on restart instead.
    Deferred,
}

async fn apply(args: crate::UpdateArgs) -> Result<Outcome> {
    // One updater per channel at a time: the app and a script-installed CLI
    // replace different things, so serializing them against each other would
    // only have one record a contended attempt and back off for an hour it
    // never spent. flock is advisory and released when the process exits.
    let lock_path = updates::updater_lock_path();
    if let Some(parent) = lock_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let lock_file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&lock_path)?;
    let mut lock = fd_lock::RwLock::new(lock_file);
    let Ok(_guard) = lock.try_write() else {
        // `run` turns this into the user-facing error for a foreground call; it
        // is an outcome rather than an error here so the backoff stays honest.
        return Ok(Outcome::Contended);
    };

    let current = updates::current_version();
    let target = updates::preflight(args.force)?;

    // Held until this function returns, so no backend starts mid-install.
    let claim = (!args.dry_run).then(|| updates::claim_install(&target));
    if matches!(claim, Some(None)) {
        return defer(&current, args.background).await;
    }

    if let UpdateTarget::AppBundle(root) = &target {
        return updates::macos_app::update(root, &current, args.dry_run, args.background)
            .await
            .map(|_| Outcome::Done);
    }
    #[cfg(target_os = "linux")]
    if let UpdateTarget::AppImage(appimage) = &target {
        return updates::linux_app::update(appimage, &current, args.dry_run, args.background)
            .await
            .map(|_| Outcome::Done);
    }

    let Some(verified) = updates::fetch_platform_manifest(Duration::from_secs(10)).await? else {
        if !args.background {
            println!("orx {} is up to date.", current);
        }
        return Ok(Outcome::Done);
    };
    let latest = semver::Version::parse(&verified.manifest.version).map_err(|e| {
        anyhow!(
            "Could not parse published version {:?}: {}",
            verified.manifest.version,
            e
        )
    })?;
    let artifact = updates::select_artifact_for_host(
        &verified.manifest,
        std::env::consts::OS,
        std::env::consts::ARCH,
    );
    updates::record_platform_manifest(&verified, artifact);
    if !updates::is_outdated(&current, &latest) {
        if !args.background {
            println!("orx {} is up to date.", current);
        }
        return Ok(Outcome::Done);
    }

    if args.dry_run {
        println!(
            "orx {} → {} is available. Re-run without --dry-run to update.",
            current, latest
        );
        return Ok(Outcome::Done);
    }

    if !args.background {
        eprintln!("Downloading MobileSci {} → {} ...", current, latest);
    }
    let status = updates::download_guided_installer().await?;
    if !args.background {
        if let Some(path) = status.downloaded_path.as_deref() {
            println!("✓ Downloaded and verified MobileSci {} at {}", latest, path);
            #[cfg(windows)]
            {
                println!("Launch the installer to complete the upgrade (it updates all bundled components).");
            }
            #[cfg(not(windows))]
            {
                println!("Run the downloaded package to complete the upgrade.");
            }
        }
    }
    Ok(Outcome::Done)
}

/// Record the release for the running `orx up` to install when it restarts. Not
/// even `--force` swaps the binary under it: its agents would run a different
/// `orx` than the backend that set up their sandbox.
async fn defer(current: &semver::Version, background: bool) -> Result<Outcome> {
    let latest = updates::fetch_latest_for_channel(Duration::from_secs(10)).await?;
    let Some(latest) = latest.filter(|latest| updates::is_outdated(current, &latest.version))
    else {
        if !background {
            println!("orx {} is up to date.", current);
        }
        return Ok(Outcome::Done);
    };
    updates::record_deferred(&latest.version.to_string(), &latest.tag);
    if !background {
        println!(
            "orx {} is ready. The running MobileSci dashboard installs it when it restarts \
             (automatically once idle, or with Restart in the dashboard).",
            latest.version
        );
    }
    Ok(Outcome::Deferred)
}
