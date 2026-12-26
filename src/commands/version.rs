//! The `version` command — print the CLI version, optionally comparing it to
//! the latest GitHub release.
//!
//! `--json` (which implies `--check`) is the agent-facing form: one stable
//! JSON object on stdout, exit 0 whether or not an update is available, so
//! harnesses can poll deliberately instead of scraping the stderr warning.

use std::time::Duration;

use crate::error::Result;
use crate::updates;

pub async fn run(args: crate::VersionArgs) -> Result<()> {
    if args.dashboard_protocol {
        println!(
            "ORX_DASHBOARD_PROTOCOL={}",
            crate::commands::up_remote::DASHBOARD_PROTOCOL
        );
        return Ok(());
    }
    if args.build_channel {
        println!("{}", crate::local_settings::build_channel());
        return Ok(());
    }

    let current = updates::current_version();

    if !args.check && !args.json {
        println!("orx {}", current);
        return Ok(());
    }

    if !updates::update_checks_enabled() {
        if args.json {
            println!(
                "{}",
                serde_json::json!({
                    "current": current.to_string(),
                    "latest": null,
                    "updateAvailable": false,
                    "channel": "product",
                    "autoUpdate": false,
                })
            );
        } else {
            println!("orx {} (update checks disabled)", current);
        }
        return Ok(());
    }

    // Channel-aware: queries the self-hosted Platform Release Feed.
    let latest = updates::fetch_latest_for_channel(Duration::from_secs(10)).await?;
    let update_available = latest
        .as_ref()
        .is_some_and(|latest| updates::is_outdated(&current, &latest.version));

    if args.json {
        let status = updates::status();
        println!(
            "{}",
            serde_json::json!({
                "current": current.to_string(),
                "latest": latest.as_ref().map(|v| v.version.to_string()),
                "updateAvailable": update_available,
                "channel": status.channel,
                "updateMode": status.update_mode,
                "autoUpdate": status.self_updates && status.auto_update,
            })
        );
        return Ok(());
    }

    println!("orx {}", current);
    match latest.filter(|_| update_available) {
        Some(latest) => {
            let download_url = updates::desktop_app_download_url();
            if download_url.is_empty() {
                println!(
                    "A new release is available: {} → {}. Run `{} update` to upgrade.",
                    current,
                    latest.version,
                    crate::invocation::orx(),
                );
            } else {
                println!(
                    "A new release is available: {} → {}. Run `{} update` or download from {}",
                    current,
                    latest.version,
                    crate::invocation::orx(),
                    download_url,
                );
            }
        }
        None => println!("orx is up to date."),
    }
    Ok(())
}
