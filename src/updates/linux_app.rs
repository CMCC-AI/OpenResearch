//! Self-update for the Linux AppImage.
//!
//! The AppImage is one file, so an update is: fetch `linux-app.json`, download
//! this architecture's AppImage, check it against the manifest's sha256, and
//! rename it over the old file. The rename leaves the running app on the old
//! file's inode, which its mount keeps reading until the user relaunches.
//!
//! Unlike the macOS app there is no platform signature to check, so the release's
//! sha256 is the whole of the trust, as it is for the CLI's own installer. Only
//! an official build updates itself, so a developer's local AppImage is never
//! silently swapped for a release.

use std::path::Path;
use std::time::Duration;

use semver::Version;

use crate::error::{anyhow, Result};

/// Replace the `.AppImage` at `appimage` with the latest self-hosted release.
pub async fn update(
    appimage: &Path,
    current: &Version,
    dry_run: bool,
    background: bool,
) -> Result<()> {
    let Some(verified) = super::fetch_platform_manifest(Duration::from_secs(10)).await? else {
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
    super::record_platform_manifest(&verified, artifact.as_ref());

    if !super::is_outdated(current, &latest) {
        if !background {
            println!("MobileSci {} is up to date.", current);
        }
        return Ok(());
    }

    if dry_run {
        println!(
            "MobileSci {} → {} is available. Re-run without --dry-run to update.",
            current, latest
        );
        return Ok(());
    }

    let Some(artifact) = artifact else {
        return Err(anyhow!(
            "{} has no AppImage for {}. Download MobileSci from {}.",
            verified.manifest.tag,
            std::env::consts::ARCH,
            super::desktop_app_download_url()
        ));
    };

    let parent = match ensure_replaceable(appimage, verified.signature_verified) {
        Ok(parent) => parent,
        Err(_) => {
            let status = super::download_guided_installer().await?;
            if !background {
                if let Some(path) = status.downloaded_path.as_deref() {
                    println!("✓ Downloaded MobileSci {} to {}", latest, path);
                }
            }
            return Ok(());
        }
    };
    if !background {
        eprintln!("Updating MobileSci {} → {} ...", current, latest);
    }

    let download_url = super::resolve_artifact_url(&verified.feed_base_url, &artifact.url)?;
    super::macos_app::sweep_leftovers(parent, appimage);
    let staged = parent.join(format!(
        ".MobileSci-update-{}.AppImage",
        uuid::Uuid::new_v4()
    ));
    let installed = async {
        super::download_verified_artifact(
            &download_url,
            &artifact.sha256,
            &staged,
            Duration::from_secs(600),
        )
        .await?;
        install_staged_file(&staged, appimage)
    }
    .await;
    if installed.is_err() {
        let _ = std::fs::remove_file(&staged);
    }
    installed?;

    super::record_installed(&latest.to_string(), &verified.manifest.tag);
    if !background {
        println!("✓ Updated MobileSci {} → {}.", current, latest);
        println!("Restart the app to run the new version.");
    }
    Ok(())
}

/// Refuse the installs where replacing the file is wrong or impossible, each
/// with the action that fixes it. Returns the directory the AppImage is in.
fn ensure_replaceable(appimage: &Path, verified_signature: bool) -> Result<&Path> {
    if !verified_signature && crate::local_settings::build_channel() != "production" {
        return Err(anyhow!(
            "This MobileSci AppImage isn't an official signed build, so it won't replace itself silently.\n\
             Download the released AppImage from {}.",
            super::desktop_app_download_url()
        ));
    }
    let parent = appimage
        .parent()
        .ok_or_else(|| anyhow!("{} has no parent directory", appimage.display()))?;
    super::probe_writable(parent).map_err(|e| {
        anyhow!(
            "Can't write to {} ({e}), so MobileSci can't update itself.\nMove {} somewhere \
             you can write to, such as ~/Applications.",
            parent.display(),
            appimage.display()
        )
    })?;
    Ok(parent)
}

fn install_staged_file(staged: &Path, appimage: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;

    std::fs::set_permissions(staged, std::fs::Permissions::from_mode(0o755))
        .map_err(|e| anyhow!("Could not make {} executable: {}", staged.display(), e))?;
    std::fs::rename(staged, appimage)
        .map_err(|e| anyhow!("Could not replace {}: {}", appimage.display(), e))
}
