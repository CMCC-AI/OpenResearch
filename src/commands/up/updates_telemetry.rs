use super::*;

// --- telemetry settings -----------------------------------------------------

/// Effective eligibility plus the saved preference controlled by the switch.
pub(super) fn telemetry_settings_json() -> Value {
    let preference_enabled = crate::telemetry::preference_enabled();
    match crate::telemetry::effective_disabled_reason() {
        None => {
            json!({ "enabled": true, "preferenceEnabled": preference_enabled, "locked": false, "reason": null })
        }
        Some(r) => {
            let reason = r.as_str();
            let locked = !matches!(r, crate::telemetry::DisabledReason::Persisted);
            json!({ "enabled": false, "preferenceEnabled": preference_enabled, "locked": locked, "reason": reason })
        }
    }
}

pub(super) async fn telemetry_settings() -> ApiResult {
    tokio::task::spawn_blocking(|| Ok(Json(telemetry_settings_json())))
        .await
        .map_err(|e| ApiError::from(anyhow!("telemetry task failed: {e}")))?
}

/// A product event raised by the UI rather than by a command. Every field is
/// matched against a fixed allowlist in `telemetry`, so this local endpoint
/// cannot emit arbitrary telemetry.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UiEventReq {
    name: String,
    #[serde(default)]
    choice: Option<String>,
    #[serde(default)]
    step: Option<String>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    experiment: Option<String>,
    #[serde(default)]
    slot: Option<u8>,
    #[serde(default)]
    surface: Option<String>,
    #[serde(default)]
    action: Option<String>,
}

pub(super) async fn record_ui_event(Json(req): Json<UiEventReq>) -> ApiResult {
    blocking_api(move || {
        match req.name.as_str() {
            "demo_welcome_choice" => {
                if let Some(choice) = req.choice.as_deref() {
                    crate::telemetry::capture_demo_welcome_choice(choice);
                }
            }
            "onboarding_step_viewed" => {
                if let Some(step) = req.step.as_deref() {
                    crate::telemetry::capture_onboarding_step_viewed(step);
                }
            }
            "demo_experiment_started" => {
                if let (Some(kind), Some(experiment)) =
                    (req.kind.as_deref(), req.experiment.as_deref())
                {
                    crate::telemetry::capture_demo_experiment_started(kind, experiment);
                }
            }
            "project_starter_clicked" => {
                if let Some(slot) = req.slot {
                    crate::telemetry::capture_project_starter_clicked(slot);
                }
            }
            "first_action" => {
                if let (Some(surface), Some(action)) =
                    (req.surface.as_deref(), req.action.as_deref())
                {
                    crate::telemetry::capture_first_action(surface, action);
                }
            }
            _ => return Ok(Json(json!({ "ok": false }))),
        }
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

#[derive(Deserialize)]
pub(super) struct SetTelemetryReq {
    enabled: bool,
}

pub(super) async fn set_telemetry_settings(Json(req): Json<SetTelemetryReq>) -> ApiResult {
    let enabled = req.enabled;
    crate::telemetry::record_consent(enabled).await;
    tokio::task::spawn_blocking(move || {
        crate::telemetry::set_persisted_disabled(!enabled)
            .map_err(|e| ApiError::from(anyhow!("could not save telemetry setting: {e}")))?;
        Ok(Json(telemetry_settings_json()))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("telemetry task failed: {e}")))?
}

#[derive(Deserialize)]
pub(super) struct SetLocaleReq {
    locale: String,
}

pub(super) async fn set_dashboard_locale(
    Json(SetLocaleReq { locale }): Json<SetLocaleReq>,
) -> ApiResult {
    // Attached to every later batch, so a value the server rejects would drop them all.
    let valid = (2..=16).contains(&locale.len())
        && locale
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-');
    if !valid {
        return Err(bad_request(format!("invalid locale: {locale:?}")));
    }
    tokio::task::spawn_blocking(move || {
        crate::telemetry::set_dashboard_locale(&locale)
            .map_err(|e| ApiError::from(anyhow!("could not save the dashboard locale: {e}")))?;
        crate::telemetry::capture("dashboard_locale", json!({}));
        Ok(Json(json!({ "locale": locale })))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("locale task failed: {e}")))?
}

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
