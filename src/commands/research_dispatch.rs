//! Product-only expert dispatch, separate from upstream independent chats.
use crate::error::{anyhow, Result};
use crate::local::harness::PermissionMode;
use crate::store::{now_ms, ChatSpawn, Store, StoredChatSession};
use std::io::Read;
const MAX_LIVE_SPAWNS: i64 = 5;

fn task_text(task: Option<String>, stdin: bool) -> Result<String> {
    if stdin {
        if task.is_some() {
            return Err(anyhow!(
                "Pass the task as an argument or --stdin, not both."
            ));
        }
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .map_err(|e| anyhow!("Could not read the task from stdin: {e}"))?;
        return non_empty(buf);
    }
    non_empty(task.unwrap_or_default())
}

fn non_empty(text: String) -> Result<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(anyhow!(
            "Describe the task for the spawned agent: `orx agent spawn \"<task>\"`."
        ));
    }
    Ok(trimmed.to_string())
}

/// Why this session may not spawn right now, if it may not. Depth and breadth
/// are the two ways one request becomes an unbounded tree of paid sessions, and
/// nothing downstream of here bounds either.
fn spawn_refusal(parent: &StoredChatSession, live: i64) -> Option<String> {
    if parent.parent_session_id.is_some() {
        return Some(
            "This session was itself spawned by another agent, and spawned agents cannot spawn \
             their own. Do the task here, or report back so the session that spawned you can \
             delegate it."
                .to_string(),
        );
    }
    (live >= MAX_LIVE_SPAWNS).then(|| {
        format!(
            "You already have {live} agents in flight, the most one session may run at once. \
             Wait for one to report back before spawning another."
        )
    })
}

/// Refuse a helper the resident `orx up` cannot launch: this command only queues
/// it, so otherwise the caller hears "spawned" and the failure lands later.
async fn ensure_installed(harness: &str) -> Result<()> {
    // Any failure to ask falls back to queueing.
    let Ok(Some(port)) = crate::local::chat::trusted_up_port() else {
        return Ok(());
    };
    let Ok(install) = crate::commands::up::harness_install_via_up(port, harness).await else {
        return Ok(());
    };
    match install_refusal(harness, &install) {
        Some(refusal) => Err(anyhow!(refusal)),
        None => Ok(()),
    }
}

fn install_refusal(harness: &str, install: &crate::commands::up::HarnessInstall) -> Option<String> {
    (!install.installed).then(|| {
        format!(
            "The MobileSci server (the desktop app or `orx up`) cannot find {}, so no agent \
             was spawned. Spawn on this session's own harness by omitting `--harness {harness}`, \
             or ask the user to install it and restart MobileSci.",
            install.name
        )
    })
}

/// Reserve the writer before checking capacity, and hold it through insertion.
fn reserve_spawn<'a>(
    store: &'a Store,
    parent: &StoredChatSession,
) -> Result<rusqlite::Transaction<'a>> {
    reserve_spawn_ignoring(store, parent, None)
}

fn reserve_spawn_ignoring<'a>(
    store: &'a Store,
    parent: &StoredChatSession,
    ignore_session: Option<&str>,
) -> Result<rusqlite::Transaction<'a>> {
    let tx = store.begin_immediate()?;
    let mut live = store.count_live_chat_spawns(&parent.id)?;
    if let Some(ignore) = ignore_session {
        if store
            .get_chat_spawn(ignore)?
            .is_some_and(|s| s.parent_session_id == parent.id)
        {
            live = (live - 1).max(0);
        }
    }
    if let Some(refusal) = spawn_refusal(parent, live) {
        return Err(anyhow!(refusal));
    }
    Ok(tx)
}

#[derive(Debug)]
pub(crate) enum ResearchWakeAction {
    RetireSilently,
    NudgeHelper(String),
    WakeLead(String),
}

/// 组装专家任务的派发提示词：职责与产物要求之外，按需注入
/// 输入绑定清单、结论把关写作要求与返工意见，自动派发与 CLI 手动派发共用。
pub(crate) fn task_dispatch_prompt(
    store: &Store,
    study: &crate::store::research::Study,
    entry: &crate::store::research::ResearchTask,
) -> Result<String> {
    if entry
        .spec
        .route
        .as_ref()
        .is_some_and(|route| route.is_agent_judged())
    {
        return route_judge_prompt(store, study, entry);
    }
    let is_zh = crate::locale::Locale::effective_local() == crate::locale::Locale::ZhCn;
    let existing_runs_note = if entry.spec.role == "as-experiment-operator"
        && !entry.run_ids.is_empty()
    {
        if is_zh {
            format!(
                "\n注意：该任务的真实实验运行已完成（Run ID: {}），请勿重复执行 `orx exp run`；请直接读取已有运行日志与结果并生成上述声明产物文件。",
                entry.run_ids.join(", ")
            )
        } else {
            format!(
                "\nNote: the experiment run for this task is already complete (Run ID: {}). Do not re-run `orx exp run`; read the existing logs/results and generate the declared output files.",
                entry.run_ids.join(", ")
            )
        }
    } else {
        String::new()
    };
    let inputs_note = bound_inputs_note(study, entry)?;
    let verdict_note = if entry.spec.gate_downstream {
        let sidecar = crate::store::research::verdict_path_for(&entry.spec.outputs[0]);
        if is_zh {
            format!(
                "\n本任务启用结论把关：完成全部声明产物后，必须另外生成结论文件 {sidecar}（研究根目录相对路径，UTF-8 JSON），内容为 {{\"verdict\":\"pass\",\"reasons\":[]}} 或 {{\"verdict\":\"blocked\",\"reasons\":[\"具体阻塞项…\"]}}；结论为 blocked 时 reasons 必须给出可执行的修订意见，否则无法通过验收。"
            )
        } else {
            format!(
                "\nDownstream gating is enabled: after writing all declared outputs, also write {sidecar} (relative to study root, UTF-8 JSON) containing {{\"verdict\":\"pass\",\"reasons\":[]}} or {{\"verdict\":\"blocked\",\"reasons\":[\"actionable blocker...\"]}}."
            )
        }
    } else {
        String::new()
    };
    let rework_note = entry
        .rework_feedback
        .as_ref()
        .map(|feedback| {
            if is_zh {
                format!("\n上一轮结论为阻塞，本轮为返工修订。返工意见（请针对性修改）：{feedback}")
            } else {
                format!(
                    "\nThe previous review was blocked. Address this rework feedback: {feedback}"
                )
            }
        })
        .unwrap_or_default();
    let sep = if is_zh { "、" } else { ", " };
    let role_prompt = crate::local::research::task_role(store, entry)?;
    // 专家挂载的 MCP 服务由执行引擎在会话层原生加载（见 chat 注入链路），不进提示词。
    if is_zh {
        Ok(format!(
            "执行研究任务 {}。独立完成角色职责，读取声明的依赖产物，全部输出写入 {}（必须生成以下相对路径文件：{}），完成后调用 `orx research finish --file <json-path>` 登记验收。{}{}{}{}\n{}\n{}",
            entry.spec.id,
            store.research_root(study)?.display(),
            entry.spec.outputs.join(sep),
            existing_runs_note,
            inputs_note,
            verdict_note,
            rework_note,
            entry.spec.brief,
            role_prompt
        ))
    } else {
        Ok(format!(
            "Execute research task {}. Fulfill your role independently, read declared dependencies, and write all outputs under {} (required relative paths: {}). When finished, call `orx research finish --file <json-path>`.{}{}{}{}\n{}\n{}",
            entry.spec.id,
            store.research_root(study)?.display(),
            entry.spec.outputs.join(sep),
            existing_runs_note,
            inputs_note,
            verdict_note,
            rework_note,
            entry.spec.brief,
            role_prompt
        ))
    }
}

/// 任务勾选的上游输入清单：列出路径与哈希前缀，派发时注入提示词。
/// 被分流跳过的分支上没产出的输入单独说明一句，免得去找一个本次根本不存在的文件。
fn bound_inputs_note(
    study: &crate::store::research::Study,
    entry: &crate::store::research::ResearchTask,
) -> Result<String> {
    let is_zh = crate::locale::Locale::effective_local() == crate::locale::Locale::ZhCn;
    let mut inputs_note = String::new();
    if !entry.spec.inputs.is_empty() {
        let mut lines = Vec::new();
        let mut skipped = Vec::new();
        for path in &entry.spec.inputs {
            let artifact = study
                .plan()?
                .tasks
                .iter()
                .flat_map(|task| task.artifacts.iter())
                .find(|artifact| &artifact.path == path);
            match artifact {
                Some(artifact) => {
                    let prefix = &artifact.sha256[..artifact.sha256.len().min(12)];
                    if is_zh {
                        lines.push(format!(
                            "- {}（sha256 前 12 位：{}）",
                            artifact.path, prefix
                        ));
                    } else {
                        lines.push(format!("- {} (sha256: {})", artifact.path, prefix));
                    }
                }
                // 汇合任务的输入可能挂在被跳过的分流分支上：不当作必须读取，
                // 单独说明一句，免得专家去找一个本次根本不存在的文件。
                None => skipped.push(path.as_str()),
            }
        }
        if !lines.is_empty() {
            inputs_note = if is_zh {
                format!(
                    "\n必须读取的上游输入产物（研究根目录相对路径，验收会核对未被改动）：\n{}",
                    lines.join("\n")
                )
            } else {
                format!(
                    "\nRequired upstream input artifacts (relative to study root, verified unmodified):\n{}",
                    lines.join("\n")
                )
            };
        }
        if !skipped.is_empty() {
            if is_zh {
                inputs_note.push_str(&format!(
                    "\n以下输入本次未产出（对应分支可能已被跳过），可忽略：{}",
                    skipped.join("、")
                ));
            } else {
                inputs_note.push_str(&format!(
                    "\nThe following inputs were not produced in this run (branch may have been skipped) and can be ignored: {}",
                    skipped.join(", ")
                ));
            }
        }
    }
    Ok(inputs_note)
}

/// 流程管控智能体的派发提示词：只交代判断标准、可选去向（直连下游任务）、要读的材料和判断记录的格式。
/// 它不做研究、不读没勾选的材料——判断要快，依据也要留得下来。
fn route_judge_prompt(
    store: &Store,
    study: &crate::store::research::Study,
    entry: &crate::store::research::ResearchTask,
) -> Result<String> {
    let is_zh = crate::locale::Locale::effective_local() == crate::locale::Locale::ZhCn;
    let route = entry
        .spec
        .route
        .as_ref()
        .filter(|route| route.is_agent_judged())
        .ok_or_else(|| {
            if is_zh {
                anyhow!("任务 {} 不是智能体判断的分流节点", entry.spec.id)
            } else {
                anyhow!("Task {} is not an agent-judged routing node", entry.spec.id)
            }
        })?;
    let plan = study.plan()?;
    // 选项是全部直连的下游任务：判断记录里填其中之一的任务 id。
    let options = plan
        .tasks
        .iter()
        .filter(|candidate| {
            candidate
                .spec
                .depends_on
                .iter()
                .any(|dep| dep == &entry.spec.id)
        })
        .map(|candidate| {
            if is_zh {
                format!("- {}「{}」", candidate.spec.id, candidate.spec.brief.trim())
            } else {
                format!(
                    "- {} (\"{}\")",
                    candidate.spec.id,
                    candidate.spec.brief.trim()
                )
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let inputs = bound_inputs_note(study, entry)?
        .trim_start_matches('\n')
        .replace(
            "必须读取的上游输入产物（研究根目录相对路径，验收会核对未被改动）：",
            "必须读取的材料（研究根目录相对路径）：",
        )
        .replace(
            "Required upstream input artifacts (relative to study root, verified unmodified):",
            "Required materials (relative to study root):",
        );
    let inputs = if inputs.is_empty() {
        if is_zh {
            "（没有指定材料，只按判断标准本身判断）".to_string()
        } else {
            "(No specific materials listed; evaluate using the criteria alone.)".to_string()
        }
    } else {
        inputs
    };
    let decision_path = crate::store::research::route_decision_path_for(&entry.spec.id);
    if is_zh {
        Ok(format!(
            "执行流程判断 {}（{}）。你是流程管控智能体：这一步不做研究，只按下面的判断标准决定流程继续哪一个下游任务。\n\n判断标准：\n{}\n\n可选去向（只能选其中一个，判断记录里填它的任务 id）：\n{}\n\n{}\n\n第一步，写判断记录：在 {} 下生成相对路径文件 {}，内容为 {{\"branch\":\"<其中一个任务 id>\",\"reason\":\"一两句话，说明依据了哪些材料里的什么内容\"}}；按标准判断不了时 branch 填空字符串，并在 reason 里说明原因。\n第二步，登记验收：登记命令要的是另一份文件，格式和判断记录不同——在研究目录之外（比如系统临时目录）写一个 {{\"success\":true,\"summary\":\"一句话结论\"}}，再执行 `orx research finish --file <这份登记文件的路径>`；不要把判断记录传给登记命令。\n只读取上面列出的材料，不要探索其他文件；除判断记录外，不要在研究目录里创建或修改任何文件。",
            entry.spec.id,
            entry.spec.brief,
            route.criteria.trim(),
            options,
            inputs,
            store.research_root(study)?.display(),
            decision_path,
        ))
    } else {
        Ok(format!(
            "Execute routing decision {} ({}). You are a flow-control agent: do not perform research; use only the criteria below to pick one downstream task.\n\nCriteria:\n{}\n\nOptions (choose one task id):\n{}\n\n{}\n\nStep 1: write {} under {} containing {{\"branch\":\"<task id>\",\"reason\":\"1-2 sentences citing the material evidence\"}} (or empty branch with explanation if undecidable).\nStep 2: write a separate finish JSON outside the study root containing {{\"success\":true,\"summary\":\"one-line conclusion\"}} and run `orx research finish --file <path>`.\nRead only the listed materials and create no other files in the study directory.",
            entry.spec.id,
            entry.spec.brief,
            route.criteria.trim(),
            options,
            inputs,
            decision_path,
            store.research_root(study)?.display(),
        ))
    }
}

/// 提交就绪的实验节点：前置完成、契约已绑定且 G2/G3 已批准、尚无运行时，
/// 从契约重建运行参数并提交；运行记录持久化后才算提交成功（重启恢复不重复提交）。
/// Store 不跨 await 持有（rusqlite 连接非 Send）：同步前段（恢复扫描 + 恢复
/// 挂接 + 待提交扫描）共用一次开库，异步提交后的挂接/登记各自短暂开库。
pub(crate) async fn submit_ready_experiment_tasks(study_id: &str) -> Result<Vec<String>> {
    let study_id = study_id.to_string();
    let candidates: Vec<(String, crate::store::research::RunContract)> = {
        let store = Store::open()?;
        let study = store.research_study(&study_id)?;
        if study.status != "active" || study.model_block.is_some() {
            return Ok(Vec::new());
        }
        let plan = study.plan()?;
        // 挂接恢复兜底：reserve 阶段已登记 Run 但挂接尚未完成状态迁移的任务
        // （重启或竞态遗留），若运行已到终态则重放挂接，交由对账周期验收产物。
        for task in plan.tasks.iter().filter(|t| {
            t.spec.kind == "experiment"
                && t.state == "pending"
                && !t.run_ids.is_empty()
                && t.run_contract.is_some()
        }) {
            let Some(run_id) = task.run_ids.last() else {
                continue;
            };
            if store
                .get_run(run_id)?
                .is_some_and(|run| crate::local::is_terminal(&run.status))
            {
                store
                    .research_attach_experiment_run(&study_id, &task.spec.id, run_id)
                    .ok();
            }
        }
        // 同步段：扫描待提交节点（前置完成、G2/G3 已批准、契约已绑定、尚无运行）。
        plan.tasks
            .iter()
            .filter(|t| {
                t.spec.kind == "experiment"
                    && t.state == "pending"
                    && t.run_ids.is_empty()
                    && t.run_contract.is_some()
            })
            .filter(|t| study.ready(&t.spec.id).is_ok())
            .filter_map(|t| {
                let contract = t.run_contract.clone()?;
                Some((t.spec.id.clone(), contract))
            })
            .collect()
    };
    let mut submitted = Vec::new();
    for (task_id, contract) in candidates {
        // 异步段：不持有 Store，提交运行到执行后端。
        let args = contract_run_args(&contract)?;
        match crate::compute::submit(&args).await {
            Ok(run) => {
                let store = Store::open()?;
                store.research_attach_experiment_run(&study_id, &task_id, &run.id)?;
                submitted.push(run.id);
            }
            Err(error) => {
                let reason = format!("实验运行提交失败：{error}");
                let store = Store::open()?;
                store.research_update(&study_id, |s| {
                    if s.status != "active" {
                        return Ok(());
                    }
                    let task = s.task_mut(&task_id)?;
                    if task.state == "pending" && task.spec.kind == "experiment" {
                        task.summary = Some(reason.clone());
                    }
                    Ok(())
                })?;
            }
        }
    }
    Ok(submitted)
}

/// 从已批准的运行契约重建运行参数：契约在绑定时固化全部资源选项与执行设置哈希。
fn contract_run_args(contract: &crate::store::research::RunContract) -> Result<crate::ExpRunArgs> {
    let options = &contract.options;
    let read_str = |key: &str| {
        options
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::to_string)
    };
    Ok(crate::ExpRunArgs {
        exp_id: contract.experiment_id.clone(),
        disk: options.get("disk").and_then(serde_json::Value::as_i64),
        provider: read_str("provider"),
        backend: read_str("backend"),
        flavor: read_str("flavor"),
        org: read_str("org"),
        host: read_str("host"),
        container: read_str("container"),
        no_container: options
            .get("noContainer")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        manifest: read_str("manifest"),
        image: read_str("image"),
        timeout: read_str("timeout"),
        cpus: options
            .get("cpus")
            .and_then(serde_json::Value::as_u64)
            .and_then(|v| u32::try_from(v).ok()),
        mem: read_str("mem"),
        force: false,
        chat_session_id: None,
        invocation_context: None,
        agent_origin: Some("experiment-node".into()),
        forwarded: false,
        telemetry_suppressed: false,
    })
}

pub(crate) fn dispatch_study_task_sync(
    store: &Store,
    study_id: &str,
    task_id: &str,
    ignore_session: Option<&str>,
) -> Result<Option<String>> {
    let study = store.research_study(study_id)?;
    let spec = study.task(task_id)?.spec.clone();
    if spec.kind == "human" {
        return Err(anyhow!("人工任务由用户在任务卡提交，不能派发专家会话"));
    }
    let judged_route = spec
        .route
        .as_ref()
        .is_some_and(|route| route.is_agent_judged());
    if spec.kind == crate::store::research::ROUTE_KIND && !judged_route {
        return Err(anyhow!("固定规则的分流由引擎直接判定，不派发会话"));
    }
    study.ready(task_id)?;
    let entry = study.task(task_id)?;
    if entry.state != "pending" || entry.session_id.is_some() {
        return Ok(None);
    }
    let parent = store
        .get_chat_session(&study.session_id)?
        .ok_or_else(|| anyhow!("The current chat session no longer exists."))?;
    let prompt = task_dispatch_prompt(store, &study, entry)?;
    let session_title = if judged_route {
        format!("流程管控 · {}", entry.spec.brief)
    } else {
        format!("{} · {}", entry.spec.role, task_id)
    };
    let harness = parent.harness.clone();
    // 判断只需要一次简短结论：用当前引擎的最低推理档位，让它少想快答。
    let reasoning_level = if judged_route {
        crate::local::harness::quickest_reasoning_level(
            &harness,
            parent.model.as_deref(),
            parent.reasoning_level.as_deref(),
        )
    } else {
        parent.reasoning_level.clone()
    };
    let plan_permission =
        crate::local::harness::permission_id_for_mode(&harness, PermissionMode::Plan);
    let session = StoredChatSession {
        id: format!("chat_{}", uuid::Uuid::new_v4()),
        project_id: parent.project_id.clone(),
        harness,
        native_session_id: None,
        title_source: Some("user".to_string()),
        title: Some(session_title),
        model: parent.model.clone(),
        service_tier: parent.service_tier.clone(),
        permission_mode: parent
            .permission_mode
            .clone()
            .filter(|mode| Some(mode) != plan_permission.as_ref()),
        plan_mode: false,
        plan_reset_pending: false,
        reasoning_level,
        archived: false,
        context_usage_json: None,
        bootstrap_context: Some(match &study.plan()?.material_ids {
            Some(ids) => crate::local::materials::context_for(ids, &parent.project_id)?,
            None => {
                if !crate::local::materials::session_ids(store, &parent.id)?.is_empty() {
                    return Err(anyhow!(
                        "这份研究计划没保存材料清单，专家读不到材料。请修订计划重新登记后再开工"
                    ));
                }
                String::new()
            }
        }),
        goal: None,
        autonomy: None,
        active_leaf_id: None,
        parent_session_id: Some(parent.id.clone()),
        side_parent_session_id: None,
        side_parent_leaf_id: None,
        created_at: now_ms(),
        updated_at: now_ms(),
    };
    let tx = reserve_spawn_ignoring(store, &parent, ignore_session)?;
    store.create_chat_session(&session)?;
    store.research_bind_task(&study.id, task_id, &session.id)?;
    store.create_chat_spawn(&ChatSpawn {
        session_id: session.id.clone(),
        parent_session_id: parent.id,
        prompt,
        wake_parent: true,
        attempts: 0,
        finished_at: None,
    })?;
    tx.commit()?;
    Ok(Some(session.id))
}

pub(crate) fn auto_dispatch_sync(store: &Store, study_id: &str) -> Result<Vec<(String, String)>> {
    auto_dispatch_ignoring_session(store, study_id, None)
}

pub(crate) fn auto_dispatch_ignoring_session(
    store: &Store,
    study_id: &str,
    ignore_session: Option<&str>,
) -> Result<Vec<(String, String)>> {
    let study = store.research_study(study_id)?;
    if study.status != "active" || study.model_block.is_some() {
        return Ok(Vec::new());
    }
    let Ok(plan) = study.plan() else {
        return Ok(Vec::new());
    };
    if plan.tasks.iter().any(|t| {
        matches!(
            t.spec.kind.as_str(),
            crate::store::research::ROUTE_KIND | "human"
        )
    }) {
        // 有分流或人工节点时先求值并持久化：skipped 传播、分支放行与人工等待的
        // 到达判定要发生在就绪判定之前。
        store.research_update(study_id, |s| {
            if s.status != "active" {
                return Ok(());
            }
            s.resolve_routes()?;
            s.resolve_human_tasks();
            Ok(())
        })?;
    }
    let study = store.research_study(study_id)?;
    let Ok(plan) = study.plan() else {
        return Ok(Vec::new());
    };
    let ready_ids: Vec<String> = plan
        .tasks
        .iter()
        // 专家任务与智能体判断的分流派发会话；人工与实验节点分别等待用户提交、引擎提交运行，
        // 固定规则的分流由 resolve_routes 直接判定。
        .filter(|t| {
            (matches!(t.spec.kind.as_str(), "" | "agent")
                || t.spec
                    .route
                    .as_ref()
                    .is_some_and(|route| route.is_agent_judged()))
                && t.state == "pending"
                && study.ready(&t.spec.id).is_ok()
        })
        .map(|t| t.spec.id.clone())
        .collect();
    let mut dispatched = Vec::new();
    for task_id in ready_ids {
        match dispatch_study_task_sync(store, study_id, &task_id, ignore_session) {
            Ok(Some(session_id)) => dispatched.push((task_id, session_id)),
            Ok(None) => {}
            Err(error) => {
                // Keep the DAG pending, but expose the reason through its
                // existing task details. Independent ready tasks may proceed.
                let reason = format!("派发受阻：{error}");
                store.research_update(study_id, |s| {
                    if s.status != "active" {
                        return Ok(());
                    }
                    let task = s.task_mut(&task_id)?;
                    if task.state == "pending" {
                        task.summary = Some(reason);
                    }
                    Ok(())
                })?;
            }
        }
    }
    Ok(dispatched)
}

pub(crate) type PackageChecks = std::collections::HashMap<String, (u32, std::time::Instant)>;

fn persist_package_check(
    store: &Store,
    study_id: &str,
    version: u32,
    identity: &str,
    gate: &str,
    outcome: std::result::Result<crate::store::research::PreparedDelivery, String>,
) -> Result<bool> {
    store.research_update(study_id, |study| {
        if study.status != "active"
            || study.plan()?.version != version
            || store.research_delivery_identity(study)? != identity
        {
            return Ok(false);
        }
        let frozen = study.delivery_approved();
        match outcome {
            Ok(prepared) if frozen => {
                // 批准绑定的是不可变归档：后台复查不换快照、不动已批准的 decision，
                // 否则 scope 一漂移就会无声撤销确认。差异只如实提示。
                study.delivery_error = None;
                let drifted = study
                    .delivery_snapshot
                    .as_ref()
                    .is_some_and(|snapshot| snapshot.scope_hash != prepared.scope_hash());
                if drifted {
                    let notice =
                        "交付已封存；工作区内容与交付版本不一致。已交付版本不受影响；如需交付新版本，请处理后再申请。";
                    if study.delivery_notice.as_deref() != Some(notice)
                        || study.delivery_notice_source.as_deref() != Some("package")
                    {
                        study.delivery_notice = Some(notice.to_string());
                        study.delivery_notice_source = Some("package".into());
                    }
                } else if study.delivery_notice_source.as_deref() == Some("package") {
                    // 同一来源的过期提示（此前的校验失败已恢复）由本次成功清除。
                    study.delivery_notice = None;
                    study.delivery_notice_source = None;
                }
            }
            Ok(prepared) => match store.research_apply_delivery(study, &prepared) {
                Ok(()) => {
                    study.delivery_error = None;
                    study.delivery_notice = None;
                    study.delivery_notice_source = None;
                    study.request_gate(gate, prepared.scope)?;
                }
                Err(error) => {
                    study.delivery_error = Some(error.to_string());
                    study.supersede_gate(gate)?;
                }
            },
            Err(error) if frozen => {
                study.delivery_error = None;
                if study.delivery_notice.is_none() {
                    study.delivery_notice = Some(format!(
                        "交付已封存；工作区后续校验未通过：{error}。已交付版本不受影响；如需交付新版本，请处理后再申请。"
                    ));
                    study.delivery_notice_source = Some("package".into());
                }
            }
            Err(error) => {
                study.delivery_error = Some(error);
                study.supersede_gate(gate)?;
            }
        }
        Ok(true)
    })
}

#[cfg(test)]
pub(crate) fn reconcile_active_studies(store: &Store) -> Result<()> {
    reconcile_active_studies_with_checks(store, &mut PackageChecks::new())
}

pub(crate) fn reconcile_active_studies_with_checks(
    store: &Store,
    checks: &mut PackageChecks,
) -> Result<()> {
    let studies = store.research_active_studies()?;
    checks.retain(|id, _| studies.iter().any(|s| &s.id == id));
    for study in studies {
        // 旧数据里残留的 G1/G4 待确认记录：逻辑节点不再等待人工，补记为系统批准。
        if let Err(error) = store.research_update(&study.id, |s| {
            s.auto_approve_logical_gates();
            Ok(())
        }) {
            eprintln!("[orx 研究编排] 逻辑闸门对账失败 {}: {error}", study.id);
        }
        // 人工任务只在提交接口产生验收；文件被外部改写时验收作废并回到待提交。
        // 下游刚好开始运行时保留错误、下一轮再重开，不影响其他研究。
        if let Err(error) = store.research_reconcile_human_artifacts(&study.id) {
            eprintln!("[orx 研究编排] 人工任务对账失败 {}: {error}", study.id);
        }
        auto_dispatch_sync(store, &study.id)?;
        // 实验节点的运行终态验收：Run 结束后按声明产物收束（无专家会话可依赖）。
        store.research_reconcile_experiment_tasks(&study.id)?;
        let updated = store.research_study(&study.id)?;
        if updated.plan().is_ok_and(|p| {
            !p.tasks.is_empty()
                && p.tasks
                    .iter()
                    .all(|t| matches!(t.state.as_str(), "completed" | "skipped"))
        }) {
            let version = updated.plan()?.version;
            if checks
                .get(&updated.id)
                .is_some_and(|(checked_version, at)| {
                    *checked_version == version && at.elapsed() < std::time::Duration::from_secs(60)
                })
            {
                continue;
            }
            let gate = crate::local::research::delivery_gate(updated.workflow_mode()).to_string();
            let identity = store.research_delivery_identity(&updated)?;
            let outcome = store
                .research_prepare_delivery(&updated)
                .map_err(|error| error.to_string());
            if persist_package_check(store, &updated.id, version, &identity, &gate, outcome)? {
                checks.insert(updated.id.clone(), (version, std::time::Instant::now()));
            }
        }
    }
    Ok(())
}

pub(crate) fn on_research_spawn_finished(
    store: &Store,
    session_id: &str,
    interrupted: bool,
    reply: Option<String>,
    failed: bool,
) -> Result<Option<ResearchWakeAction>> {
    let Some((task_id, version)) = store.research_session_task(session_id)? else {
        return Ok(None);
    };
    let Some(mut study) = store.research_for_session(session_id)? else {
        return Ok(None);
    };
    let study_id = study.id.clone();
    // A quota block retires the failing expert instead of retrying it: the
    // watcher pauses the study and the task returns to pending, where the
    // model switch re-dispatches it on the new model.
    if study.status != "active"
        || study.model_block.is_some()
        || study.plan().map_or(true, |p| p.version != version)
        || study
            .task(&task_id)
            .map_or(true, |t| t.session_id.as_deref() != Some(session_id))
    {
        return Ok(Some(ResearchWakeAction::RetireSilently));
    }
    for run_id in &study.task(&task_id)?.run_ids {
        let run = store
            .get_run(run_id)?
            .ok_or_else(|| anyhow!("研究 {study_id} 的 Run 记录缺失: {run_id}"))?;
        if !crate::local::is_terminal(&run.status) {
            return Err(anyhow!("研究任务仍有未结束的实验: {run_id}"));
        }
    }
    if !interrupted {
        store.mark_chat_spawn_finished(session_id)?;
    }
    if study.task(&task_id)?.state == "running" {
        let summary = reply
            .clone()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("已完成任务 {task_id}"));
        let auto_finished = if !interrupted && !failed {
            match store.research_auto_finish(&study_id, &task_id, summary) {
                Ok(()) => true,
                // Missing/stale outputs can use the existing nudge flow. A
                // storage failure must not consume a recovery attempt instead.
                Err(error) if error.downcast_ref::<rusqlite::Error>().is_some() => {
                    return Err(error)
                }
                Err(_) => false,
            }
        } else {
            false
        };
        if !auto_finished {
            let current = store.research_study(&study_id)?;
            let task = current.task(&task_id)?;
            if let Some(pending) = task.pending_nudge.clone() {
                return Ok(Some(ResearchWakeAction::NudgeHelper(pending)));
            }
            let attempts = task.attempts;
            if !interrupted && !failed && attempts == 0 {
                let root = store.research_root(&current)?;
                let missing: Vec<String> = task
                    .spec
                    .outputs
                    .iter()
                    .filter(|p| {
                        crate::store::research::inspect_artifact(&root, p)
                            .map(|artifact| artifact.bytes == 0)
                            .unwrap_or(true)
                    })
                    .cloned()
                    .collect();
                let missing_desc = if missing.is_empty() {
                    task.spec.outputs.join("、")
                } else {
                    missing.join("、")
                };
                let nudge = if task.spec.role == "as-experiment-operator"
                    && !task.run_ids.is_empty()
                {
                    format!(
                        "[orx 研究编排] 实验运行（Run: {}）已结束，但当前任务 `{}` 尚未生成全部声明产物（缺失或为空：{}）。请勿重新启动实验运行；请直接基于已有运行日志写入上述产物文件，并执行 `orx research finish --file <json-path>`。",
                        task.run_ids.join(", "),
                        task_id,
                        missing_desc
                    )
                } else {
                    format!(
                        "[orx 研究编排] 当前专家任务 `{}` 尚未完成本轮验收（缺失、为空或尚未登记本轮归属的产物：{}）。请在当前会话中核查或补齐上述文件，并执行 `orx research finish --file <json-path>`。",
                        task_id, missing_desc
                    )
                };
                store.research_nudge_task(&study_id, &task_id, session_id, nudge.clone())?;
                return Ok(Some(ResearchWakeAction::NudgeHelper(nudge)));
            }
            if !interrupted && attempts <= 1 {
                store.research_retry_task(&study_id, &task_id)?;
            } else {
                let reason = reply
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "专家会话结束但未生成全部声明产物".into());
                store.research_finish(&study_id, &task_id, false, reason)?;
            }
        }
    }
    let dispatched = auto_dispatch_ignoring_session(store, &study_id, Some(session_id))?;
    study = store.research_study(&study_id)?;
    if study.status != "active" || study.plan()?.version != version {
        return Ok(Some(ResearchWakeAction::RetireSilently));
    }
    let mut package_error = None;
    let mut valid_package_hash = None;
    if study.plan().is_ok_and(|p| {
        !p.tasks.is_empty()
            && p.tasks
                .iter()
                .all(|t| matches!(t.state.as_str(), "completed" | "skipped"))
    }) {
        let gate = crate::local::research::delivery_gate(study.workflow_mode()).to_string();
        let identity = store.research_delivery_identity(&study)?;
        let outcome = store
            .research_prepare_delivery(&study)
            .map_err(|error| error.to_string());
        valid_package_hash = outcome
            .as_ref()
            .ok()
            .map(|prepared| crate::store::research::digest(prepared.scope.as_bytes()));
        if !persist_package_check(store, &study_id, version, &identity, &gate, outcome)? {
            return Ok(Some(ResearchWakeAction::RetireSilently));
        }
        study = store.research_study(&study_id)?;
        package_error = study.delivery_error.clone();
        if package_error.is_some() {
            valid_package_hash = None;
        }
    }
    if study.status != "active" || study.plan()?.version != version {
        return Ok(Some(ResearchWakeAction::RetireSilently));
    }
    let plan = study.plan()?;
    // 结论阻塞触发自动返工时，让研究负责人及时知道返工已启动而不是静默等待。
    if study
        .task(&task_id)
        .is_ok_and(|t| t.state == "pending" && t.rework_count > 0)
    {
        let task = study.task(&task_id)?;
        return Ok(Some(ResearchWakeAction::WakeLead(format!(
            "[orx 研究编排] 任务 `{task_id}` 的结论为阻塞，已自动启动第 {} 轮返工（上限 {} 轮）：直接上游及其下游已重置并携带修订意见重新派发。请等待返工完成；期间请勿修订计划或重复派发。",
            task.rework_count, task.spec.max_rework
        ))));
    }
    let any_running = plan.tasks.iter().any(|t| t.state == "running") || !dispatched.is_empty();
    let any_failed = plan.tasks.iter().any(|t| t.state == "failed");
    if any_running && !any_failed {
        return Ok(Some(ResearchWakeAction::RetireSilently));
    }
    Ok(Some(ResearchWakeAction::WakeLead(research_wakeup_text(
        &study,
        package_error.as_deref(),
        valid_package_hash.as_deref(),
    )?)))
}

fn research_wakeup_text(
    study: &crate::store::research::Study,
    package_error: Option<&str>,
    valid_package_hash: Option<&str>,
) -> Result<String> {
    let plan = study.plan()?;
    let total = plan.tasks.len();
    let completed: Vec<&str> = plan
        .tasks
        .iter()
        .filter(|t| t.state == "completed")
        .map(|t| t.spec.id.as_str())
        .collect();
    let skipped: Vec<&str> = plan
        .tasks
        .iter()
        .filter(|t| t.state == "skipped")
        .map(|t| t.spec.id.as_str())
        .collect();
    // 进度按「已完成 + 已跳过」计：被分流跳过的任务对流程而言已经尘埃落定。
    let done = completed.len() + skipped.len();
    let skipped_note = if skipped.is_empty() {
        String::new()
    } else {
        format!(
            "。另有 {} 项因分流未走此分支而跳过：[{}]",
            skipped.len(),
            skipped.join(", ")
        )
    };
    let failed: Vec<String> = plan
        .tasks
        .iter()
        .filter(|t| t.state == "failed")
        .map(|t| {
            format!(
                "{} ({})",
                t.spec.id,
                t.summary.as_deref().unwrap_or("未通过验收")
            )
        })
        .collect();
    if !failed.is_empty() {
        // 没能完成判断的分流节点会卡住它下面的全部分支：让研究负责人知道该怎么处理。
        let undecided_routes: Vec<&str> = plan
            .tasks
            .iter()
            .filter(|t| {
                t.state == "failed"
                    && t.spec
                        .route
                        .as_ref()
                        .is_some_and(|route| route.is_agent_judged())
            })
            .map(|t| t.spec.id.as_str())
            .collect();
        let route_note = if undecided_routes.is_empty() {
            String::new()
        } else {
            format!(
                "其中 {} 是没能完成判断的分流节点，它下面的分支都在等它：请向用户转述判断对话给出的原因，并提示可以重试该节点，或修订计划指定「判断不了时怎么办」。",
                undecided_routes.join("、")
            )
        };
        return Ok(format!(
            "[orx 研究编排] 专家任务未通过验收：{}。{route_note}已完成任务（{done}/{total}）：[{}]{}。若仅需原地重跑失败任务，请执行 `orx research retry <task-id>`；若需根据审稿或诊断反馈调整计划，请执行 `orx research plan --file <path>`（只有任务输入与实际流程未变且产物有效的已完成任务才会继承，无需重跑）。",
            failed.join("；"),
            completed.join(", "),
            skipped_note
        ));
    }
    let awaiting_humans: Vec<String> = plan
        .tasks
        .iter()
        .filter(|t| t.state == "awaiting")
        .map(|t| {
            let brief: String = t.spec.brief.chars().take(120).collect();
            format!("{}（{}）", t.spec.id, brief)
        })
        .collect();
    if !awaiting_humans.is_empty() {
        return Ok(format!(
            "[orx 研究编排] 人工任务 {} 等待用户完成：请向用户转述任务说明，并提示其到研究面板的任务详情里提交产出（提交后流程自动继续）；请勿代替用户提交、派发或直接改写产物文件。",
            awaiting_humans.join("、")
        ));
    }
    let awaiting: Vec<&str> = plan
        .tasks
        .iter()
        .filter(|t| t.state == "completed" && t.spec.requires_approval)
        .filter(|t| {
            study
                .task_gate_scope(&t.spec.id)
                .ok()
                .map(|scope| crate::store::research::digest(scope.as_bytes()))
                .is_some_and(|hash| {
                    !study.decisions.iter().any(|d| {
                        d.version == plan.version
                            && d.gate == crate::store::research::Study::task_gate_id(&t.spec.id)
                            && d.scope_hash == hash
                            && d.status == "approved"
                    })
                })
        })
        .map(|t| t.spec.id.as_str())
        .collect();
    if !awaiting.is_empty() {
        return Ok(format!(
            "[orx 研究编排] 任务 {} 已完成并通过产物验收，正在等待用户在人工确认页批准任务确认后才会派发其下游任务（进度 {done}/{}）。请向用户说明该任务的核心产出与批准影响，并提示其到研究面板处理；请勿擅自派发任务或修订计划。",
            awaiting.join("、"),
            total
        ));
    }
    let blocked: Vec<String> = plan
        .tasks
        .iter()
        .filter(|t| {
            t.state == "completed" && t.verdict.as_ref().is_some_and(|v| v.status == "blocked")
        })
        .map(|t| {
            let reasons = t
                .verdict
                .as_ref()
                .map(|v| v.reasons.join("；"))
                .unwrap_or_default();
            format!("{}（原因：{reasons}）", t.spec.id)
        })
        .collect();
    if !blocked.is_empty() {
        return Ok(format!(
            "[orx 研究编排] 任务 {} 的结论为阻塞，其下游任务已暂停。请向用户转述阻塞原因，等待其决定：修订计划（对相关任务设置 forceRerun）后重新审阅，或接受当前结论；请勿擅自派发任务。",
            blocked.join("；")
        ));
    }
    if done == total {
        let gate = crate::local::research::delivery_gate(study.workflow_mode());
        // 提案模式的方案确认（G3）仍由用户完成；其余流程的 G4 是逻辑节点，验收即自动交付。
        let manual = gate == "G3";
        // 交付封存后工作区再变化：封存版本不受影响，只如实提示差异（与对账的冻结语义一致）。
        if !manual && study.delivery_approved() {
            let drift = if study.delivery_notice.is_some() {
                "；工作区文件在交付后有改动，已交付版本不受影响"
            } else {
                ""
            };
            return Ok(format!(
                "[orx 研究编排] 当前计划（v{}）全部任务均已完成或跳过{}，系统已自动完成交付封存{}。请直接向用户总结本次研究的核心结论、证据状态与局限性，并提示用户在产物页面查看和下载文件；请勿重新调用 `orx research plan` 或派发任务。",
                plan.version, skipped_note, drift
            ));
        }
        if let Some(err) = package_error {
            let action = if manual {
                format!("发起有效的 {gate} 确认申请")
            } else {
                "完成交付封存".to_string()
            };
            return Ok(format!(
                "[orx 研究编排] 当前计划（v{}）全部任务均已完成或跳过，但最终交付校验未通过（原因：{}），未能{}。请执行 `orx research plan --file <path>` 提交修订计划，对受影响的任务及独立审稿/引用审计节点设置 `\"forceRerun\": true` 重新执行与审查（未受影响且产物完好的前置任务会自动继承）。",
                plan.version, err, action
            ));
        }
        let has_matching_delivery_gate = valid_package_hash.is_some_and(|hash| {
            study.decisions.iter().any(|d| {
                d.version == plan.version
                    && d.gate == gate
                    && d.scope_hash == hash
                    && matches!(d.status.as_str(), "pending" | "approved")
            })
        });
        if !has_matching_delivery_gate {
            let action = if manual {
                format!("生成匹配当前交付范围的 {gate} 确认申请")
            } else {
                "生成匹配当前交付范围的交付封存".to_string()
            };
            return Ok(format!(
                "[orx 研究编排] 当前计划（v{}）全部任务均已完成或跳过，但尚未{}。请执行 `orx research package` 检查交付范围，若存在证据或产物变更请通过 `orx research plan --file <path>` 设置 `\"forceRerun\": true` 重新执行受影响任务。",
                plan.version, action
            ));
        }
        if manual {
            return Ok(format!(
                "[orx 研究编排] 当前计划（v{}）全部任务均已完成或跳过{}，系统已自动发起 {} 交付确认申请。请直接向用户总结本次研究的核心结论、证据状态与局限性，并提示用户在人工确认页面处理 {}，在产物页面查看和下载文件；请勿重新调用 `orx research plan` 或派发任务。",
                plan.version, skipped_note, gate, gate
            ));
        }
        return Ok(format!(
            "[orx 研究编排] 当前计划（v{}）全部任务均已完成或跳过{}，系统已自动完成交付封存。请直接向用户总结本次研究的核心结论、证据状态与局限性，并提示用户在产物页面查看和下载文件；请勿重新调用 `orx research plan` 或派发任务。",
            plan.version, skipped_note
        ));
    }
    if let Some(exp_task) = plan.tasks.iter().find(|t| {
        t.state == "pending"
            // Workflow experiment nodes carry kind=experiment and no role; the
            // lead still needs the prepare-run nudge just like the legacy
            // as-experiment-operator task.
            && (t.spec.role == "as-experiment-operator" || t.spec.kind == "experiment")
            && t.run_contract.is_none()
            && t.spec.depends_on.iter().all(|d| {
                study
                    .task(d)
                    .is_ok_and(|dep| matches!(dep.state.as_str(), "completed" | "skipped"))
            })
    }) {
        return Ok(format!(
            "[orx 研究编排] 前置专家任务已自动完成并验收（进度 {done}/{}）。下一环节实验执行任务 `{}` 需要绑定运行契约。请检查代码分支并提交实验代码后，立即执行 `orx research prepare-run {} <experiment-id> --backend <backend>` 申请 G2/G3 审批；请勿重新调用 `orx research plan`。",
            total,
            exp_task.spec.id,
            exp_task.spec.id
        ));
    }
    Ok(format!(
        "[orx 研究编排] 阶段任务已更新（已完成 {done}/{}：[{}]{}）。请查看当前研究状态并继续推进剩余步骤；严禁无故调用 `orx research plan` 重置已有进度。",
        total,
        completed.join(", "),
        skipped_note
    ))
}

pub(crate) struct SpawnRequest {
    pub task: Option<String>,
    pub stdin: bool,
    pub title: Option<String>,
    pub harness: Option<String>,
    pub model: Option<String>,
    pub wake_parent: bool,
    pub research_task: Option<String>,
}

pub(crate) async fn spawn(store: &Store, request: SpawnRequest) -> Result<()> {
    let SpawnRequest {
        task,
        stdin,
        title,
        harness,
        model,
        wake_parent,
        research_task,
    } = request;
    if !crate::local::chat::in_local_session() {
        return Err(anyhow!(
            "`orx agent spawn` is only available inside a local `orx up` agent session."
        ));
    }
    let parent_id = crate::local::chat::launching_chat_session()
        .ok_or_else(|| anyhow!("This agent session has no chat id to spawn from."))?;
    let parent = store
        .get_chat_session(&parent_id)?
        .ok_or_else(|| anyhow!("The current chat session no longer exists."))?;
    let research = store.research_for_session(&parent_id)?;
    if research.is_none() || research_task.is_none() {
        return Err(anyhow!("专家团请使用 orx research dispatch 登记任务"));
    }
    if let (Some(study), Some(task_id)) = (&research, &research_task) {
        if study.session_id != parent_id {
            return Err(anyhow!("只有研究负责人可派发专家任务"));
        }
        let task = study.task(task_id)?;
        if let Some(session) = &task.session_id {
            println!("Existing expert session: {session}");
            return Ok(());
        }
        study.ready(task_id)?;
    }
    let prompt = task_text(task, stdin)?;
    let harness = harness.unwrap_or_else(|| parent.harness.clone());
    if !crate::local::harness::is_chat_harness(&harness) {
        return Err(anyhow!("unknown harness: {harness}"));
    }
    // Settings only carry over when the child runs the same harness; a model or
    // permission-mode id from one CLI is meaningless to another.
    let inherits = harness == parent.harness;
    // The parent is already running on its own harness, so only a switch needs checking.
    if !inherits {
        ensure_installed(&harness).await?;
    }
    let changes_model = model
        .as_deref()
        .is_some_and(|model| parent.model.as_deref() != Some(model));
    // Claude activates Plan through its permission mode, not the plan axis, so
    // clearing `plan_mode` alone would still hand a planning parent's helper a
    // mode that only ever produces a plan.
    let plan_permission =
        crate::local::harness::permission_id_for_mode(&harness, PermissionMode::Plan);
    let title = title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty());
    let session = StoredChatSession {
        id: format!("chat_{}", uuid::Uuid::new_v4()),
        project_id: parent.project_id.clone(),
        harness,
        native_session_id: None,
        // "user" = explicitly chosen, so auto-titling leaves it alone.
        title_source: title.is_some().then(|| "user".to_string()),
        title,
        model: model.or_else(|| inherits.then(|| parent.model.clone()).flatten()),
        service_tier: (inherits && !changes_model)
            .then(|| parent.service_tier.clone())
            .flatten(),
        permission_mode: inherits
            .then(|| parent.permission_mode.clone())
            .flatten()
            .filter(|mode| Some(mode) != plan_permission.as_ref()),
        plan_mode: false,
        plan_reset_pending: false,
        reasoning_level: inherits.then(|| parent.reasoning_level.clone()).flatten(),
        archived: false,
        context_usage_json: None,
        // Freeze only material references; never copy the author's conversation to reviewers.
        bootstrap_context: Some(crate::local::materials::session_context(store, &parent_id)?),
        goal: None,
        // Copilot asks the user before acting; a helper has no user to ask.
        autonomy: None,
        active_leaf_id: None,
        parent_session_id: Some(parent_id.clone()),
        side_parent_session_id: None,
        side_parent_leaf_id: None,
        created_at: now_ms(),
        updated_at: now_ms(),
    };
    // One transaction: a session row without its spawn row is an empty session
    // in the user's sidebar that nothing will ever start.
    // No network awaits inside the writer reservation.
    let tx = reserve_spawn(store, &parent)?;
    store.create_chat_session(&session)?;
    if let (Some(study), Some(task)) = (&research, &research_task) {
        store.research_bind_task(&study.id, task, &session.id)?;
    }
    store.create_chat_spawn(&ChatSpawn {
        session_id: session.id.clone(),
        parent_session_id: parent_id,
        prompt,
        wake_parent,
        attempts: 0,
        finished_at: None,
    })?;
    tx.commit()?;
    println!("Spawned agent session {}.", session.id);
    println!("It starts within a few seconds and works in its own git worktree.");
    if wake_parent {
        println!("This chat will be resumed with its result when it finishes.");
    } else {
        println!("You will NOT be told when it finishes; check its session yourself.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{install_refusal, spawn_refusal, task_text, MAX_LIVE_SPAWNS};
    use crate::commands::up::HarnessInstall;
    use crate::store::StoredChatSession;

    fn parent(parent_session_id: Option<&str>) -> StoredChatSession {
        StoredChatSession {
            id: "chat_parent".into(),
            project_id: "p1".into(),
            harness: "codex".into(),
            native_session_id: None,
            title: None,
            title_source: None,
            model: None,
            service_tier: None,
            permission_mode: None,
            plan_mode: false,
            plan_reset_pending: false,
            reasoning_level: None,
            archived: false,
            context_usage_json: None,
            bootstrap_context: None,
            goal: None,
            autonomy: None,
            active_leaf_id: None,
            parent_session_id: parent_session_id.map(str::to_string),
            side_parent_session_id: None,
            side_parent_leaf_id: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    #[test]
    fn concurrent_dispatches_cannot_consume_the_same_last_slot() {
        use super::{reserve_spawn, ChatSpawn, Store};
        use std::sync::{Arc, Barrier};
        let dir = std::env::temp_dir().join(format!("orx-spawn-cap-{}", uuid::Uuid::new_v4()));
        let store = Store::open_at(dir.clone()).unwrap();
        let spawn = |id: String| ChatSpawn {
            session_id: id,
            parent_session_id: "chat_parent".into(),
            prompt: "task".into(),
            wake_parent: true,
            attempts: 0,
            finished_at: None,
        };
        for i in 0..MAX_LIVE_SPAWNS - 1 {
            store
                .create_chat_spawn(&spawn(format!("existing-{i}")))
                .unwrap();
        }
        let barrier = Arc::new(Barrier::new(2));
        let threads: Vec<_> = (0..2)
            .map(|i| {
                let dir = dir.clone();
                let barrier = barrier.clone();
                std::thread::spawn(move || {
                    let store = Store::open_at(dir).unwrap();
                    barrier.wait();
                    let Ok(tx) = reserve_spawn(&store, &parent(None)) else {
                        return false;
                    };
                    store.create_chat_spawn(&spawn(format!("new-{i}"))).unwrap();
                    tx.commit().unwrap();
                    true
                })
            })
            .collect();
        let admitted = threads
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .filter(|admitted| *admitted)
            .count();
        assert_eq!(admitted, 1);
        assert_eq!(
            store.count_live_chat_spawns("chat_parent").unwrap(),
            MAX_LIVE_SPAWNS
        );
        drop(store);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_spawned_session_may_not_spawn_its_own() {
        let refusal = spawn_refusal(&parent(Some("chat_grandparent")), 0)
            .expect("a spawned session must be refused");
        assert!(refusal.contains("cannot spawn"), "{refusal}");
        // Depth is refused regardless of how few helpers are in flight.
        assert!(spawn_refusal(&parent(None), 0).is_none());
    }

    #[test]
    fn one_session_may_only_run_so_many_helpers_at_once() {
        assert!(spawn_refusal(&parent(None), MAX_LIVE_SPAWNS - 1).is_none());
        let refusal =
            spawn_refusal(&parent(None), MAX_LIVE_SPAWNS).expect("the cap must refuse one more");
        assert!(refusal.contains("in flight"), "{refusal}");
    }

    #[test]
    fn a_task_is_required_and_comes_from_one_place() {
        assert_eq!(
            task_text(Some("  Sweep the literature  ".into()), false).unwrap(),
            "Sweep the literature"
        );
        assert!(task_text(None, false).is_err());
        assert!(task_text(Some("   ".into()), false).is_err());
        // --stdin and a positional together are ambiguous, so neither is used.
        assert!(task_text(Some("from the args".into()), true).is_err());
    }

    #[test]
    fn install_refusal_only_for_a_missing_harness() {
        let info = |installed| HarnessInstall {
            name: "Codex".into(),
            installed,
        };
        assert_eq!(install_refusal("codex", &info(true)), None);
        let missing = install_refusal("codex", &info(false)).unwrap();
        assert!(missing.contains("cannot find Codex"), "{missing}");
        assert!(missing.contains("`--harness codex`"), "{missing}");
    }
}
