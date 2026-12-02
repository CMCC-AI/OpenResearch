use super::*;

#[derive(Deserialize)]
pub(super) struct SkillsQ {
    harness: Option<String>,
    /// The open project, so a built-in skill's instructions can account for it.
    project: Option<String>,
}

/// Slash-skills the composer's `/` dropdown offers (expanded server-side): the
/// built-in catalog, personal skills, and skills in the open project.
pub(super) async fn list_skills(Query(q): Query<SkillsQ>) -> ApiResult {
    tokio::task::spawn_blocking(move || {
        let importing = crate::local::user_skills::refresh_imports();
        let project = q.project.as_deref().and_then(|id| {
            Store::open().ok()?.get_local_project(id).ok().flatten()
        });
        let project_skills = project
            .as_ref()
            .map(|project| {
                crate::local::user_skills::list_project_skills(
                    std::path::Path::new(&project.repo_path),
                    q.harness.as_deref(),
                )
            })
            .unwrap_or_default();
        let project_names: HashSet<_> = project_skills.iter().map(|skill| &skill.name).collect();
        let mut skills: Vec<Value> = crate::local::skills::CATALOG
            .iter()
            .map(|s| {
                json!({
                    "name": s.name,
                    "description": s.description,
                    "source": "builtin",
                })
            })
            .collect();
        for s in crate::local::user_skills::list_for_harness(q.harness.as_deref()) {
            skills.push(json!({
                "name": if project_names.contains(&s.name) { format!("{}@u", s.name) } else { s.name },
                "description": s.description,
                "source": "user",
                "plugin": s.plugin,
                "harness": q.harness,
            }));
        }
        for s in project_skills {
            skills.push(json!({
                "name": format!("{}@p", s.name),
                "description": s.description,
                "source": "project",
                "harness": q.harness,
            }));
        }
        Json(json!({ "skills": skills, "importing": importing }))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!(e)))
}

pub(super) async fn get_skill(Path(name): Path<String>, Query(q): Query<SkillsQ>) -> ApiResult {
    if crate::local::user_skills::parse_selection(&name).is_none() {
        return Err(bad_request("invalid skill name"));
    }
    let github_enabled = if let Some(project_id) = q.project.as_deref() {
        Store::open()
            .ok()
            .and_then(|store| store.get_local_project(project_id).ok().flatten())
            .is_some_and(|project| project.github_enabled())
    } else {
        false
    };
    if let Some(content) = crate::local::skills::instructions(&name, false, github_enabled) {
        return Ok(Json(json!({ "name": name, "content": content })));
    }
    let skill_name = name.clone();
    let project_repo = q
        .project
        .as_deref()
        .and_then(|id| Store::open().ok()?.get_local_project(id).ok().flatten())
        .map(|project| project.repo_path);
    let content = tokio::task::spawn_blocking(move || {
        crate::local::user_skills::content(
            &skill_name,
            q.harness.as_deref(),
            project_repo.as_deref().map(std::path::Path::new),
        )
    })
    .await
    .map_err(|e| ApiError::from(anyhow!(e)))?
    .ok_or_else(|| not_found("skill"))?;
    Ok(Json(json!({ "name": name, "content": content })))
}

// --- user skills --------------------------------------------------------------

fn user_skill_json(s: &crate::local::user_skills::UserSkill) -> Value {
    json!({
        "name": s.name,
        "origin": s.origin,
        "bytes": s.bytes,
        "updatedAt": s.updated_at,
    })
}

/// Everything the Customize tab lists: uploads plus the skills mirrored from the
/// coding agents installed on this machine.
pub(super) async fn list_user_skills() -> ApiResult {
    tokio::task::spawn_blocking(|| {
        let importing = crate::local::user_skills::refresh_imports();
        let skills: Vec<Value> = crate::local::user_skills::list()
            .iter()
            .map(user_skill_json)
            .collect();
        Json(json!({ "skills": skills, "importing": importing }))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!(e)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UploadSkillReq {
    /// Original upload filename — its extension picks `.zip` vs single file.
    filename: String,
    /// The file bytes, base64 (same convention as chat attachments).
    content_base64: String,
}

pub(super) async fn upload_user_skill(Json(req): Json<UploadSkillReq>) -> ApiResult {
    blocking_api(move || {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(req.content_base64.trim())
            .map_err(|e| bad_request(format!("invalid file data: {e}")))?;

        let saved =
            crate::local::user_skills::save_upload(&req.filename, &bytes).map_err(bad_request)?;

        Ok(Json(json!({ "skill": user_skill_json(&saved) })))
    })
    .await
}

#[derive(Deserialize)]
pub(super) struct DeleteByNameQ {
    name: String,
}

pub(super) async fn delete_user_skill(Query(q): Query<DeleteByNameQ>) -> ApiResult {
    blocking_api(move || {
        crate::local::user_skills::delete(&q.name).map_err(bad_request)?;
        // 技能没了，绑定关系一并清掉，避免残留引用出现在生效范围里。
        Store::open()?
            .purge_skill_bindings(&q.name)
            .map_err(bad_request)?;
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AuthorSkillReq {
    description: String,
    instructions: String,
}

/// 页内修改：只重写 SKILL.md 的用途说明与正文，包里的其它文件保持原样。
pub(super) async fn update_user_skill(
    Path(name): Path<String>,
    Json(req): Json<AuthorSkillReq>,
) -> ApiResult {
    blocking_api(move || {
        let saved = crate::local::user_skills::update(&name, &req.description, &req.instructions)
            .map_err(bad_request)?;
        Ok(Json(json!({ "skill": user_skill_json(&saved) })))
    })
    .await
}

/// 下载技能包：`<name>/...` 的 zip，可直接分享，也能用「上传技能」原样导回。
pub(super) async fn download_user_skill(
    Path(name): Path<String>,
) -> std::result::Result<Response, ApiError> {
    let archive_name = name.clone();
    let bytes =
        tokio::task::spawn_blocking(move || crate::local::user_skills::archive(&archive_name))
            .await
            .map_err(|e| ApiError::from(anyhow!(e)))?
            .map_err(bad_request)?;
    let mut response = Response::new(axum::body::Body::from(bytes));
    let headers = response.headers_mut();
    headers.insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/zip"),
    );
    // 技能名是校验过的 slug，拼进响应头不会带引号或换行。
    headers.insert(
        header::CONTENT_DISPOSITION,
        header::HeaderValue::from_str(&format!("attachment; filename=\"{name}.zip\""))
            .unwrap_or_else(|_| header::HeaderValue::from_static("attachment")),
    );
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        header::HeaderValue::from_static("nosniff"),
    );
    Ok(response)
}

/// 技能绑定/解绑：`scopeKind` 为 `project`（研究项目）或 `agent`（自定义专家）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SkillBindingReq {
    scope_kind: String,
    scope_id: String,
    skill_name: String,
}

pub(super) async fn bind_skill(Json(req): Json<SkillBindingReq>) -> ApiResult {
    blocking_api(move || {
        let store = Store::open()?;
        ensure_binding_target_exists(&store, &req)?;
        store
            .bind_skill(&req.scope_kind, &req.scope_id, &req.skill_name)
            .map_err(bad_request)?;
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

pub(super) async fn unbind_skill(Json(req): Json<SkillBindingReq>) -> ApiResult {
    blocking_api(move || {
        Store::open()?
            .unbind_skill(&req.scope_kind, &req.scope_id, &req.skill_name)
            .map_err(bad_request)?;
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

/// 绑定目标必须真实存在：项目或自定义专家。技能本身的存在性由注入阶段兜底
/// （已删除的技能自然跳过），这里只挡住指错对象的绑定。
fn ensure_binding_target_exists(store: &Store, req: &SkillBindingReq) -> Result<()> {
    match req.scope_kind.as_str() {
        crate::store::skills::SCOPE_PROJECT => {
            if store.get_local_project(&req.scope_id)?.is_none() {
                return Err(anyhow!("未知项目: {}", req.scope_id));
            }
        }
        crate::store::skills::SCOPE_AGENT => {
            if store.workflow_agent(&req.scope_id)?.is_none() {
                return Err(anyhow!("未知自定义专家: {}", req.scope_id));
            }
        }
        other => return Err(anyhow!("未知的技能生效范围: {other}")),
    }
    Ok(())
}

/// 存量技能从“保留全局”改为按需绑定：之后只随绑定的项目/专家生效。
pub(super) async fn demote_legacy_skill(Path(name): Path<String>) -> ApiResult {
    blocking_api(move || {
        let demoted = Store::open()?
            .demote_legacy_global_skill(&name)
            .map_err(bad_request)?;
        if !demoted {
            return Err(not_found("legacy skill"));
        }
        Ok(Json(json!({ "ok": true })))
    })
    .await
}

fn latex_template_json(t: &crate::local::latex_templates::LatexTemplate) -> Value {
    json!({
        "name": t.name,
        "entry": t.entry,
        "supportFiles": t.support_files,
        "bytes": t.bytes,
        "updatedAt": t.updated_at,
    })
}

pub(super) async fn list_latex_templates() -> ApiResult {
    blocking_api(move || {
        let templates: Vec<Value> = crate::local::latex_templates::list()
            .iter()
            .map(latex_template_json)
            .collect();
        Ok(Json(json!({ "templates": templates })))
    })
    .await
}

pub(super) async fn upload_latex_template(Json(req): Json<UploadSkillReq>) -> ApiResult {
    blocking_api(move || {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(req.content_base64.trim())
            .map_err(|e| bad_request(format!("invalid file data: {e}")))?;
        let saved = crate::local::latex_templates::save_upload(&req.filename, &bytes)
            .map_err(bad_request)?;
        Ok(Json(json!({ "template": latex_template_json(&saved) })))
    })
    .await
}

pub(super) async fn delete_latex_template(Query(q): Query<DeleteByNameQ>) -> ApiResult {
    blocking_api(move || {
        crate::local::latex_templates::delete(&q.name).map_err(bad_request)?;
        Ok(Json(json!({ "ok": true })))
    })
    .await
}
