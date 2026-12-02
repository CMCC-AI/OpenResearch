use super::*;

// --- basic routes ---------------------------------------------------------

pub(super) async fn health(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "dashboardProtocol": crate::commands::up_remote::DASHBOARD_PROTOCOL,
        "instanceId": state.remote_instance_id,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CompleteOnboardingReq {
    harness: String,
    model: Option<String>,
    permission_mode: Option<String>,
    reasoning_level: Option<String>,
    #[serde(default)]
    research_areas: Vec<String>,
    #[serde(default)]
    other_area: Option<String>,
    #[serde(default)]
    background: Option<String>,
    #[serde(default)]
    papers: Vec<crate::telemetry::ProfilePaper>,
}

const RESEARCH_AREAS: [&str; 4] = ["AI/ML", "Biology", "Physics", "Other"];

pub(super) fn preferred_permission_mode(harness: &str, mode: Option<String>) -> Option<String> {
    match mode.as_deref() {
        Some("plan") => local::harness::effective_permission_id(harness, None),
        _ => mode,
    }
}

pub(super) fn normalize_research_profile(
    research_areas: Vec<String>,
    other_area: Option<String>,
    background: Option<String>,
    papers: Vec<crate::telemetry::ProfilePaper>,
) -> std::result::Result<crate::telemetry::ResearchProfile, ApiError> {
    if research_areas.is_empty() {
        return Err(bad_request("choose at least one research area"));
    }
    let mut normalized_areas = Vec::with_capacity(research_areas.len());
    for area in research_areas {
        let area = area.trim().to_string();
        if !RESEARCH_AREAS.contains(&area.as_str()) {
            return Err(bad_request(format!("unknown research area: {area}")));
        }
        if normalized_areas.contains(&area) {
            return Err(bad_request(format!("duplicate research area: {area}")));
        }
        normalized_areas.push(area);
    }
    let other_area = other_area.filter(|value| !value.trim().is_empty());
    let includes_other = normalized_areas.iter().any(|area| area == "Other");
    if includes_other && other_area.is_none() {
        return Err(bad_request(
            "describe your research area when choosing Other",
        ));
    }
    if !includes_other && other_area.is_some() {
        return Err(bad_request(
            "choose Other before describing another research area",
        ));
    }
    Ok(crate::telemetry::ResearchProfile {
        research_areas: normalized_areas,
        other_area,
        background: background.filter(|value| !value.trim().is_empty()),
        papers,
    })
}

pub(super) async fn complete_onboarding(
    State(state): State<AppState>,
    Json(req): Json<CompleteOnboardingReq>,
) -> ApiResult {
    reject_if_moving(&state)?;
    if !local::harness::is_chat_harness(&req.harness) {
        return Err(bad_request(format!("unknown harness: {}", req.harness)));
    }
    let nonempty = |value: Option<String>| value.filter(|item| !item.trim().is_empty());
    let permission_mode = nonempty(req.permission_mode);
    if permission_mode
        .as_deref()
        .is_some_and(|mode| local::harness::permission_mode_for(&req.harness, mode).is_none())
    {
        return Err(bad_request("invalid permission mode for selected harness"));
    }
    let selection = local::demo::DemoSelection {
        harness: req.harness,
        model: nonempty(req.model),
        permission_mode,
        reasoning_level: nonempty(req.reasoning_level),
    };
    let profile = normalize_research_profile(
        req.research_areas,
        req.other_area,
        req.background,
        req.papers,
    )?;
    let profile_for_event = profile.clone();
    let completion = tokio::task::spawn_blocking(move || -> Result<_> {
        let _ = crate::telemetry::set_profile(profile);
        let completion = local::demo::complete_onboarding(selection)?;
        let store = Store::open()?;
        store.set_preferred_agent(&StoredAgentSelection {
            harness: completion.selection.harness.clone(),
            model: completion.selection.model.clone(),
            service_tier: None,
            permission_mode: preferred_permission_mode(
                &completion.selection.harness,
                completion.selection.permission_mode.clone(),
            ),
            reasoning_level: completion.selection.reasoning_level.clone(),
        })?;
        store.set_onboarding_completed(true)?;
        Ok(completion)
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("demo seed task failed: {e}")))??;
    if completion.newly_created {
        crate::telemetry::capture_onboarding_completed();
        crate::telemetry::capture_onboarding_research_profile(&profile_for_event);
    }
    Ok(Json(json!({
        "project": project_json(&completion.project),
        "selection": completion.selection,
    })))
}
