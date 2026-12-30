use std::time::Instant;

use tokio_util::sync::CancellationToken;

use super::*;
use crate::workflow::{AgentDefinition, AgentInput, WorkflowDraftInput};

/// 生成中的正文快照节流间隔：足够让画布逐步长出节点，又不至于塞满事件总线。
const DELTA_INTERVAL: std::time::Duration = std::time::Duration::from_millis(150);
/// 思考尾段的节流间隔与长度：只是让等待有动静，不搬运整段思维链。
const REASONING_INTERVAL: std::time::Duration = std::time::Duration::from_millis(250);
const REASONING_TAIL_CHARS: usize = 160;

/// 随 handler future 一起丢弃：客户端断开时取消还在跑的生成。
struct CancelOnDrop(CancellationToken);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

fn agent_json(
    agent: &AgentDefinition,
    built_in: bool,
    mcp_ids: &[String],
    skill_names: &[String],
) -> Value {
    json!({
        "id": agent.id,
        "name": agent.name,
        "description": agent.description,
        "icon": agent.icon,
        "prompt": agent.prompt,
        "mcpServers": mcp_ids,
        "userSkills": skill_names,
        "builtIn": built_in,
        "createdAt": agent.created_at,
        "updatedAt": agent.updated_at,
    })
}

/// 挂载技能的存在性校验：与 MCP 一致，在 API/CLI 入口做，store 只负责持久化。
fn validate_user_skill_refs(
    skill_names: &[String],
    locale: crate::locale::Locale,
) -> crate::error::Result<()> {
    let uploaded = crate::local::user_skills::list_uploaded();
    for name in skill_names {
        if !uploaded.iter().any(|skill| &skill.name == name) {
            return Err(if locale == crate::locale::Locale::ZhCn {
                crate::error::anyhow!("未知技能: {name}")
            } else {
                crate::error::anyhow!("Unknown skill: {name}")
            });
        }
    }
    Ok(())
}

#[cfg(test)]
fn built_in_agents() -> Vec<Value> {
    built_in_agents_for_locale(crate::locale::Locale::effective_local())
}

fn built_in_agents_for_locale(locale: crate::locale::Locale) -> Vec<Value> {
    let is_zh = locale == crate::locale::Locale::ZhCn;
    let skills = crate::local::agent_skills::skills(crate::local::agent_skills::SkillSet::Local)
        .into_iter()
        .map(|skill| json!({"name":skill.name,"description":skill.description}))
        .collect::<Vec<_>>();
    let tool_permissions = if is_zh {
        json!([
            "实际工具权限由主会话和 Agent 引擎决定，不设置角色独立白名单",
            "禁止自行派生其他专家",
            "实验必须通过受管的 orx exp run，不得用 Bash 直接启动训练或评测",
            "不得自行批准 G1–G4",
        ])
    } else {
        json!([
            "Actual tool permissions are governed by the main session and execution engine",
            "Never spawn other experts yourself",
            "Experiments must run through managed orx exp run, never directly in a shell",
            "Never approve G1–G4 yourself",
        ])
    };
    crate::local::research::roles_for_locale(locale)
        .iter()
        .map(|(id, prompt)| {
            let (name, description) = crate::local::research::role_brief(id, prompt);
            // 内置角色的提示词由核心调优维护，不在 API 结果中下发；派发侧经 role_for_store 内部解析。
            json!({
                "id": id,
                "name": name,
                "description": description,
                "icon": "",
                "mcpServers": [],
                "userSkills": [],
                "toolPermissions": tool_permissions.clone(),
                "skills": skills.clone(),
                "version": 0,
                "builtIn": true,
                "createdAt": 0,
                "updatedAt": 0,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_in_agents_expose_role_configuration() {
        let agents = built_in_agents();
        let skill_count =
            crate::local::agent_skills::skills(crate::local::agent_skills::SkillSet::Local).len();
        assert_eq!(agents.len(), crate::local::research::ROLES.len());
        for (agent, (id, _)) in agents.iter().zip(crate::local::research::ROLES) {
            // 内置角色的提示词是核心调优内容，API 结果不得携带。
            assert!(
                agent.get("prompt").is_none(),
                "内置角色 {id} 不应下发 prompt"
            );
            assert_ne!(agent["description"], agent["name"]);
            assert_eq!(agent["skills"].as_array().map(Vec::len), Some(skill_count));
            // 内置角色不挂 MCP 服务：挂载是自定义专家的能力。
            assert_eq!(agent["mcpServers"].as_array().map(Vec::len), Some(0));
            // 内置角色同样不挂用户技能。
            assert_eq!(agent["userSkills"].as_array().map(Vec::len), Some(0));
            assert!(agent["toolPermissions"]
                .as_array()
                .is_some_and(|permissions| !permissions.is_empty()));
        }
    }
}

pub(super) async fn agents(headers: HeaderMap) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    blocking_api(move || {
        let store = Store::open()?;
        let mut agents = built_in_agents_for_locale(locale);
        let attachments = store.list_workflow_agent_mcps()?;
        let skill_attachments = store.list_skill_bindings()?;
        for agent in store.list_workflow_agents()? {
            let mcps: Vec<String> = attachments
                .iter()
                .filter(|(id, _)| id == &agent.id)
                .map(|(_, mcp_id)| mcp_id.clone())
                .collect();
            let skills: Vec<String> = skill_attachments
                .iter()
                .filter(|(kind, id, _)| {
                    kind == crate::store::skills::SCOPE_AGENT && id == &agent.id
                })
                .map(|(_, _, name)| name.clone())
                .collect();
            agents.push(agent_json(&agent, false, &mcps, &skills));
        }
        Ok(Json(json!({"agents":agents})))
    })
    .await
}

pub(super) async fn create_agent(headers: HeaderMap, Json(input): Json<AgentInput>) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    blocking_api(move || {
        crate::local::mcp_registry::validate_mcp_refs(&input.mcp_servers).map_err(bad_request)?;
        validate_user_skill_refs(&input.user_skills, locale).map_err(bad_request)?;
        let store = Store::open()?;
        let agent = store.create_workflow_agent(input).map_err(bad_request)?;
        let mcps = store.workflow_agent_mcp_ids(&agent.id)?;
        let skills =
            store.skill_bindings_for_scope(crate::store::skills::SCOPE_AGENT, &agent.id)?;
        Ok(Json(
            json!({"agent":agent_json(&agent,false,&mcps,&skills)}),
        ))
    })
    .await
}

pub(super) async fn update_agent(
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(input): Json<AgentInput>,
) -> ApiResult {
    let locale = crate::locale::Locale::from_headers(&headers);
    blocking_api(move || {
        crate::local::mcp_registry::validate_mcp_refs(&input.mcp_servers).map_err(bad_request)?;
        validate_user_skill_refs(&input.user_skills, locale).map_err(bad_request)?;
        let store = Store::open()?;
        let agent = store
            .update_workflow_agent(&id, input)
            .map_err(bad_request)?;
        let mcps = store.workflow_agent_mcp_ids(&agent.id)?;
        let skills =
            store.skill_bindings_for_scope(crate::store::skills::SCOPE_AGENT, &agent.id)?;
        Ok(Json(
            json!({"agent":agent_json(&agent,false,&mcps,&skills)}),
        ))
    })
    .await
}

pub(super) async fn delete_agent(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        if !Store::open()?.delete_workflow_agent(&id)? {
            return Err(not_found("custom agent"));
        }
        Ok(Json(json!({"ok":true})))
    })
    .await
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DraftGenerationRequest {
    pub intent: String,
    #[serde(default)]
    pub locale: String,
    /// 前端生成的请求标识：阶段事件原样回传，多标签页只推进自己的过程清单。
    #[serde(default)]
    pub request_id: String,
    /// 科学工具算子目录（id/名称/一句话说明），前端随请求带入；只有建专家
    /// 草稿用它，排流程草稿忽略。模型只从中挑 id，调用说明由前端按目录补写。
    #[serde(default)]
    pub operators: Vec<OperatorSeed>,
}

/// 请求里的算子条目：与前端 catalog.json 的字段同名（id/name/summary）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct OperatorSeed {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub summary: String,
}

/// 一句话生成自定义 Agent 草稿：一次 headless 模型调用（最长 420s），
/// 产出直接可进创建接口的 AgentInput；引用只来自本机库存，内置提示词不出库。
/// 等待期借 `/api/events` 广播 `agentDraft.progress` 阶段事件（datadir.move 同款
/// 管道），前端右侧按真实动作推进过程清单。
pub(super) async fn generate_agent_draft(
    headers: HeaderMap,
    State(state): State<AppState>,
    Json(req): Json<DraftGenerationRequest>,
) -> ApiResult {
    let header_locale = crate::locale::Locale::from_headers(&headers);
    let request_id = req.request_id.trim().to_string();
    // 算子目录随请求带入：清单由前端持有（ui/public 静态文件），服务端不另存。
    let operators = req
        .operators
        .iter()
        .map(|op| local::draft_support::Pick {
            key: op.id.trim().to_string(),
            name: op.name.clone(),
            description: op.summary.clone(),
        })
        .filter(|op| !op.key.is_empty())
        .collect::<Vec<_>>();
    let (intent, locale) = draft_intent(req, header_locale)?;
    let inv_locale = crate::locale::Locale::from_tag(&locale).unwrap_or(header_locale);
    let chat = state.chat.clone();
    // progress 与正文快照闭包各自克隆一份 chat/request_id，谁也不把原值 move 走。
    let progress = {
        let (chat, request_id) = (chat.clone(), request_id.clone());
        move |stage: local::agent_draft::DraftStage| {
            chat.emit_event(
                "agentDraft.progress",
                json!({ "requestId": request_id, "stage": stage.as_str() }),
            );
        }
    };
    let inventories = tokio::task::spawn_blocking(move || {
        local::agent_draft::inventories_for_locale(&Store::open()?, inv_locale)
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("agent draft task failed: {e}")))?
    .map_err(ApiError::from)?;
    let mut inventories = inventories;
    inventories.operators = operators;
    progress(local::agent_draft::DraftStage::Inventory);
    // 和排流程一样走流式路径：客户端断开即取消，首个完整草稿一闭合就收尾。
    // 正文快照照抄排流程那套：~150ms 节流的全文快照，前端增量解析成「填单」动画。
    let cancel = CancellationToken::new();
    let _cancel_guard = CancelOnDrop(cancel.clone());
    let sink = local::harness::OneShotSink {
        on_text: std::sync::Arc::new({
            let (chat, request_id) = (chat.clone(), request_id.clone());
            let last = std::sync::Arc::new(std::sync::Mutex::new(None::<Instant>));
            move |text: &str| {
                let mut last = last.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if !text.is_empty() && last.is_some_and(|at| at.elapsed() < DELTA_INTERVAL) {
                    return;
                }
                *last = Some(Instant::now());
                chat.emit_event(
                    "agentDraft.delta",
                    json!({ "requestId": request_id, "text": text }),
                );
            }
        }),
        on_reasoning: None,
        done_when: Some(std::sync::Arc::new(local::agent_draft::reply_complete)),
        cancel: Some(cancel.clone()),
    };
    let draft = local::agent_draft::generate(&intent, &locale, &inventories, progress, sink)
        .await
        .map_err(ApiError::from)?;
    let agent = draft.agent;
    Ok(Json(json!({
        "agent": {
            "name": agent.name,
            "description": agent.description,
            "icon": agent.icon,
            "prompt": agent.prompt,
            "mcpServers": agent.mcp_servers,
            "userSkills": agent.user_skills,
        },
        // 模型按需挑中的算子 id（已对目录过滤）：前端据此拼准确的拉取运行说明。
        "operators": draft.operators,
    })))
}

/// 一句话生成整张工作流草稿：同样一次 headless 模型调用；产出只含 agent 任务，
/// 已消毒为可通过结构校验的 DAG，坐标由前端按依赖分层补齐。等待期按真实节点
/// 广播 `workflowDraft.progress`，前端和 AI 建专家一样有过程清单。
pub(super) async fn generate_workflow_draft(
    headers: HeaderMap,
    State(state): State<AppState>,
    Json(req): Json<DraftGenerationRequest>,
) -> ApiResult {
    let header_locale = crate::locale::Locale::from_headers(&headers);
    let request_id = req.request_id.trim().to_string();
    let (intent, locale) = draft_intent(req, header_locale)?;
    let inv_locale = crate::locale::Locale::from_tag(&locale).unwrap_or(header_locale);
    let chat = state.chat.clone();
    let progress = {
        let (chat, request_id) = (chat.clone(), request_id.clone());
        move |stage: local::draft_support::DraftStage| {
            chat.emit_event(
                "workflowDraft.progress",
                json!({ "requestId": request_id, "stage": stage.as_str() }),
            );
        }
    };
    // 客户端断开时 handler future 被丢弃，guard 随即取消生成；否则一次 420s 的
    // 模型调用会在后台白跑。
    let cancel = CancellationToken::new();
    let _cancel_guard = CancelOnDrop(cancel.clone());
    let sink = local::harness::OneShotSink {
        on_text: std::sync::Arc::new({
            let (chat, request_id) = (chat.clone(), request_id.clone());
            // 正文快照按 ~150ms 节流：事件总线只有 16 个槽位，逐 token 发会丢事件。
            let last = std::sync::Arc::new(std::sync::Mutex::new(None::<Instant>));
            // 正文一开始就清掉思考行；只清一次，别跟着每个快照重发空串。
            let cleared = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            move |text: &str| {
                if !cleared.swap(true, std::sync::atomic::Ordering::Relaxed) {
                    chat.emit_event(
                        "workflowDraft.reasoning",
                        json!({ "requestId": request_id, "text": "" }),
                    );
                }
                let mut last = last.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                // 空快照是「上一稿作废、换档重来」的信号：它紧跟在上一稿末尾发出，
                // 不能被节流吞掉，否则作废的那稿会一直挂在画布上。
                if !text.is_empty() && last.is_some_and(|at| at.elapsed() < DELTA_INTERVAL) {
                    return;
                }
                *last = Some(Instant::now());
                chat.emit_event(
                    "workflowDraft.delta",
                    json!({ "requestId": request_id, "text": text }),
                );
            }
        }),
        on_reasoning: Some(std::sync::Arc::new({
            let (chat, request_id) = (chat.clone(), request_id.clone());
            // 只发尾部片段：前端展示的是最新一小段，整段思维链不进事件总线。
            let last = std::sync::Arc::new(std::sync::Mutex::new(None::<Instant>));
            move |text: &str| {
                let mut last = last.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                if last.is_some_and(|at| at.elapsed() < REASONING_INTERVAL) {
                    return;
                }
                *last = Some(Instant::now());
                chat.emit_event(
                    "workflowDraft.reasoning",
                    json!({
                        "requestId": request_id,
                        "text": local::draft_support::reasoning_tail(text, REASONING_TAIL_CHARS),
                    }),
                );
            }
        })),
        // 首个完整草稿一闭合就收尾：模型之后的说明或重复输出不进成稿，不必等。
        done_when: Some(std::sync::Arc::new(local::workflow_draft::reply_complete)),
        cancel: Some(cancel.clone()),
    };
    let agents = tokio::task::spawn_blocking(move || {
        local::workflow_draft::agent_inventory_for_locale(&Store::open()?, inv_locale)
    })
    .await
    .map_err(|e| ApiError::from(anyhow!("workflow draft task failed: {e}")))?
    .map_err(ApiError::from)?;
    progress(local::draft_support::DraftStage::Inventory);
    let draft = local::workflow_draft::generate(&intent, &locale, &agents, progress, Some(sink))
        .await
        .map_err(ApiError::from)?;
    Ok(Json(json!({
        "draft": {
            "name": draft.name,
            "objective": "",
            "summary": "",
            "workflow": "custom",
            "tasks": draft.tasks,
        }
    })))
}

/// 分流节点判断标准的 AI 润色：一次 headless 模型调用（最长 120s），只回一段文字；
/// 分支、走向和落不落稿都留在编辑器里。客户端断开即取消，不让模型调用在后台白跑。
pub(super) async fn polish_route_criteria(
    headers: HeaderMap,
    Json(req): Json<local::route_criteria::PolishRequest>,
) -> ApiResult {
    let locale = if req.locale.trim().is_empty() {
        crate::locale::Locale::from_headers(&headers)
            .as_tag()
            .to_string()
    } else {
        req.locale.trim().to_string()
    };
    let req = local::route_criteria::PolishRequest { locale, ..req };
    let cancel = CancellationToken::new();
    let _cancel_guard = CancelOnDrop(cancel.clone());
    let sink = local::harness::OneShotSink {
        on_text: std::sync::Arc::new(|_| {}),
        on_reasoning: None,
        done_when: None,
        cancel: Some(cancel.clone()),
    };
    let criteria = local::route_criteria::polish(&req, sink)
        .await
        .map_err(ApiError::from)?;
    Ok(Json(json!({ "criteria": criteria })))
}

fn draft_intent(
    req: DraftGenerationRequest,
    header_locale: crate::locale::Locale,
) -> std::result::Result<(String, String), ApiError> {
    let locale = if req.locale.trim().is_empty() {
        header_locale
    } else {
        crate::locale::Locale::from_tag(req.locale.trim()).unwrap_or(header_locale)
    };
    let is_zh = locale == crate::locale::Locale::ZhCn;
    let intent = req.intent.trim().to_string();
    if intent.is_empty() {
        return Err(bad_request(if is_zh {
            "请先用一句话描述要生成的内容"
        } else {
            "Please describe what you want to generate in one sentence first."
        }));
    }
    if intent.chars().count() > local::draft_support::INTENT_CHARS {
        return Err(bad_request(if is_zh {
            format!("描述请控制在 {} 字以内", local::draft_support::INTENT_CHARS)
        } else {
            format!(
                "Please keep the description under {} characters.",
                local::draft_support::INTENT_CHARS
            )
        }));
    }
    let locale_tag = if req.locale.trim().is_empty() {
        locale.as_tag().to_string()
    } else {
        req.locale.trim().to_string()
    };
    Ok((intent, locale_tag))
}

/// 能力中心的技能视图：内置 orx-* 模块与用户技能（上传 + 镜像）合并成一份只读列表，
/// 用户技能附带生效范围（legacy 全局标记 + 项目/专家绑定摘要）。上传与删除继续走
/// `/api/user-skills`，绑定走 `/api/skill-bindings`，这里只负责工作流场景的统一展示。
pub(super) async fn skills() -> ApiResult {
    blocking_api(move || {
        let builtin =
            crate::local::agent_skills::skills(crate::local::agent_skills::SkillSet::Local)
                .into_iter()
                .map(|skill| {
                    json!({
                        "name": skill.name,
                        "description": skill.description,
                        "source": "builtin",
                        "origin": Value::Null,
                        "bytes": Value::Null,
                        "updatedAt": Value::Null,
                    })
                })
                .collect::<Vec<_>>();
        let store = Store::open()?;
        let legacy: std::collections::HashSet<String> =
            store.legacy_global_skills()?.into_iter().collect();
        let bindings = store.list_skill_bindings()?;
        let summarize = |name: &str, kind: &str| -> Vec<String> {
            bindings
                .iter()
                .filter(|(scope_kind, _, skill)| scope_kind == kind && skill == name)
                .map(|(_, scope_id, _)| scope_id.clone())
                .collect()
        };
        let user = crate::local::user_skills::list_uploaded()
            .into_iter()
            .map(|skill| {
                json!({
                    "name": skill.name,
                    // 上传时 frontmatter 里的说明就是卡片上的用途摘要；之前置空，
                    // 列表和详情只能回退成“本地上传的技能包”。
                    "description": skill.description,
                    "source": "user",
                    "origin": skill.origin,
                    "bytes": skill.bytes,
                    // 列表里的 `files` 是文件数；详情接口的 `files` 是文件清单。
                    "files": skill.file_count,
                    "updatedAt": skill.updated_at,
                    "legacyGlobal": legacy.contains(&skill.name),
                    "boundProjects": summarize(&skill.name, crate::store::skills::SCOPE_PROJECT),
                    "boundAgents": summarize(&skill.name, crate::store::skills::SCOPE_AGENT),
                })
            })
            .collect::<Vec<_>>();
        let mut skills = builtin;
        skills.extend(user);
        Ok(Json(json!({"skills": skills})))
    })
    .await
}

/// 单个技能的详情：用户技能读磁盘上的技能目录，返回正文供查看与页内编辑。
/// 内置技能内容保密，只下发文件清单、大小等元数据，不下发 SKILL.md 正文。
pub(super) async fn skill_detail(Path(name): Path<String>) -> ApiResult {
    blocking_api(move || {
        if let Some(skill) = crate::local::agent_skills::find(
            &name,
            crate::local::agent_skills::SkillSet::Local,
        ) {
            let mut files: Vec<Value> =
                vec![json!({"path": "SKILL.md", "bytes": skill.content.len()})];
            let mut bytes = skill.content.len() as u64;
            for resource in skill.resources {
                files.push(json!({"path": resource.path, "bytes": resource.content.len()}));
                bytes += resource.content.len() as u64;
            }
            return Ok(Json(json!({"skill": {
                "name": skill.name,
                "description": skill.description,
                "source": "builtin",
                "origin": Value::Null,
                "bytes": bytes,
                "files": files,
                "updatedAt": Value::Null,
                "body": Value::Null,
                "editable": false,
            }})));
        }
        let detail = crate::local::user_skills::detail(&name)
            .map_err(bad_request)?
            .ok_or_else(|| not_found("skill"))?;
        Ok(Json(json!({"skill": {
            "name": detail.name,
            "description": detail.description,
            "source": "user",
            "origin": Value::Null,
            "bytes": detail.bytes,
            "files": detail.files.into_iter().map(|file| json!({"path": file.path, "bytes": file.bytes})).collect::<Vec<_>>(),
            "updatedAt": detail.updated_at,
            "body": detail.body,
            "editable": true,
        }})))
    })
    .await
}

/// The workflow library is shared: every project lists and runs every draft,
/// `projectId` only records where a workflow was created ("" = globally).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CreateWorkflow {
    #[serde(flatten)]
    input: WorkflowDraftInput,
    #[serde(default)]
    project_id: String,
}

pub(super) async fn list_workflows() -> ApiResult {
    blocking_api(move || {
        let drafts = Store::open()?.list_workflow_drafts()?;
        Ok(Json(json!({"drafts":drafts})))
    })
    .await
}

pub(super) async fn create_workflow(Json(request): Json<CreateWorkflow>) -> ApiResult {
    blocking_api(move || {
        let draft = Store::open()?
            .create_workflow_draft(&request.project_id, request.input)
            .map_err(bad_request)?;
        Ok(Json(json!({"draft":draft})))
    })
    .await
}

pub(super) async fn get_workflow(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        let draft = Store::open()?
            .workflow_draft_by_id(&id)?
            .ok_or_else(|| not_found("workflow"))?;
        Ok(Json(json!({"draft":draft})))
    })
    .await
}

pub(super) async fn save_workflow(
    Path(id): Path<String>,
    Json(input): Json<WorkflowDraftInput>,
) -> ApiResult {
    blocking_api(move || {
        let draft = Store::open()?
            .save_workflow_draft_by_id(&id, input)
            .map_err(bad_request)?;
        Ok(Json(json!({"draft":draft})))
    })
    .await
}

pub(super) async fn delete_workflow(Path(id): Path<String>) -> ApiResult {
    blocking_api(move || {
        if !Store::open()?.delete_workflow_draft(&id)? {
            return Err(not_found("workflow"));
        }
        Ok(Json(json!({"ok":true})))
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct SubmitDraft {
    draft_id: String,
    #[serde(default)]
    objective: String,
}

pub(super) async fn submit_draft(
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Json(request): Json<SubmitDraft>,
) -> ApiResult {
    let is_zh = crate::locale::Locale::from_headers(&headers) == crate::locale::Locale::ZhCn;
    blocking_api(move || {
        let objective = request.objective.trim();
        if objective.is_empty() {
            return Err(bad_request(if is_zh {
                "请填写研究目标"
            } else {
                "Please enter a research objective."
            }));
        }
        if objective.len() > 24000 {
            return Err(bad_request(if is_zh {
                "研究目标不能超过 24000 个字符"
            } else {
                "Research objective must not exceed 24,000 characters."
            }));
        }
        let store = Store::open()?;
        let (study_id, version, deduplicated) = store
            .research_use_workflow(&session_id, &request.draft_id, objective)
            .map_err(bad_request)?;
        Ok(Json(json!({
            "studyId": study_id,
            "sessionId": session_id,
            "version": version,
            "deduplicated": deduplicated,
        })))
    })
    .await
}
