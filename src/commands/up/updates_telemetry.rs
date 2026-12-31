use super::*;

// --- updates -----------------------------------------------------------------

pub(super) async fn update_status() -> ApiResult {
    tokio::task::spawn_blocking(|| Ok(Json(json!(updates::status()))))
        .await
        .map_err(|e| ApiError::from(anyhow!("update status task failed: {e}")))?
}

#[derive(Deserialize)]
pub(super) struct SetAutoUpdateReq {
    enabled: bool,
}

pub(super) async fn set_auto_update(Json(req): Json<SetAutoUpdateReq>) -> ApiResult {
    let enabled = req.enabled;
    tokio::task::spawn_blocking(move || {
        crate::config::set_auto_update_enabled(enabled)
            .map_err(|e| ApiError::from(anyhow!("could not save the auto-update setting: {e}")))?;
        Ok(Json(json!(updates::status())))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("auto-update task failed: {e}")))?
}

/// Check the self-hosted Platform Release Feed immediately.
pub(super) async fn check_update() -> ApiResult {
    let status = updates::check_now().await?;
    Ok(Json(json!(status)))
}

/// Apply an update now, for the user who doesn't want to wait for the next
/// periodic pass. In `installer-guided` mode this downloads and verifies the
/// installer; in `in-place` mode it runs the detached updater.
pub(super) async fn apply_update() -> ApiResult {
    if updates::status().update_mode != "in-place" {
        let status = updates::download_guided_installer().await?;
        return Ok(Json(json!(status)));
    }
    updates::apply_now().await?;
    Ok(Json(json!(updates::status())))
}

/// Re-verify and open the downloaded installer. On Windows, waits for idle and
/// exits cleanly so Inno Setup can replace all bundled files.
pub(super) async fn open_installer(State(state): State<AppState>) -> ApiResult {
    #[cfg(windows)]
    {
        let mut began = false;
        for _ in 0..10 {
            began = begin_restart(&state, 1).await;
            if began {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        if !began {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "MobileSci 当前有运行中的任务、排队消息或终端会话，请完成后再启动升级安装。".into(),
            ));
        }
    }
    #[cfg(not(windows))]
    let _ = &state;
    let outcome = tokio::task::spawn_blocking(updates::verify_and_open_guided_installer)
        .await
        .map_err(|e| ApiError::from(anyhow!("open-installer task failed: {e}")))??;
    if outcome.exiting {
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            std::process::exit(0);
        });
    }
    Ok(Json(json!(outcome)))
}

/// Relaunch into the copy the updater already installed. Answers first, then
/// restarts, so the dashboard learns the request landed before the connection
/// drops; it reloads once the new server is up.
pub(super) async fn restart_after_update(State(state): State<AppState>) -> ApiResult {
    let status = tokio::task::spawn_blocking(updates::status)
        .await
        .map_err(|e| ApiError::from(anyhow!("update status task failed: {e}")))?;
    let Some(version) = status.installed_version else {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "no newer orx is installed to restart into".into(),
        ));
    };
    // A dashboard poll landing alongside the click is not work worth refusing over.
    let mut began = false;
    for _ in 0..10 {
        began = begin_restart(&state, 1).await;
        if began {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if !began {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "MobileSci is busy: a chat turn, queued message, approval, open terminal, \
             remote session, or request is still in progress. Try again once it finishes."
                .into(),
        ));
    }
    let restart = state.restart.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(250)).await;
        restart.notify_one();
    });
    Ok(Json(json!({ "restarting": true, "version": version })))
}

#[derive(Deserialize)]
pub(super) struct InstallCliReq {
    /// Replace an `orx` that is already on PATH. The card only sends this after
    /// showing the user what it would displace.
    #[serde(default)]
    force: bool,
}

/// Link the app's `orx` onto the user's PATH (Settings → Updates).
pub(super) async fn install_cli(Json(req): Json<InstallCliReq>) -> ApiResult {
    let installed =
        tokio::task::spawn_blocking(move || crate::commands::install_cli::install(req.force))
            .await
            .map_err(|e| ApiError::from(anyhow!("install-cli task failed: {e}")))??;
    Ok(Json(json!({
        "link": installed.link.to_string_lossy(),
        "dir": installed.link.parent().unwrap_or(&installed.link).to_string_lossy(),
        "target": installed.target.to_string_lossy(),
        "onPath": installed.on_path,
        "alreadyCurrent": installed.already_current,
    })))
}
