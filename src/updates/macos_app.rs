//! Self-update for the downloadable macOS app.
//!
//! The CLI can hand its update to the cargo-dist installer, which owns checksum
//! verification and the atomic rename. There is no equivalent for the `.app`, so
//! this module is the whole pipeline: fetch the manifest, download the DMG,
//! prove it is ours, and swap the bundle.
//!
//! Two independent things establish trust, and both must hold:
//!   1. the `sha256` in `macos-app.json`, which pins the bytes to the release;
//!   2. `codesign` against a Developer ID requirement plus `spctl`, which prove
//!      Apple notarized a bundle signed by *our* team.
//!
//! (2) is the one that matters — it is what makes an unattended swap safe, since
//! it holds even if the release assets themselves were replaced.
//!
//! The swap renames whole directories rather than writing into the installed
//! bundle. Overwriting files inside a running app invalidates its code signature
//! against the kernel's per-inode cache and gets the process SIGKILLed; a rename
//! leaves the running app on its original inode, so it keeps working until the
//! user relaunches.

use std::path::{Path, PathBuf};
use std::time::Duration;

use semver::Version;

use crate::error::{anyhow, Result};

/// Apple Developer team the official builds are signed by (injected at compile
/// time via `ORX_MACOS_EXPECTED_TEAM_ID` once a Developer ID certificate is
/// available). `None` keeps macOS on guided DMG updates instead of silent swap.
pub fn expected_team_id() -> Option<&'static str> {
    option_env!("ORX_MACOS_EXPECTED_TEAM_ID")
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

/// The Developer ID requirement an official build satisfies: Apple's anchor, our
/// team in the leaf, and the two OID markers that distinguish a Developer ID
/// chain from any other Apple-issued one.
fn signing_requirement(team_id: &str) -> String {
    format!(
        "anchor apple generic and certificate leaf[subject.OU] = \"{team_id}\" \
         and certificate 1[field.1.2.840.113635.100.6.2.6] exists \
         and certificate leaf[field.1.2.840.113635.100.6.1.13] exists"
    )
}

#[derive(Debug)]
pub struct AppManifest {
    /// Release tag the asset is pinned to, so the download can't drift to a
    /// different release between the manifest fetch and the download.
    pub tag: String,
    pub asset: String,
    pub sha256: String,
}

/// Update the installed bundle at `root` from the verified self-hosted platform
/// release feed. When no Apple Developer ID team is configured or the published
/// DMG is unsigned/unnotarized, falls back to downloading the DMG and guiding
/// the user through drag-to-Applications replacement.
pub async fn update(root: &Path, current: &Version, dry_run: bool, background: bool) -> Result<()> {
    let published = super::fetch_platform_manifest(Duration::from_secs(10)).await?;
    let Some(verified) = published else {
        if !background {
            println!("MobileSci {} is up to date.", current);
        }
        return Ok(());
    };
    let latest = Version::parse(&verified.manifest.version).map_err(|e| {
        anyhow!(
            "Could not parse the published app version {:?}: {}",
            verified.manifest.version,
            e
        )
    })?;
    let artifact = super::select_artifact_for_host(
        &verified.manifest,
        std::env::consts::OS,
        std::env::consts::ARCH,
    )
    .cloned();

    // Keep the cache honest even when this install can't apply the update: it is
    // what the dashboard and the outdated warning read.
    super::record_platform_manifest(&verified, artifact.as_ref());

    if !super::is_outdated(current, &latest) {
        if !background {
            println!("MobileSci {} is up to date.", current);
        }
        return Ok(());
    }
    let Some(artifact) = artifact else {
        return Err(anyhow!(
            "{} has no macOS package for {}. Download MobileSci from {}.",
            verified.manifest.tag,
            std::env::consts::ARCH,
            super::desktop_app_download_url()
        ));
    };

    if dry_run {
        println!(
            "MobileSci {} → {} is available. Re-run without --dry-run to update.",
            current, latest
        );
        return Ok(());
    }

    let can_in_place = expected_team_id().is_some() && artifact.signed && artifact.notarized;
    if !can_in_place {
        let status = super::download_guided_installer().await?;
        if !background {
            if let Some(path) = status.downloaded_path.as_deref() {
                println!("✓ Downloaded MobileSci {} to {}", latest, path);
                let _ = std::process::Command::new("/usr/bin/open")
                    .arg(path)
                    .spawn();
                println!(
                    "Open the DMG and drag MobileSci.app into /Applications to finish updating."
                );
            }
        }
        return Ok(());
    }

    let expected_team = expected_team_id().expect("checked above");
    ensure_replaceable(root, expected_team).await?;
    if !background {
        eprintln!("Updating MobileSci {} → {} ...", current, latest);
    }

    let download_url = super::resolve_artifact_url(&verified.feed_base_url, &artifact.url)?;

    // Stage beside the target so the final move is a same-filesystem rename.
    let parent = root
        .parent()
        .ok_or_else(|| anyhow!("{} has no parent directory", root.display()))?;
    sweep_leftovers(parent, root);
    let staging = parent.join(format!(".MobileSci-update-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&staging)
        .map_err(|e| anyhow!("Could not create {}: {}", staging.display(), e))?;

    let manifest = AppManifest {
        tag: verified.manifest.tag.clone(),
        asset: artifact.filename.clone(),
        sha256: artifact.sha256.clone(),
    };
    let result = stage_verified_app(&manifest, &download_url, expected_team, &staging).await;
    let staged = match result {
        Ok(staged) => staged,
        Err(err) => {
            let _ = std::fs::remove_dir_all(&staging);
            return Err(err);
        }
    };

    let swapped = swap_bundle(root, &staged);
    let _ = std::fs::remove_dir_all(&staging);
    swapped?;

    super::record_installed(&latest.to_string(), &manifest.tag);
    if !background {
        println!("✓ Updated MobileSci {} → {}.", current, latest);
        println!("Restart the app to run the new version.");
    }
    Ok(())
}

/// Refuse the installs where swapping the bundle is wrong or impossible, each
/// with the action that fixes it.
async fn ensure_replaceable(root: &Path, expected_team: &str) -> Result<()> {
    let display = root.display();
    if root
        .components()
        .any(|c| c.as_os_str() == "AppTranslocation")
    {
        return Err(anyhow!(
            "MobileSci is running from a temporary quarantine location, so it can't update \
             itself.\nMove MobileSci.app to /Applications and reopen it."
        ));
    }
    let parent = root
        .parent()
        .ok_or_else(|| anyhow!("{display} has no parent directory"))?;
    match super::probe_writable(parent) {
        Ok(()) => {}
        Err(e) => {
            return Err(anyhow!(
                "Can't write to {} ({e}), so MobileSci can't update itself.\nIf you're running \
                 it from the disk image, drag MobileSci.app to /Applications and open it from \
                 there.",
                parent.display()
            ));
        }
    }
    if team_id(root).await.as_deref() != Some(expected_team) {
        return Err(anyhow!(
            "This MobileSci.app isn't signed by the expected Developer ID ({expected_team}), \
             so it won't replace itself silently.\nDownload the latest app from {}.",
            super::desktop_app_download_url()
        ));
    }
    Ok(())
}

/// The Apple team identifier a bundle is signed by, or `None` when it is
/// unsigned or unreadable.
async fn team_id(root: &Path) -> Option<String> {
    let out = tokio::process::Command::new("/usr/bin/codesign")
        .args(["-dv", "--verbose=4"])
        .arg(root)
        .output()
        .await
        .ok()?;
    // codesign writes its bundle description to stderr.
    String::from_utf8_lossy(&out.stderr)
        .lines()
        .find_map(|line| line.strip_prefix("TeamIdentifier=").map(str::to_string))
        .filter(|id| id != "not set")
}

/// Download the DMG, verify it, and copy the app out into `staging`. Returns the
/// staged bundle's path.
async fn stage_verified_app(
    manifest: &AppManifest,
    download_url: &str,
    expected_team: &str,
    staging: &Path,
) -> Result<PathBuf> {
    let dmg = staging.join(&manifest.asset);
    super::download_verified_artifact(
        download_url,
        &manifest.sha256,
        &dmg,
        Duration::from_secs(600),
    )
    .await?;

    let mount = attach(&dmg).await?;
    let staged = copy_verified_app(&mount, expected_team, staging).await;
    detach(&mount).await;
    let _ = std::fs::remove_file(&dmg);
    staged
}

/// Verify the app on the mounted image and copy it into `staging`. Split from
/// [`stage_verified_app`] so the image is detached on every path out.
async fn copy_verified_app(mount: &Path, expected_team: &str, staging: &Path) -> Result<PathBuf> {
    let source = mount.join("MobileSci.app");
    if !source.is_dir() {
        return Err(anyhow!(
            "The downloaded disk image has no MobileSci.app. Nothing was installed."
        ));
    }

    // `--deep --strict` so a tampered nested binary can't pass on the strength of
    // an intact outer signature.
    run_tool(
        "/usr/bin/codesign",
        &[
            "--verify".into(),
            "--deep".into(),
            "--strict".into(),
            format!("-R={}", signing_requirement(expected_team)),
            source.to_string_lossy().into_owned(),
        ],
        "The downloaded app is not signed by the expected Developer ID",
    )
    .await?;

    // codesign proves who signed it; only Gatekeeper's assessment proves Apple
    // notarized it, which is what catches a validly-signed but revoked build.
    let assess = tokio::process::Command::new("/usr/sbin/spctl")
        .args(["--assess", "--type", "exec", "-vv"])
        .arg(&source)
        .output()
        .await
        .map_err(|e| anyhow!("Could not run spctl: {}", e))?;
    let verdict = String::from_utf8_lossy(&assess.stderr);
    if !assess.status.success() || !verdict.contains("source=Notarized Developer ID") {
        return Err(anyhow!(
            "The downloaded app failed Gatekeeper assessment ({}). Nothing was installed.",
            verdict.trim().replace('\n', "; ")
        ));
    }

    // ditto, not a recursive copy: it preserves the extended attributes and
    // symlinks a signed bundle's seal covers.
    let staged = staging.join("MobileSci.app");
    run_tool(
        "/usr/bin/ditto",
        &[
            source.to_string_lossy().into_owned(),
            staged.to_string_lossy().into_owned(),
        ],
        "Could not copy the new app off the disk image",
    )
    .await?;
    Ok(staged)
}

/// Replace `root` with `staged` by renaming both, and put the old bundle back if
/// the second rename fails — the window where neither is in place is one
/// syscall wide, and never leaves the user without an app.
fn swap_bundle(root: &Path, staged: &Path) -> Result<()> {
    let parent = root
        .parent()
        .ok_or_else(|| anyhow!("{} has no parent directory", root.display()))?;
    let name = root
        .file_name()
        .ok_or_else(|| anyhow!("{} has no file name", root.display()))?;
    let backup = parent.join(format!(
        ".{}.old-{}",
        name.to_string_lossy(),
        uuid::Uuid::new_v4()
    ));

    std::fs::rename(root, &backup).map_err(|e| {
        anyhow!(
            "Could not move the installed app aside ({e}). {} is untouched.",
            root.display()
        )
    })?;
    if let Err(e) = std::fs::rename(staged, root) {
        let restored = std::fs::rename(&backup, root);
        return Err(match restored {
            Ok(()) => anyhow!(
                "Could not move the new app into place ({e}). The previous app was restored."
            ),
            Err(restore_err) => anyhow!(
                "Could not move the new app into place ({e}), and restoring the previous app \
                 failed too ({restore_err}). It is at {}.",
                backup.display()
            ),
        });
    }
    // The running process still has the old bundle open; removal only unlinks it.
    let _ = std::fs::remove_dir_all(&backup);
    Ok(())
}

/// Remove staging, backup, and probe litter an interrupted update left next to
/// the app (the macOS bundle, or the Linux AppImage). Matches only our own
/// `.`-prefixed names, so the live app and anything else beside it are never
/// candidates.
///
/// The age floor keeps this off a *concurrent* updater's staging: the lock
/// lives under `config_dir()`, so two user accounts sharing one folder are not
/// serialized against each other.
pub(super) fn sweep_leftovers(parent: &Path, root: &Path) {
    const MIN_AGE: Duration = Duration::from_secs(60 * 60);
    let bundle = root.file_name().unwrap_or_default().to_string_lossy();
    let Ok(entries) = std::fs::read_dir(parent) else {
        return;
    };
    for entry in entries.flatten() {
        if !is_leftover(&entry.file_name().to_string_lossy(), &bundle) {
            continue;
        }
        let stale = entry
            .metadata()
            .and_then(|m| m.modified())
            .is_ok_and(|m| m.elapsed().is_ok_and(|age| age >= MIN_AGE));
        if !stale {
            continue;
        }
        let path = entry.path();
        let _ = if path.is_dir() {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
    }
}

/// Whether `name` is one of this module's own temporary artifacts, given the
/// installed bundle's file name. The leading dot is load-bearing: it is what
/// separates our litter from a real application bundle.
fn is_leftover(name: &str, bundle: &str) -> bool {
    name.starts_with(".MobileSci-update-")
        || name.starts_with(".orx-update-probe-")
        || name.starts_with(&format!(".{bundle}.old-"))
}

/// Mount `dmg` read-only and return its mount point.
async fn attach(dmg: &Path) -> Result<PathBuf> {
    let out = tokio::process::Command::new("/usr/bin/hdiutil")
        .args(["attach", "-nobrowse", "-readonly", "-noautoopen"])
        .arg(dmg)
        .output()
        .await
        .map_err(|e| anyhow!("Could not run hdiutil: {}", e))?;
    if !out.status.success() {
        return Err(anyhow!(
            "Could not mount the downloaded disk image: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    match mount_point(&stdout) {
        Some(mount) => Ok(mount),
        None => {
            // Attached but unparseable: detach by device node, or the image stays
            // mounted for the life of the machine.
            if let Some(device) = stdout.split_whitespace().find(|f| f.starts_with("/dev/")) {
                detach(Path::new(device)).await;
            }
            Err(anyhow!(
                "hdiutil did not report a mount point for the disk image"
            ))
        }
    }
}

/// The mount point in `hdiutil attach` output.
///
/// The table (`/dev/diskN<tab>type<tab>mount point`) is preceded by pages of
/// tab-free checksum-verification chatter, and only the filesystem's row — never
/// the first — carries a mount point. Matching `/Volumes/` rather than "the last
/// field of the last row" is what keeps that preamble out; it holds because we
/// never pass `-mountpoint`.
fn mount_point(stdout: &str) -> Option<PathBuf> {
    stdout
        .lines()
        .map(|line| line.split('\t').next_back().unwrap_or_default().trim())
        .find(|field| field.starts_with("/Volumes/"))
        .map(PathBuf::from)
}

async fn detach(mount: &Path) {
    let _ = tokio::process::Command::new("/usr/bin/hdiutil")
        .arg("detach")
        .arg(mount)
        .arg("-force")
        .output()
        .await;
}

/// Run a helper that must succeed, folding its stderr into `context`.
async fn run_tool(program: &str, args: &[String], context: &str) -> Result<()> {
    let out = tokio::process::Command::new(program)
        .args(args)
        .output()
        .await
        .map_err(|e| anyhow!("{context}: could not run {program} ({e})"))?;
    if !out.status.success() {
        return Err(anyhow!(
            "{context}: {}. Nothing was installed.",
            String::from_utf8_lossy(&out.stderr)
                .trim()
                .replace('\n', "; ")
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Verbatim `hdiutil attach -nobrowse -readonly -noautoopen` output for a
    /// UDZO image — the format we actually parse, preamble and all.
    const ATTACH_OUTPUT: &str = "Checksumming Protective Master Boot Record (MBR : 0)…\n\
        Protective Master Boot Record (MBR :: verified   CRC32 $50BB1F91\n\
        Checksumming disk image (Apple_HFS : 4)…\n\
        \x20         disk image (Apple_HFS : 4): verified   CRC32 $34267BA1\n\
        verified   CRC32 $94FAF33E\n\
        /dev/disk5        \tGUID_partition_scheme          \t\n\
        /dev/disk5s1      \tApple_HFS                      \t/Volumes/OrxParseTest\n";

    #[test]
    fn the_mount_point_is_found_past_the_checksum_preamble() {
        assert_eq!(
            mount_point(ATTACH_OUTPUT),
            Some(PathBuf::from("/Volumes/OrxParseTest"))
        );
        // The partition-scheme row comes first and has an empty mount-point
        // field; taking the last row's last field would pick it up.
        assert!(!ATTACH_OUTPUT.lines().next().unwrap().contains('\t'));
    }

    #[test]
    fn a_volume_name_with_spaces_survives() {
        let out = "/dev/disk5s1\tApple_HFS\t/Volumes/Open Research 2\n";
        assert_eq!(
            mount_point(out),
            Some(PathBuf::from("/Volumes/Open Research 2"))
        );
    }

    #[test]
    fn an_image_that_mounted_nothing_yields_no_mount_point() {
        assert_eq!(mount_point("/dev/disk5\tGUID_partition_scheme\t\n"), None);
        assert_eq!(mount_point(""), None);
    }

    /// The sweep drives an unattended `remove_dir_all` over `/Applications`, so
    /// what it must *not* match matters more than what it does.
    #[test]
    fn only_our_own_litter_is_swept() {
        for name in [
            ".MobileSci-update-3f2a",
            ".MobileSci.app.old-3f2a",
            ".orx-update-probe-3f2a",
        ] {
            assert!(is_leftover(name, "MobileSci.app"), "{name}");
        }
        for name in [
            // The live bundle, and the app the user actually installed.
            "MobileSci.app",
            "Safari.app",
            // No leading dot: a real bundle someone renamed, not our backup.
            "MobileSci.app.old-3f2a",
            // A different app whose name merely starts the same way.
            ".MobileSciNotes-update-3f2a",
            // The backup prefix belongs to the bundle being replaced, so a
            // differently-named bundle's backup is not ours to remove.
            ".Other.app.old-3f2a",
            ".DS_Store",
            "",
        ] {
            assert!(!is_leftover(name, "MobileSci.app"), "{name}");
        }
    }

    #[test]
    fn the_signing_requirement_pins_our_team_and_a_developer_id_chain() {
        let req = signing_requirement("TESTTEAM12");
        assert!(req.contains("TESTTEAM12"), "{req}");
        assert!(req.contains("anchor apple generic"), "{req}");
        assert!(req.contains("1.2.840.113635.100.6.2.6"), "{req}");
        assert!(req.contains("1.2.840.113635.100.6.1.13"), "{req}");
    }
}
