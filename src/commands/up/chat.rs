use super::*;

// --- chat --------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SessionsQuery {
    pub(super) project_id: Option<String>,
    /// `all` is the composer's `/resume` picker, which spans every project.
    /// Spelled out so a dropped `projectId` cannot silently widen the scope.
    pub(super) scope: Option<String>,
    pub(super) archived: Option<bool>,
    pub(super) before_updated_at: Option<i64>,
    pub(super) before_id: Option<String>,
}

pub(super) async fn list_chat_sessions(
    State(state): State<AppState>,
    Query(q): Query<SessionsQuery>,
) -> ApiResult {
    let sidebar = q.scope.as_deref() == Some("sidebar");
    let (sessions, next) = read_chat_sessions(q, Store::open).await?;
    // Sample live activity after the read, without holding its lock during IO.
    let busy: HashSet<_> = state.chat.busy_sessions().await.into_iter().collect();
    let sessions: Vec<Value> = sessions
        .iter()
        .map(|s| local::chat::session_json(s, busy.contains(&s.id)))
        .collect();
    Ok(Json(if sidebar {
        json!({ "sessions": sessions, "next": next })
    } else {
        json!({ "sessions": sessions })
    }))
}

pub(super) async fn read_chat_sessions(
    q: SessionsQuery,
    open: impl FnOnce() -> Result<Store> + Send + 'static,
) -> std::result::Result<(Vec<StoredChatSession>, Option<Value>), ApiError> {
    blocking_task(move || {
        let store = open()?;
        if q.scope.as_deref() == Some("sidebar") {
            let before = match (q.before_updated_at, q.before_id.as_deref()) {
                (Some(at), Some(id)) => Some((at, id)),
                (None, None) => None,
                _ => return Err(bad_request("both cursor fields are required")),
            };
            let mut sessions = store.list_sidebar_chat_sessions(q.archived, before)?;
            let has_more = sessions.len() > 50;
            sessions.truncate(50);
            let next = sessions
                .last()
                .filter(|_| has_more)
                .map(|session| json!({ "updatedAt": session.updated_at, "id": session.id }));
            return Ok((sessions, next));
        }
        let sessions = match (q.project_id.as_deref(), q.scope.as_deref()) {
            (Some(project_id), _) => store.list_chat_sessions_by_project(project_id)?,
            (None, Some("all")) => store.list_all_chat_sessions()?,
            (None, _) => return Err(bad_request("projectId or scope=all is required")),
        };
        Ok((sessions, None))
    })
    .await
    .map_err(ApiError::from)?
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateChatSessionReq {
    pub(super) project_id: String,
    pub(super) harness: Option<String>,
    pub(super) model: Option<String>,
    pub(super) service_tier: Option<String>,
    pub(super) permission_mode: Option<String>,
    #[serde(default)]
    pub(super) plan_mode: bool,
    pub(super) reasoning_level: Option<String>,
    pub(super) autonomy: Option<Autonomy>,
    pub(super) research: Option<research::NewResearch>,
}

pub(super) fn new_chat_settings(
    project_id: String,
    preferences: crate::store::StoredUiState,
    catalog: &Value,
) -> Result<CreateChatSessionReq> {
    let harnesses = catalog
        .get("harnesses")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("MobileSci could not load New Chat settings."))?;
    let saved = preferences.preferred_agent;
    let opencode_bundled_missing = harnesses.iter().any(|h| {
        h.get("id").and_then(Value::as_str) == Some("opencode")
            && h.get("bundled").and_then(Value::as_bool) == Some(true)
            && (h.get("installed").and_then(Value::as_bool) == Some(false)
                || h.get("installBroken").and_then(Value::as_bool) == Some(true))
    });
    let opencode_missing_with_gateway = harnesses.iter().any(|h| {
        h.get("id").and_then(Value::as_str) == Some("opencode")
            && h.get("installed").and_then(Value::as_bool) == Some(false)
            && h.get("authMethod").and_then(Value::as_str) == Some("gateway")
    });
    let selected = match saved.as_ref() {
        Some(saved) => harnesses
            .iter()
            .find(|h| h.get("id").and_then(Value::as_str) == Some(&saved.harness)),
        None => harnesses
            .iter()
            .find(|h| h.get("agentReady").and_then(Value::as_bool) == Some(true)),
    }
    .ok_or_else(|| {
        if opencode_bundled_missing {
            anyhow!("内置本地 AI 引擎组件缺失或异常，暂时无法启动对话。请重新运行安装包修复后重试。")
        } else if opencode_missing_with_gateway {
            anyhow!("已连接云端模型网关，但本地 AI 执行引擎尚未就绪，暂时无法启动对话。请点击界面中的「一键部署引擎」完成初始化后重试。")
        } else {
            anyhow!("Your New Chat agent is unavailable. Select an available agent in New Chat.")
        }
    })?;
    if selected.get("agentReady").and_then(Value::as_bool) != Some(true) {
        if opencode_bundled_missing {
            return Err(anyhow!(
                "内置本地 AI 引擎组件缺失或异常，暂时无法启动对话。请重新运行安装包修复后重试。"
            ));
        }
        if opencode_missing_with_gateway {
            return Err(anyhow!("已连接云端模型网关，但本地 AI 执行引擎尚未就绪，暂时无法启动对话。请点击界面中的「一键部署引擎」完成初始化后重试。"));
        }
        return Err(anyhow!(
            "Your New Chat agent is unavailable. Check its installation and sign-in in MobileSci."
        ));
    }
    let string = |value: Option<&Value>| value.and_then(Value::as_str).map(str::to_string);
    let harness = string(selected.get("id"));
    let models = selected.get("models").and_then(Value::as_array);
    let model = saved.as_ref().and_then(|s| s.model.clone()).or_else(|| {
        if saved.is_none() {
            string(models.and_then(|m| m.first()).and_then(|m| m.get("id")))
        } else {
            None
        }
    });
    let metadata = models.and_then(|models| {
        models
            .iter()
            .find(|m| m.get("id").and_then(Value::as_str) == model.as_deref())
    });
    let options = selected.get("options");
    let choices = metadata
        .and_then(|m| m.get("reasoningLevels"))
        .or_else(|| options.and_then(|o| o.get("reasoningLevels")))
        .and_then(Value::as_array);
    let has = |choices: Option<&Vec<Value>>, id: &str| {
        choices.is_some_and(|choices| {
            choices
                .iter()
                .any(|c| c.get("id").and_then(Value::as_str) == Some(id))
        })
    };
    let model_default = string(metadata.and_then(|m| m.get("defaultReasoningLevel")));
    let default_reasoning = model_default
        .filter(|id| has(choices, id))
        .or_else(|| has(choices, "default").then(|| "default".to_string()))
        .or_else(|| string(options.and_then(|o| o.get("defaultReasoningLevel"))))
        .or_else(|| string(choices.and_then(|c| c.first()).and_then(|c| c.get("id"))));
    let reasoning_level = if choices.is_none_or(Vec::is_empty) {
        Some("default".to_string())
    } else {
        saved
            .as_ref()
            .and_then(|s| s.reasoning_level.clone())
            .filter(|id| has(choices, id))
            .or(default_reasoning)
    };
    let tiers = metadata
        .and_then(|m| m.get("serviceTiers"))
        .and_then(Value::as_array);
    let service_tier = if harness.as_deref() == Some("codex") && tiers.is_some() {
        Some(
            saved
                .as_ref()
                .and_then(|s| s.service_tier.clone())
                .filter(|id| id == "default" || has(tiers, id))
                .unwrap_or_else(|| "default".to_string()),
        )
    } else {
        None
    };
    let permission_mode = match saved.as_ref() {
        Some(saved) => saved.permission_mode.clone(),
        None => string(options.and_then(|o| o.get("defaultPermissionMode"))),
    };
    Ok(CreateChatSessionReq {
        project_id,
        harness,
        model,
        service_tier,
        permission_mode,
        plan_mode: false,
        reasoning_level,
        autonomy: Some(preferences.preferred_autonomy.unwrap_or(Autonomy::Agentic)),
        research: None,
    })
}

pub(super) async fn get_chat_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    let session = blocking_task(move || {
        Store::open()?
            .get_chat_session(&id)?
            .ok_or_else(|| not_found("chat session"))
    })
    .await
    .map_err(ApiError::from)??;
    let busy = state.chat.is_busy(&session.id).await;
    Ok(Json(
        json!({ "session": local::chat::session_json(&session, busy) }),
    ))
}

pub(super) async fn create_chat_session(
    State(state): State<AppState>,
    Json(mut req): Json<CreateChatSessionReq>,
) -> ApiResult {
    reject_if_moving(&state)?;
    if req.project_id == local::projects::QUICK_CHAT_PROJECT_ID {
        let _creation_guard = state.project_creation_lock.lock().await;
        tokio::task::spawn_blocking(move || -> Result<()> {
            let store = Store::open()?;
            local::projects::ensure_quick_chat_project(&store)?;
            Ok(())
        })
        .await
        .map_err(|e| anyhow!("quick chat initialization failed: {e}"))??;
    }
    let _admission = state
        .project_lifecycle
        .admit(&req.project_id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    let store = Store::open()?;
    store
        .get_local_project(&req.project_id)?
        .ok_or_else(|| not_found("project"))?;
    if req.harness.is_none() {
        let preferences = store.ui_state()?;
        let catalog = harnesses_payload(
            &state,
            &HarnessQuery {
                refresh: None,
                retry: None,
                harness: None,
            },
        )
        .await;
        let research = req.research.take();
        let resolved =
            match new_chat_settings(req.project_id.clone(), preferences.clone(), &catalog) {
                Ok(resolved) => resolved,
                Err(_) => {
                    // Retry once with a live probe in case OpenCode was installed while the cache was warm.
                    let refreshed = harnesses_payload(
                        &state,
                        &HarnessQuery {
                            refresh: Some(1),
                            retry: None,
                            harness: None,
                        },
                    )
                    .await;
                    new_chat_settings(req.project_id, preferences, &refreshed)
                        .map_err(bad_request)?
                }
            };
        req = resolved;
        req.research = research;
    }
    let harness = req
        .harness
        .ok_or_else(|| bad_request("no agent selected"))?;
    if !local::harness::is_chat_harness(&harness) {
        return Err(bad_request(format!("unknown harness: {harness}")));
    }
    let nonempty = |s: Option<String>| s.filter(|v| !v.trim().is_empty());
    let permission_mode = nonempty(req.permission_mode);
    let service_tier = nonempty(req.service_tier);
    if permission_mode
        .as_deref()
        .is_some_and(|mode| local::harness::permission_mode_for(&harness, mode).is_none())
    {
        return Err(bad_request("invalid permission mode for selected harness"));
    }
    if service_tier
        .as_deref()
        .is_some_and(|tier| local::harness::service_tier_for(&harness, tier).is_none())
    {
        return Err(bad_request("invalid speed for selected harness"));
    }
    if req.plan_mode && !local::harness::supports_command_plan(&harness) {
        return Err(bad_request(
            "this harness activates Plan through permissions",
        ));
    }
    let session = StoredChatSession {
        id: format!("chat_{}", uuid::Uuid::new_v4()),
        project_id: req.project_id,
        harness,
        native_session_id: None,
        title: None,
        title_source: None,
        model: nonempty(req.model),
        service_tier,
        permission_mode,
        plan_mode: req.plan_mode,
        plan_reset_pending: false,
        reasoning_level: nonempty(req.reasoning_level),
        archived: false,
        context_usage_json: None,
        bootstrap_context: None,
        goal: None,
        autonomy: req.autonomy.map(|autonomy| autonomy.id().to_string()),
        active_leaf_id: None,
        parent_session_id: None,
        side_parent_session_id: None,
        side_parent_leaf_id: None,
        created_at: now_ms(),
        updated_at: now_ms(),
    };
    let tx = store.begin_immediate()?;
    store.create_chat_session(&session)?;
    if let Some(research) = req.research {
        store
            .research_create(&session.id, &research.mode, &research.objective)
            .map_err(bad_request)?;
        // 带着保存的工作流开新会话：首条消息发送时即绑定，绑定后该会话不能换绑。
        if let Some(draft_id) = research.workflow_draft_id.as_deref() {
            store
                .research_use_workflow(&session.id, draft_id, &research.objective)
                .map_err(bad_request)?;
        }
    }
    tx.commit().map_err(bad_request)?;
    // A bound workflow sets the session title inside the transaction; return
    // the persisted row so the sidebar shows it immediately instead of the
    // pre-title snapshot.
    let session = store.get_chat_session(&session.id)?.unwrap_or(session);
    state.chat.emit_session(Some(session.clone())).await;
    Ok(Json(
        json!({ "session": local::chat::session_json(&session, false) }),
    ))
}

/// Chats the user had in an agent's own CLI, for the composer's `/resume`
/// picker. Reading them walks the agent's store, so it stays off the executor.
pub(super) async fn list_native_chats() -> ApiResult {
    let chats = tokio::task::spawn_blocking(|| {
        let owned = Store::open()?.native_session_ids()?;
        Ok::<_, crate::error::Error>(local::native_chats::list(
            &owned,
            local::native_chats::LISTING_LIMIT,
        ))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("native chat scan failed: {e}")))??;
    let chats: Vec<Value> = chats
        .iter()
        .map(|chat| {
            json!({
                "harness": chat.harness,
                "nativeId": chat.native_id,
                "title": chat.title,
                "cwd": chat.cwd,
                "updatedAt": chat.updated_at,
            })
        })
        .collect();
    Ok(Json(json!({ "chats": chats })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ImportNativeChatReq {
    project_id: String,
    harness: String,
    native_id: String,
    title: Option<String>,
}

/// Adopt one of those chats: a session bound to the agent's own id, with the
/// transcript backfilled so it does not open blank. Turns continue in the
/// agent's real home, since that is where the id resolves.
pub(super) async fn import_native_chat(
    State(state): State<AppState>,
    Json(req): Json<ImportNativeChatReq>,
) -> ApiResult {
    reject_if_moving(&state)?;
    if !local::native_chats::is_importable(&req.harness) {
        return Err(bad_request("that agent's chats cannot be adopted"));
    }
    // As create does: a project whose delete is in flight takes no new sessions.
    let _admission = state
        .project_lifecycle
        .admit(&req.project_id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    let session = tokio::task::spawn_blocking(move || {
        local::chat::import_native_chat(
            &Store::open()?,
            &req.project_id,
            &req.harness,
            &req.native_id,
            req.title,
        )
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("import failed: {e}")))??;
    let session = state
        .chat
        .emit_session(Some(session))
        .await
        .ok_or_else(|| not_found("chat session"))?;
    Ok(Json(
        json!({ "session": local::chat::session_json(&session, false) }),
    ))
}

pub(super) async fn open_side_chat(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    reject_if_moving(&state)?;
    let parent = Store::open()?
        .get_chat_session(&id)?
        .ok_or_else(|| not_found("chat session"))?;
    if parent.side_parent_session_id.is_some() {
        return Err(bad_request("a side chat cannot open its own side chat"));
    }
    let _admission = state
        .project_lifecycle
        .admit(&parent.project_id)
        .ok_or_else(|| bad_request("project deletion is in progress"))?;
    let session = state.chat.open_side_chat(&parent).await?;
    Ok(Json(
        json!({ "session": local::chat::session_json(&session, false) }),
    ))
}

pub(super) async fn delete_chat_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    reject_if_moving(&state)?;
    state.chat.delete_session(&id).await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UpdateChatSessionReq {
    archived: Option<bool>,
    title: Option<String>,
    plan_mode: Option<bool>,
    permission_mode: Option<String>,
    /// Present-and-null clears the goal, which is why it is doubly wrapped.
    #[serde(default, deserialize_with = "present_nullable_string")]
    goal: Option<Option<String>>,
    autonomy: Option<Autonomy>,
}

pub(super) async fn update_chat_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<UpdateChatSessionReq>,
) -> ApiResult {
    reject_if_moving(&state)?;
    let session = if let Some(title) = req.title {
        let title = title.trim();
        if title.is_empty() {
            return Err(bad_request("title cannot be empty"));
        }
        state
            .chat
            .set_title(&id, title)
            .await?
            .ok_or_else(|| not_found("chat session"))?
    } else if let Some(archived) = req.archived {
        state
            .chat
            .set_archived(&id, archived)
            .await?
            .ok_or_else(|| not_found("chat session"))?
    } else if let Some(plan_mode) = req.plan_mode {
        state
            .chat
            .set_plan_mode(&id, plan_mode)
            .await?
            .ok_or_else(|| not_found("chat session"))?
    } else if let Some(goal) = req.goal {
        let goal = goal
            .map(|goal| goal.trim().to_string())
            .filter(|goal| !goal.is_empty());
        state
            .chat
            .set_goal(&id, goal.as_deref())
            .await?
            .ok_or_else(|| not_found("chat session"))?
    } else if let Some(permission_mode) = req.permission_mode {
        state
            .chat
            .set_permission_mode(&id, &permission_mode)
            .await?
            .ok_or_else(|| not_found("chat session"))?
    } else if let Some(autonomy) = req.autonomy {
        state
            .chat
            .set_autonomy(&id, autonomy)
            .await?
            .ok_or_else(|| not_found("chat session"))?
    } else {
        return Err(bad_request("nothing to update"));
    };
    let busy = state.chat.is_busy(&id).await;
    Ok(Json(
        json!({ "session": local::chat::session_json(&session, busy) }),
    ))
}

pub(super) async fn chat_messages(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    blocking_api(move || {
        // Messages first: a turn writing between these two reads
        // can only leave the leaf *ahead* of the list, which the client falls back on
        // safely — the other order hides a reply that is already in the list.
        let store = Store::open()?;
        let messages = local::chat::list_messages_with_store(&store, &id)?;
        let session = store
            .get_chat_session(&id)?
            .ok_or_else(|| not_found("chat session"))?;
        // The host restores its durable queue at startup; return the live snapshot
        // so dispatch progress and cancellation are reflected immediately.
        let queued = state.chat.queued_items(&id);
        Ok(Json(json!({
            "messages": messages,
            "queued": queued,
            "activeLeafId": session.active_leaf_id,
        })))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SendChatReq {
    text: String,
    client_turn_id: Option<String>,
    #[serde(default, deserialize_with = "present_nullable_string")]
    pub(super) model: Option<Option<String>>,
    service_tier: Option<String>,
    permission_mode: Option<String>,
    plan_mode: Option<bool>,
    reasoning_level: Option<String>,
    #[serde(default)]
    images: Vec<local::chat::ImageAttachment>,
    #[serde(default)]
    annotations: Vec<local::chat::TextAnnotation>,
    /// `"steer"` hands the message to a turn already running; omitted (an
    /// older client) keeps the parked-queue path.
    mode: Option<SendMode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum SendMode {
    Steer,
}

#[derive(Deserialize)]
pub(super) struct ShellCommandReq {
    command: String,
}

/// Runs a composer `!` command where the agent works and records it as a
/// user-side message. Refused while a turn runs: a message landing mid-stream
/// would sit between the turn's own messages and never reach the agent. (A
/// turn started during the command itself is not caught; the card still shows.)
pub(super) async fn run_shell_command(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<ShellCommandReq>,
) -> ApiResult {
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    let command = req.command.trim().to_string();
    if command.is_empty() {
        return Err(bad_request("command is required"));
    }
    if state.chat.is_busy(&id).await {
        return Err(ApiError(StatusCode::CONFLICT, "session is busy".into()));
    }
    let session_id = id.clone();
    let root = tokio::task::spawn_blocking(move || {
        let store = Store::open()?;
        let session = store
            .get_chat_session(&session_id)?
            .ok_or_else(|| not_found("chat session"))?;
        let project = store
            .get_local_project(&session.project_id)?
            .ok_or_else(|| not_found("project"))?;
        session_checkout_root(&store, &project, &session.id)
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("shell task failed: {e}")))??;
    let message = state
        .chat
        .run_shell_command(&id, command, root)
        .await
        .map_err(ApiError::from)?;
    Ok(Json(json!({ "message": message })))
}

pub(super) async fn compact_chat_session(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    if state.chat.is_busy(&id).await {
        return Err(ApiError(StatusCode::CONFLICT, "session is busy".into()));
    }
    let probe = id.clone();
    tokio::task::spawn_blocking(move || {
        Store::open()?
            .get_chat_session(&probe)?
            .ok_or_else(|| not_found("chat session"))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("compact task failed: {e}")))??;
    let message = state
        .chat
        .compact_session(&id)
        .await
        .map_err(ApiError::from)?;
    Ok(Json(json!({ "message": message })))
}

pub(super) async fn chat_submission(Path((id, client_id)): Path<(String, String)>) -> ApiResult {
    blocking_api(move || {
        if client_id.is_empty() || client_id.len() > 256 {
            return Err(bad_request("invalid client turn id"));
        }
        let store = Store::open()?;
        let session = store
            .get_chat_session(&id)?
            .ok_or_else(|| not_found("chat session"))?;
        store
            .get_local_project(&session.project_id)?
            .ok_or_else(|| not_found("project"))?;
        let submission = store
            .chat_submission_by_client_id(&id, &client_id)?
            .map(|(kind, receipt_id)| json!({"kind": kind, "id": receipt_id}));
        Ok(Json(
            json!({"sessionId": id, "clientTurnId": client_id, "submission": submission}),
        ))
    })
    .await
}

pub(super) async fn send_chat_message(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<SendChatReq>,
) -> ApiResult {
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    let store = Store::open()?;
    let session = store
        .get_chat_session(&id)?
        .ok_or_else(|| not_found("chat session"))?;
    let project = store
        .get_local_project(&session.project_id)?
        .ok_or_else(|| not_found("project"))?;
    let harness = session.harness;
    let slash_skills = local::chat::builtin_slash_skill_names(&project, &req.text);
    let text = req.text.trim().to_string();
    let annotations = req
        .annotations
        .into_iter()
        .filter(|annotation| !annotation.text.trim().is_empty())
        .collect::<Vec<_>>();
    if text.is_empty() && req.images.is_empty() && annotations.is_empty() {
        return Err(bad_request("text is required"));
    }
    let overrides = local::chat::TurnOverrides {
        clear_model: req.model == Some(None),
        model: req.model.flatten(),
        service_tier: req.service_tier,
        permission_mode: req.permission_mode,
        permission_revision: None,
        plan_mode: req.plan_mode,
        plan_revision: None,
        reasoning_level: req.reasoning_level,
    };
    // The turn runs in the background; progress streams over /api/events.
    let (response, capture_message) = if matches!(req.mode, Some(SendMode::Steer)) {
        let result = state
            .chat
            .steer_message(
                &id,
                text,
                overrides,
                req.images,
                annotations,
                req.client_turn_id,
            )
            .await
            .map_err(|error| {
                if local::chat::is_client_turn_conflict(&error) {
                    ApiError(StatusCode::CONFLICT, error.to_string())
                } else {
                    bad_request(error)
                }
            })?;
        match result {
            Some(turn) => {
                let capture = !turn.existing;
                (json!({ "ok": true, "turn": turn }), capture)
            }
            None => (json!({ "ok": true, "steered": true }), true),
        }
    } else {
        let result = state
            .chat
            .send_message(
                &id,
                text,
                overrides,
                req.images,
                annotations,
                req.client_turn_id,
            )
            .await
            .map_err(|error| {
                if local::chat::is_client_turn_conflict(&error) {
                    ApiError(StatusCode::CONFLICT, error.to_string())
                } else {
                    bad_request(error)
                }
            })?;
        let capture = !result.existing;
        (json!({ "ok": true, "turn": result }), capture)
    };
    if capture_message {
        crate::telemetry::capture_chat_message_sent(&harness);
        for skill in slash_skills {
            crate::telemetry::capture_skill_invoked(skill, "slash", Some(&harness));
        }
    }
    Ok(Json(response))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RecoverChatReq {
    action: String,
    #[serde(default, deserialize_with = "present_nullable_string")]
    model: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_nullable_string")]
    service_tier: Option<Option<String>>,
    #[serde(default, deserialize_with = "present_nullable_string")]
    permission_mode: Option<Option<String>>,
    plan_mode: Option<bool>,
    #[serde(default, deserialize_with = "present_nullable_string")]
    reasoning_level: Option<Option<String>>,
}

fn present_nullable_string<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<String>::deserialize(deserializer).map(Some)
}

pub(super) async fn recover_chat_turn(
    State(state): State<AppState>,
    Path((id, turn_id)): Path<(String, String)>,
    Json(req): Json<RecoverChatReq>,
) -> ApiResult {
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    let latest = Store::open()
        .and_then(|store| store.latest_chat_turn(&id))
        .map_err(|error| ApiError(StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    if latest.is_some_and(|turn| turn.id != turn_id) {
        return Err(ApiError(
            StatusCode::CONFLICT,
            "A later message replaced this turn.".into(),
        ));
    }
    let result = state
        .chat
        .recover_turn(
            &id,
            &turn_id,
            &req.action,
            local::chat::RecoveryOverrides {
                model: req.model,
                service_tier: req.service_tier,
                permission_mode: req.permission_mode,
                plan_mode: req.plan_mode,
                reasoning_level: req.reasoning_level,
            },
        )
        .await
        .map_err(|error| ApiError(StatusCode::CONFLICT, error.to_string()))?;
    Ok(Json(json!({ "ok": true, "turn": result })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ForkChatReq {
    /// The message being re-sampled: an assistant reply to retry, or a user
    /// message to re-ask with `text`.
    message_id: String,
    /// Edited prompt. Absent re-sends the original message unchanged.
    text: Option<String>,
}

pub(super) async fn fork_chat_turn(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<ForkChatReq>,
) -> ApiResult {
    reject_if_stopping(&state)?;
    reject_if_moving(&state)?;
    let edit_text = match req.text {
        Some(text) if !text.trim().is_empty() => Some(text),
        Some(_) => return Err(bad_request("text is required")),
        None => None,
    };
    let invocation = if let Some(text) = edit_text.as_deref() {
        let store = Store::open()?;
        let session = store
            .get_chat_session(&id)?
            .ok_or_else(|| not_found("chat session"))?;
        let project = store
            .get_local_project(&session.project_id)?
            .ok_or_else(|| not_found("project"))?;
        let skills = local::chat::builtin_slash_skill_names(&project, text);
        Some((session.harness, skills))
    } else {
        None
    };
    let kind = edit_text
        .map(local::chat::ForkKind::Edit)
        .unwrap_or(local::chat::ForkKind::Retry);
    // A fork re-samples under the session's current settings, so it takes no
    // overrides — the turn runs in the background and streams over /api/events.
    let started = state
        .chat
        .fork_turn(&id, &req.message_id, kind)
        .await
        .map_err(bad_request)?;
    if started {
        if let Some((harness, skills)) = invocation {
            crate::telemetry::capture_chat_message_sent(&harness);
            for skill in skills {
                crate::telemetry::capture_skill_invoked(skill, "slash", Some(&harness));
            }
        }
    }
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SelectBranchReq {
    /// The fork to show. Its whole branch comes with it.
    leaf_id: String,
}

pub(super) async fn select_chat_branch(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<SelectBranchReq>,
) -> ApiResult {
    reject_if_moving(&state)?;
    state
        .chat
        .select_branch(&id, &req.leaf_id)
        .await
        .map_err(bad_request)?;
    Ok(Json(json!({ "ok": true })))
}

/// Raw bytes of a chat attachment (image or PDF), by bare file name.
pub(super) async fn chat_attachment(
    Path(name): Path<String>,
    method: Method,
    headers: HeaderMap,
) -> std::result::Result<Response, ApiError> {
    // Names are server-minted (att-<uuid>__<name>.<ext>); anything else is rejected.
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
        || name.contains("..")
    {
        return Err(bad_request("invalid attachment name"));
    }
    let (type_path, file) = tokio::task::spawn_blocking(move || {
        let path = local::chat::attachments_dir()?.join(&name);
        let file = std::fs::File::open(&path).map_err(|_| not_found("attachment"))?;
        let metadata = file.metadata().map_err(|_| not_found("attachment"))?;
        if !metadata.is_file() {
            return Err(not_found("attachment"));
        }
        let resolved = crate::paths::canonicalize(&path).map_err(|_| not_found("attachment"))?;
        Ok((resolved.to_string_lossy().into_owned(), file))
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("attachment task failed: {e}")))??;
    crate::commands::file_serve::disk_response(
        &type_path,
        file,
        local::files::presentation_for_path(&type_path),
        &method,
        &headers,
        "max-age=31536000, immutable",
    )
    .await
    .map_err(ApiError::from)
}

pub(super) async fn interrupt_chat(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult {
    state.chat.interrupt_by_user(&id).await?;
    Ok(Json(json!({ "ok": true })))
}

/// Cancel one message parked behind a running turn (the ✕ on a queued chip).
pub(super) async fn cancel_queued_chat(
    State(state): State<AppState>,
    Path((id, item_id)): Path<(String, String)>,
) -> ApiResult {
    blocking_api(move || {
        let removed = state.chat.cancel_queued(&id, &item_id)?;
        Ok(Json(json!({ "ok": true, "removed": removed })))
    })
    .await
}

/// Retry one queued message after its safe delivery budget was exhausted.
pub(super) async fn retry_queued_chat(
    State(state): State<AppState>,
    Path((id, item_id)): Path<(String, String)>,
) -> ApiResult {
    blocking_api(move || {
        reject_if_stopping(&state)?;
        reject_if_moving(&state)?;
        let retried = state.chat.retry_queued(&id, &item_id)?;
        if !retried {
            return Err(ApiError(
                StatusCode::CONFLICT,
                "queued message is no longer available for retry".into(),
            ));
        }
        Ok(Json(json!({ "ok": true, "retried": retried })))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct RespondReq {
    prompt_id: String,
    #[serde(default = "default_true")]
    approve: bool,
    #[serde(default)]
    resume_mode: Option<String>,
    #[serde(default)]
    answers: Vec<String>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    annotations: Vec<local::chat::TextAnnotation>,
}

fn default_true() -> bool {
    true
}

/// Answer an interactive prompt (plan / permission / question) on a session.
pub(super) async fn respond_chat(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<RespondReq>,
) -> ApiResult {
    reject_if_stopping(&state)?;
    state
        .chat
        .respond(local::chat::PromptAnswer {
            session_id: id,
            prompt_id: req.prompt_id,
            approve: req.approve,
            resume_mode: req.resume_mode,
            answers: req.answers,
            note: req.note,
            annotations: req
                .annotations
                .into_iter()
                .filter(|annotation| !annotation.text.trim().is_empty())
                .collect(),
        })
        .await
        .map_err(bad_request)?;
    Ok(Json(json!({ "ok": true })))
}

/// The `orx mcp-gate` bridge relaying one blocked tool call from a plan-mode
/// claude turn. The response body is the permission decision verbatim
/// (`{"behavior":"allow",…}` / `{"behavior":"deny",…}`) — the bridge
/// stringifies it into the MCP tool result unchanged. Deliberately long-held:
/// it returns when the user answers the card (or policy/timeout decides).
pub(super) async fn bridge_permission(
    State(state): State<AppState>,
    Json(req): Json<BridgePermissionReq>,
) -> ApiResult {
    let decision = state
        .chat
        .request_permission(&req.session_id, &req.token, &req.tool_name, req.tool_input)
        .await
        .map_err(bad_request)?;
    Ok(Json(serde_json::to_value(decision).map_err(bad_request)?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct BridgePermissionReq {
    session_id: String,
    token: String,
    tool_name: String,
    #[serde(default)]
    tool_input: Value,
}
