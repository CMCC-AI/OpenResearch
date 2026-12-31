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
    papers: Vec<crate::local_settings::ProfilePaper>,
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
    papers: Vec<crate::local_settings::ProfilePaper>,
) -> std::result::Result<crate::local_settings::ResearchProfile, ApiError> {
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
    Ok(crate::local_settings::ResearchProfile {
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
    let selection = json!({
        "harness": req.harness,
        "model": nonempty(req.model),
        "permissionMode": permission_mode,
        "reasoningLevel": nonempty(req.reasoning_level),
    });
    let profile = normalize_research_profile(
        req.research_areas,
        req.other_area,
        req.background,
        req.papers,
    )?;
    let harness_id = req.harness.clone();
    let model = selection["model"].as_str().map(str::to_string);
    let perm = selection["permissionMode"].as_str().map(str::to_string);
    let reasoning = selection["reasoningLevel"].as_str().map(str::to_string);
    tokio::task::spawn_blocking(move || -> Result<()> {
        let _ = crate::local_settings::set_profile(profile);
        let store = Store::open()?;
        store.set_preferred_agent(&StoredAgentSelection {
            harness: harness_id.clone(),
            model,
            service_tier: None,
            permission_mode: preferred_permission_mode(&harness_id, perm),
            reasoning_level: reasoning,
        })?;
        store.set_onboarding_completed(true)?;
        Ok(())
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("onboarding task failed: {e}")))??;
    Ok(Json(json!({
        "project": Value::Null,
        "selection": selection,
    })))
}
