//! One-shot drafts for whole workflows: the researcher describes the flow in
//! one sentence, a headless harness child writes a workflow name plus a DAG of
//! expert tasks and control nodes, and the sanitizer turns that into a draft
//! the editor can save and submit. The model only writes the semantic half —
//! which step repeats per item, where a person must decide, where a run may
//! fail and what the fallback is. The mechanical half (list sidecar, verdict
//! gate, route wiring, input bindings, review gates) is derived here so a
//! small model cannot get the dense contracts wrong. Roles must exist locally;
//! the result passes `validate_route_rules` and the plan validator, so a
//! generated draft never fails at submission. No cache: every draft starts
//! from what the user just typed.

use std::collections::{BTreeSet, HashMap, HashSet};

use serde::Deserialize;

use super::draft_support::{
    built_in_picks_for_locale, clip, custom_agent_picks, first_json_object, generation_agent,
    staged, DraftStage, Pick, GENERATION_TIMEOUT,
};
use super::harness::{OneShot, OneShotQuality, OneShotSink};
use crate::error::{anyhow, Result};
use crate::store::research::{
    route_decision_path_for, validate_plan_with_roles, validate_route_rules, PlanInput, RouteSpec,
    TaskSpec, ROUTE_AGENT,
};
use crate::store::Store;

/// 生成上限比校验上限（40）紧：小模型节点越多质量越差，超出的直接拒绝。
/// 控制节点（人工/分流）也占名额。
const MAX_TASKS: usize = 14;
/// 自动绑定输入的条数上限：超过就把最靠前的几条留给专家按需自查。
const MAX_INPUTS: usize = 8;
const NAME_CHARS: usize = 120;
const BRIEF_CHARS: usize = 4000;
const OUTPUTS_PER_TASK: usize = 4;
/// AI 生成的分流最多几条分支：再多模型写不准，人也看不过来。
const MAX_GENERATED_ROUTE_BRANCHES: usize = 4;
const ID_CHARS: usize = 80;
/// 审查链三角色：提交计划时的祖先约束（validate_plan_with_roles），生成时提前把关。
const ROLE_REVIEWER: &str = "as-independent-reviewer";
const ROLE_AUDITOR: &str = "as-quality-citation-auditor";
const ROLE_CURATOR: &str = "as-research-package-curator";
const REVIEW_CHAIN_ROLES: [&str; 3] = [ROLE_REVIEWER, ROLE_AUDITOR, ROLE_CURATOR];

const SYSTEM_PROMPT: &str = "You design reusable research workflows for MobileSci, an AI for \
Science research workspace. You reply with a single JSON object and nothing else.";

/// 一份生成好的流程：任务已是合法 DAG，可直接进 `WorkflowDraftInput`。
pub struct GeneratedWorkflow {
    pub name: String,
    pub tasks: Vec<TaskSpec>,
}

/// 本机可用专家清单（内置 + 自定义），节点只引用这里的 id。
/// store 访问由调用侧包在 spawn_blocking 里。
pub fn agent_inventory_for_locale(
    store: &Store,
    locale: crate::locale::Locale,
) -> Result<Vec<Pick>> {
    let mut agents = built_in_picks_for_locale(locale);
    agents.extend(custom_agent_picks(store)?);
    Ok(agents)
}

#[cfg(test)]
pub fn agent_inventory(store: &Store) -> Result<Vec<Pick>> {
    agent_inventory_for_locale(store, crate::locale::Locale::effective_local())
}

/// 生成一份可通过结构校验的流程草稿。引擎不可用、模型超时或两稿都违反硬约束
/// （清单外的专家、空简报、审查链断链）时返回带可读文案的错误。`on_stage`
/// 在推进到真实节点时回调，调用侧借此把进度广播给前端。
pub async fn generate(
    intent: &str,
    locale: &str,
    agents: &[Pick],
    on_stage: impl Fn(DraftStage) + Send + Sync,
    sink: Option<OneShotSink>,
) -> Result<GeneratedWorkflow> {
    let is_zh = crate::locale::Locale::from_tag(locale) == Some(crate::locale::Locale::ZhCn);
    let (harness, model, reasoning) = generation_agent().await.ok_or_else(|| {
        if is_zh {
            anyhow!("没有可用的对话引擎；请先在对话设置里登录一个引擎")
        } else {
            anyhow!("No available chat engine. Please sign in to an engine in chat settings first.")
        }
    })?;
    let prompt = generation_prompt(intent, locale, agents);
    // 快档位先写一稿：成形比默认档位快四五倍，只是偶尔在分流连线这类机械契约上出错。
    // 校验不过就换默认档位（加档位之前的行为）重来一次，兜住成稿率。
    let tiers = [reasoning.as_deref(), None];
    let attempts = if reasoning.is_some() { 2 } else { 1 };
    let (name, tasks) = write_draft(
        tiers.into_iter().take(attempts),
        |tier| {
            // 引用各抄一份到闭包局部：内层 future 只借这几份引用，不借外层闭包自己。
            let (harness, model, prompt, sink, on_stage) =
                (&harness, &model, &prompt, &sink, &on_stage);
            staged(on_stage, move || async move {
                let request = OneShot {
                    system: SYSTEM_PROMPT,
                    prompt,
                    quality: OneShotQuality::Standard,
                    model: model.as_deref(),
                    reasoning: tier,
                    timeout: GENERATION_TIMEOUT,
                };
                match sink {
                    Some(sink) => harness.one_shot_streaming(request, sink.clone()).await,
                    None => harness.one_shot(request).await,
                }
                .map_err(|e| {
                    if is_zh {
                        anyhow!("引擎调用失败：{e}")
                    } else {
                        anyhow!("Engine call failed: {e}")
                    }
                })
            })
        },
        || {
            // 上一稿作废：清掉画布上的流式预览，别让一份不会采用的草稿挂着重想的那几分钟。
            if let Some(sink) = &sink {
                (sink.on_text)("");
            }
        },
        agents,
    )
    .await?;
    Ok(GeneratedWorkflow { name, tasks })
}

/// 依次按档位试写，某一稿过了校验就返回；都没过返回最后一稿的错误。引擎本身出错
/// （超时、不可用）不换档重试——那不是想得够不够的问题。`restart` 在换档重来前
/// 调用一次。
async fn write_draft<'a, F, Fut>(
    tiers: impl IntoIterator<Item = Option<&'a str>>,
    mut call: F,
    mut restart: impl FnMut(),
    agents: &[Pick],
) -> Result<(String, Vec<TaskSpec>)>
where
    F: FnMut(Option<&'a str>) -> Fut,
    Fut: std::future::Future<Output = Result<String>>,
{
    let mut failure = None;
    let mut first = true;
    for tier in tiers {
        if !first {
            restart();
        }
        first = false;
        match call(tier).await {
            Ok(raw) => match parse_draft(&raw, agents) {
                Ok(draft) => return Ok(draft),
                Err(error) => failure = Some(error),
            },
            Err(error) => return Err(error),
        }
    }
    Err(failure.unwrap_or_else(|| anyhow!("模型没有返回有效的工作流草稿；请重试或换个说法")))
}

/// 流式正文里是否已经有一份完整草稿。生成请求带上它：模型写完 JSON 后常接着写
/// 几百到几千字的说明，偶尔还会把整份草稿再写一遍，这些都不进成稿，没必要等。
pub fn reply_complete(text: &str) -> bool {
    parse_first_workflow(text).is_some()
}

fn generation_prompt(intent: &str, locale: &str, agents: &[Pick]) -> String {
    let mut out = format!(
        "Design ONE reusable research workflow of expert tasks for this request:\n{intent}\n\n\
         LANGUAGE — read this first: every piece of text a person will read (the workflow \
         \"name\" and every task \"brief\", control nodes included) MUST be written in the \
         language with IETF tag \"{locale}\" — the same language as the request above. Do not \
         answer them in English just because these instructions are in English. Only \"id\", \
         \"role\", \"kind\", \"reads\" and \"outputs\" stay in ASCII.\n\n\
         Rules:\n\
         - \"name\": a short title for this workflow, at most 30 characters, in the language \
         with IETF tag \"{locale}\" (for example a literature review is \"文献综述流程\").\n\
         - \"tasks\": 3 to 10 expert steps plus the control nodes described below; at most 14 \
         nodes in total, a hard limit (count before replying; a longer list is rejected). Prefer \
         the smallest structure that covers the real risks.\n\
         - \"id\": short and stable, ASCII letters/digits/underscores/hyphens only (like \"task-1\").\n\
         - \"role\": the expert doing this step, picked ONLY from the role list below. Control \
         nodes have no role.\n\
         - \"brief\": 2-4 sentences in the language with IETF tag \"{locale}\", specific to \
         this request: what the step reads, what it does, what it produces. Generic step \
         descriptions that would fit any workflow are wrong. For a human task the brief is \
         what the researcher sees, so write it as an instruction.\n\
         - \"dependsOn\": ids of the tasks that must finish before this step (ordering); [] when \
         it starts the flow. The graph must stay acyclic; every task should be reachable from a \
         start.\n\
         - \"reads\": the exact upstream output paths this step directly reads, copied from the \
         producing task's \"outputs\" (for example \"task-1/papers.md\"); [] when it reads no \
         upstream file. List every file the brief names, even when the producer is only an \
         indirect ancestor — the runtime binds each listed file as an input as long as its \
         producer is upstream, and only adds a \"dependsOn\" edge when no upstream path \
         exists yet. Never add \"dependsOn\" edges just to make a file readable.\n\
         - \"outputs\": one or two relative file paths starting with the task id, like \
         \"{{id}}/result.md\"; unique across the whole workflow; no leading \"/\", no \"..\".\n\
         - Do NOT write \"inputs\": they are derived automatically from \"reads\" and the \
         tasks before this step.\n\
         - Ordering: discovery and analysis steps come first; synthesis, writing, review, \
         audit, and packaging steps come last.\n\
         - Review chain: \"as-independent-reviewer\" needs at least one prerequisite outside \
         the reviewer/auditor/curator trio; \"as-quality-citation-auditor\" must come after \
         \"as-independent-reviewer\"; \"as-research-package-curator\" must come after \
         \"as-quality-citation-auditor\" (directly or transitively).\n\n\
         CONTROL NODES — use one only when the pattern clearly applies:\n\
         - A decision only the researcher can make (which papers to reproduce, which scheme to \
         adopt) and the rest of the flow depends on it: emit \"kind\":\"human\" with no \
         \"role\", a short \"brief\" and exactly one \"outputs\" path. Put it right BEFORE the \
         expensive or irreversible work it governs, never at the end. At most two.\n\
         - A step needs a judgment that depends on this field (is the evidence sufficient? is \
         the result credible? which kind of material is this?) and the next steps differ by the \
         answer: emit \"kind\":\"route\" with no \"role\"/\"outputs\", a short \"brief\" as the \
         node name, and \"route\":{{\"criteria\":\"2-4 sentences: what to check in the upstream \
         outputs and which NEXT TASK to run — name every option task by its exact id in 「」, \
         one condition per task, the LAST one a catch-all for none of the above\"}}. The route \
         takes the step it judges as its direct prerequisite; a flow-control agent reads that \
         step's outputs and picks exactly one of the tasks that directly follow the route. \
         Every task right after the route lists the route's own id in \"dependsOn\" (not only \
         the step it judges); those tasks are the options: give 2 to 4 of them, one per outcome, \
         and name every one in the criteria. At most two.\n\
         - Route shape, exactly: the route node {{\"id\":\"fork\",\"kind\":\"route\",\"dependsOn\":[\"task-3\"],\
         \"route\":{{\"criteria\":\"...\"}}}}, then 2 to 4 option tasks with \
         \"dependsOn\":[\"fork\"], then (optional) one merge task with \
         \"dependsOn\":[\"<an option task from each outcome>\"] and never the route itself. \
         An outcome that only continues to the shared next step still needs an option task of \
         its own (a short analysis or a confirmation step).\n\
         - \"approve\":true on an expert task adds a short confirmation checkpoint after it. \
         Prefer it over a human task when nobody has to produce content, only to approve.\n\
         - Do not add control nodes the request does not need; no empty forks.\n\
         - Reply with a single JSON object with keys \"name\" and \"tasks\", and nothing else.\n\n\
         ## Available agent roles (pick \"role\" only from this list)\n"
    );
    for agent in agents.iter().take(50) {
        out.push_str(&format!(
            "- {} | {} — {}\n",
            agent.key,
            agent.name,
            clip(&agent.description, 160)
        ));
    }
    out
}

#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RawWorkflow {
    name: String,
    tasks: Vec<RawTask>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawTask {
    id: String,
    role: String,
    brief: String,
    depends_on: Vec<String>,
    /// 这一步直接读取的上游产物路径（从上游任务的 outputs 原样复制）。
    /// 产出它的任务只需是本任务的上游：已是祖先就不补边，连线只表达执行顺序。
    reads: Vec<String>,
    outputs: Vec<String>,
    /// 空或 "agent" 为专家任务；"human" / "route" 为控制节点。
    kind: String,
    /// 专家任务完成后停一次等主理人确认。
    approve: bool,
    route: Option<RawRoute>,
}

/// 智能体判断的分流：模型只写判断标准，选项是直连的下游任务。
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawRoute {
    criteria: String,
}

/// 模型输出 → 合法 DAG。容忍代码围栏与前后杂文；逐层消毒：
/// 非法 id 改名（引用跟随）、清单外专家与空简报整稿拒绝、产物路径兜底与全局去重、
/// 悬空/自引用依赖丢弃、增量破环，最后按审查链祖先规则把关。
fn parse_draft(raw: &str, agents: &[Pick]) -> Result<(String, Vec<TaskSpec>)> {
    // 只认第一段能反序列化的完整对象：模型偶尔把整份草稿输出两遍，或先说一段
    // 不完整的草稿再重来。取“首尾花括号”会把两段 JSON 拼在一起而解析失败。
    let Some(raw) = parse_first_workflow(raw) else {
        return Err(anyhow!("模型没有返回有效的工作流草稿；请重试或换个说法"));
    };
    let name = clip(raw.name.trim(), NAME_CHARS);
    if name.is_empty() {
        return Err(anyhow!("模型没有给出工作流名称；请重试或换个说法"));
    }
    if raw.tasks.is_empty() {
        return Err(anyhow!("模型没有给出任何任务；请重试或换个说法"));
    }
    if raw.tasks.len() > MAX_TASKS {
        return Err(anyhow!(
            "模型给出了 {} 个任务，超出上限 {MAX_TASKS}；请重试并描述得更聚焦",
            raw.tasks.len()
        ));
    }
    let roles: HashSet<&str> = agents.iter().map(|agent| agent.key.as_str()).collect();

    // 非法 id 字符替换为 '-'，空 id 按序号兜底，撞名加后缀。
    // 依赖引用按原始 id 改写：原始 id → 下标（重复的原始 id 指向首个）。
    let mut ids: Vec<String> = Vec::with_capacity(raw.tasks.len());
    let mut used: HashSet<String> = HashSet::new();
    let mut raw_index_of: HashMap<&str, usize> = HashMap::new();
    for (index, task) in raw.tasks.iter().enumerate() {
        let sanitized: String = task
            .id
            .trim()
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '-'
                }
            })
            .collect();
        let base = clip(sanitized.trim_matches('-'), ID_CHARS);
        let mut id = if base.is_empty() {
            format!("task-{}", index + 1)
        } else {
            base
        };
        let mut suffix = 2;
        let stem = id.clone();
        while !used.insert(id.clone()) {
            id = format!("{stem}-{suffix}");
            suffix += 1;
        }
        ids.push(id);
        raw_index_of.entry(task.id.trim()).or_insert(index);
    }

    let mut tasks: Vec<TaskSpec> = Vec::with_capacity(raw.tasks.len());
    let mut seen_outputs: HashSet<String> = HashSet::new();
    for (index, raw_task) in raw.tasks.iter().enumerate() {
        let id = ids[index].clone();
        let brief = clip(raw_task.brief.trim(), BRIEF_CHARS);
        let kind = raw_task.kind.trim().to_ascii_lowercase();
        let mut spec = TaskSpec {
            id: id.clone(),
            role: String::new(),
            brief: brief.clone(),
            depends_on: Vec::new(),
            outputs: Vec::new(),
            force_rerun: false,
            inputs: Vec::new(),
            requires_approval: false,
            gate_downstream: false,
            max_rework: 0,
            kind: String::new(),
            route: None,
            route_branch: String::new(),
            wait_for: String::new(),
            retired_for_each: None,
            retired_wait_step: None,
        };
        // 模型偶尔把专家任务写成 "task"：和留空一样按专家任务处理。
        match kind.as_str() {
            "" | "agent" | "task" => {
                if brief.is_empty() {
                    return Err(anyhow!("任务「{id}」缺少工作说明；请重试或换个说法"));
                }
                let role = raw_task.role.trim();
                if role.is_empty() || !roles.contains(role) {
                    return Err(anyhow!(
                        "任务「{id}」引用了清单之外的专家「{}」；请重试或换个说法",
                        raw_task.role.trim()
                    ));
                }
                spec.role = role.to_string();
                spec.outputs = raw_task
                    .outputs
                    .iter()
                    .filter_map(|output| safe_relative(output))
                    .map(|output| unique_output(&output, &mut seen_outputs))
                    .take(OUTPUTS_PER_TASK)
                    .collect();
                if spec.outputs.is_empty() {
                    spec.outputs =
                        vec![unique_output(&format!("{id}/result.md"), &mut seen_outputs)];
                }
                spec.requires_approval = raw_task.approve;
            }
            "human" => {
                // 人工任务由主理人亲自完成：提交即产出，不选专家、不叠加确认。
                if brief.is_empty() {
                    return Err(anyhow!(
                        "人工任务「{id}」缺少给主理人的说明；请重试或换个说法"
                    ));
                }
                spec.kind = "human".into();
                let output = raw_task
                    .outputs
                    .iter()
                    .filter_map(|output| safe_relative(output))
                    .next()
                    .map(|output| unique_output(&output, &mut seen_outputs))
                    .unwrap_or_else(|| {
                        unique_output(&format!("{id}/decision.md"), &mut seen_outputs)
                    });
                spec.outputs = vec![output];
            }
            "route" => {
                // 智能体判断的分流：模型只写判断标准；选项是直连的下游任务，
                // 判断记录是它声明的唯一产物。
                spec.kind = "route".into();
                if spec.brief.is_empty() {
                    spec.brief = "条件分流".into();
                }
                let raw_route = raw_task.route.clone().unwrap_or_default();
                let criteria = clip(raw_route.criteria.trim(), BRIEF_CHARS);
                if criteria.is_empty() {
                    return Err(anyhow!("分流节点「{id}」缺少判断标准；请重试或换个说法"));
                }
                spec.route = Some(RouteSpec {
                    on: ROUTE_AGENT.into(),
                    criteria,
                    ..Default::default()
                });
                spec.outputs = vec![unique_output(
                    &route_decision_path_for(&id),
                    &mut seen_outputs,
                )];
            }
            other => {
                return Err(anyhow!(
                    "任务「{id}」用了暂不支持自动生成的节点类型「{other}」；复现实验请在画布上手动添加"
                ));
            }
        }
        tasks.push(spec);
    }

    // 专家任务的 reads：说明里点名要读的文件，产出它的任务必须是本任务的上游，
    // 运行时才会把文件绑定成输入；已经是祖先的不再补直接前置，画布连线只表达顺序。
    let owner_of_output: HashMap<String, usize> = tasks
        .iter()
        .enumerate()
        .flat_map(|(index, task)| {
            task.outputs
                .iter()
                .map(move |output| (output.clone(), index))
        })
        .collect();
    // 依赖改写：优先按原始 id 解析，退而按改名后的 id（模型直接写了规范 id 时），
    // 丢悬空与自引用，去重保序；以下标表示。
    let new_index_of: HashMap<&str, usize> = tasks
        .iter()
        .enumerate()
        .map(|(index, task)| (task.id.as_str(), index))
        .collect();
    // reads 里的路径先精确匹配产物，再按唯一文件名兜底；模型误写任务 id 时读该任务的全部产物。
    let read_owners: Vec<Vec<usize>> = raw
        .tasks
        .iter()
        .enumerate()
        .map(|(index, raw_task)| {
            let mut owners = Vec::new();
            for read in &raw_task.reads {
                let read = read.trim();
                if read.is_empty() {
                    continue;
                }
                let basename_owner = || {
                    let base = read.rsplit('/').next().unwrap_or(read);
                    let mut found = None;
                    let mut count = 0usize;
                    for (candidate, task) in tasks.iter().enumerate() {
                        if task
                            .outputs
                            .iter()
                            .any(|output| output.rsplit('/').next() == Some(base))
                        {
                            found = Some(candidate);
                            count += 1;
                        }
                    }
                    if count == 1 {
                        found
                    } else {
                        None
                    }
                };
                let owner = owner_of_output
                    .get(read)
                    .copied()
                    .or_else(basename_owner)
                    .or_else(|| new_index_of.get(read).copied());
                if let Some(owner) = owner {
                    if owner != index && !owners.contains(&owner) {
                        owners.push(owner);
                    }
                }
            }
            owners
        })
        .collect();
    let mut deps: Vec<Vec<usize>> = vec![Vec::new(); tasks.len()];
    for (index, raw_task) in raw.tasks.iter().enumerate() {
        for dep in &raw_task.depends_on {
            let dep = dep.trim();
            let Some(&target) = raw_index_of.get(dep).or_else(|| new_index_of.get(dep)) else {
                continue;
            };
            if target != index && !deps[index].contains(&target) {
                deps[index].push(target);
            }
        }
    }
    // 增量破环：按数组顺序接受依赖边，会成环的边直接丢弃，保证产出可校验的 DAG。
    let mut downstream: Vec<BTreeSet<usize>> = vec![BTreeSet::new(); tasks.len()];
    for index in 0..tasks.len() {
        for &target in &deps[index] {
            if reaches(&downstream, index, target) {
                continue;
            }
            downstream[target].insert(index);
            tasks[index].depends_on.push(ids[target].clone());
        }
    }
    // 直接读取的产物：生产者只需成为上游。已经是祖先（经由其他前置可达）就不补边；
    // 补边会成环的按既有破环策略丢弃，该文件的绑定随之跳过。
    for (index, owners) in read_owners.iter().enumerate() {
        for &owner in owners {
            if owner == index
                || reaches(&downstream, owner, index)
                || reaches(&downstream, index, owner)
            {
                continue;
            }
            downstream[owner].insert(index);
            tasks[index].depends_on.push(ids[owner].clone());
        }
    }
    // 模型写出的传递冗余依赖（前置已经由其他前置可达）会在画布上画出平行的重复线：
    // 落稿前统一剔除，生成稿天生就是化简过的。分流节点的出线是选项声明，不动。
    let index_of: HashMap<String, usize> = tasks
        .iter()
        .enumerate()
        .map(|(index, task)| (task.id.clone(), index))
        .collect();
    for index in 0..tasks.len() {
        let direct: Vec<usize> = tasks[index]
            .depends_on
            .iter()
            .filter_map(|dep| index_of.get(dep.as_str()).copied())
            .collect();
        let kept: Vec<String> = tasks[index]
            .depends_on
            .iter()
            .filter(|dep| {
                let owner = index_of[dep.as_str()];
                let redundant = tasks[owner].kind != "route"
                    && direct
                        .iter()
                        .any(|&other| other != owner && reaches(&downstream, owner, other));
                if redundant {
                    downstream[owner].remove(&index);
                }
                !redundant
            })
            .cloned()
            .collect();
        tasks[index].depends_on = kept;
    }

    // 选项数量：每个分流节点的直连下游任务就是它的选项（2–4 个），
    // 数量不对直接报错，不猜、不补。
    for index in 0..tasks.len() {
        if tasks[index].kind != "route" {
            continue;
        }
        let options = tasks
            .iter()
            .enumerate()
            .filter(|(child, task)| *child != index && task.depends_on.contains(&tasks[index].id))
            .count();
        if !(2..=MAX_GENERATED_ROUTE_BRANCHES).contains(&options) {
            return Err(anyhow!(
                "分流节点「{}」需要 2–{} 个直连下游任务作为选项；请重试或手动调整",
                tasks[index].brief,
                MAX_GENERATED_ROUTE_BRANCHES
            ));
        }
    }

    // 输入绑定由系统补齐，不再依赖直接连线：直接前置产出的文件、说明里点名要读的
    // 上游产物（reads 的生产者已是祖先）、以及智能体分流的前置产物（选项任务经由分流
    // 与它们相连，天然是祖先）都登记为输入，派发时注入并核对哈希。
    // 智能体判断的分流同样绑定：流程管控智能体按这些材料在下游任务里选。
    let dep_outputs: HashMap<String, Vec<String>> = tasks
        .iter()
        .map(|task| {
            // 判断记录只给流程看，不作为下游专家的必读输入。
            let judged = task
                .route
                .as_ref()
                .is_some_and(|route| route.is_agent_judged());
            (
                task.id.clone(),
                if judged {
                    Vec::new()
                } else {
                    task.outputs.clone()
                },
            )
        })
        .collect();
    // 智能体判断的分流 → 它自己的前置：选项任务的材料来自这些祖先任务。
    let route_upstream: HashMap<String, Vec<String>> = tasks
        .iter()
        .filter(|task| {
            task.kind == "route"
                && task
                    .route
                    .as_ref()
                    .is_some_and(|route| route.is_agent_judged())
        })
        .map(|task| (task.id.clone(), task.depends_on.clone()))
        .collect();
    for (index, task) in tasks.iter_mut().enumerate() {
        let judged_route = task.kind == "route"
            && task
                .route
                .as_ref()
                .is_some_and(|route| route.is_agent_judged());
        if !matches!(task.kind.as_str(), "" | "agent") && !judged_route {
            continue;
        }
        let mut sources: Vec<String> = task.depends_on.clone();
        // 点名要读的文件：生产者可能只经由其他前置可达，产物照样绑定。
        for &owner in &read_owners[index] {
            if reaches(&downstream, owner, index) && !sources.contains(&ids[owner]) {
                sources.push(ids[owner].clone());
            }
        }
        // 分流选项：分流节点自己不产出文件，它前置的产物就是选项任务要读的材料。
        for dep in task.depends_on.clone() {
            for upstream in route_upstream.get(&dep).into_iter().flatten() {
                if !sources.contains(upstream) {
                    sources.push(upstream.clone());
                }
            }
        }
        let mut inputs: Vec<String> = Vec::new();
        for source in &sources {
            for output in dep_outputs.get(source).into_iter().flatten() {
                if !inputs.iter().any(|existing| existing == output) {
                    inputs.push(output.clone());
                }
            }
        }
        inputs.truncate(MAX_INPUTS);
        task.inputs = inputs;
    }

    // 审查链沿用内置文献综述模板的控制：审稿阻塞自动返工上游（最多 2 轮），
    // 审计阻塞暂停下游交给主理人。生成稿不再出现“审出问题却没人改”。
    for task in &mut tasks {
        if !matches!(task.kind.as_str(), "" | "agent")
            || task.depends_on.is_empty()
            || task.outputs.is_empty()
        {
            continue;
        }
        match task.role.as_str() {
            ROLE_REVIEWER => {
                task.gate_downstream = true;
                task.max_rework = 2;
            }
            ROLE_AUDITOR => task.gate_downstream = true,
            _ => {}
        }
    }

    check_review_chain(&tasks)?;
    validate_route_rules(&tasks).map_err(|e| anyhow!("生成的流程还不能直接使用：{e}"))?;
    let plan = PlanInput {
        workflow: None,
        summary: "AI 生成的流程草稿".into(),
        tasks: tasks.clone(),
    };
    // 与“在对话中使用”走同一条提交路径：保存成方法后由主理人显式选用，
    // 因此按 explicit_method 校验（自定义编排不强制三人审查链）。
    validate_plan_with_roles(&plan, "team", true, |role| {
        if roles.contains(role) {
            Ok(())
        } else {
            Err(anyhow!("清单之外的专家：{role}"))
        }
    })
    .map_err(|e| anyhow!("生成的流程还不能直接使用：{e}"))?;
    Ok((name, tasks))
}

/// 依次尝试文本里的完整花括号对象，返回第一份有名字、有任务的草稿。
/// 从每个 `{` 起点重试，前半段被截断或只是一份空壳时也能落到后一份完整草稿。
fn parse_first_workflow(text: &str) -> Option<RawWorkflow> {
    let mut offset = 0;
    while let Some(relative) = text[offset..].find('{') {
        let start = offset + relative;
        offset = start + 1;
        let Some(object) = first_json_object(&text[start..]) else {
            continue;
        };
        let Ok(mut value) = serde_json::from_str::<serde_json::Value>(object) else {
            continue;
        };
        drop_nulls(&mut value);
        let Ok(workflow) = serde_json::from_value::<RawWorkflow>(value) else {
            continue;
        };
        if !workflow.name.trim().is_empty() && !workflow.tasks.is_empty() {
            return Some(workflow);
        }
    }
    None
}

/// 模型偶尔把可选字段写成 null（如人工任务的 `"role": null`）。serde 的 `default` 只管字段
/// 缺失，不管显式 null，所以先递归丢掉值为 null 的成员，再按缺省值反序列化。
fn drop_nulls(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            map.retain(|_, value| !value.is_null());
            for value in map.values_mut() {
                drop_nulls(value);
            }
        }
        serde_json::Value::Array(items) => items.iter_mut().for_each(drop_nulls),
        _ => {}
    }
}

/// `from` 能否沿 downstream 边到达 `target`（不含空步；自环因此也被拦下）。
fn reaches(downstream: &[BTreeSet<usize>], from: usize, target: usize) -> bool {
    let mut seen = HashSet::new();
    let mut stack = vec![from];
    while let Some(node) = stack.pop() {
        if !seen.insert(node) {
            continue;
        }
        for next in &downstream[node] {
            if *next == target {
                return true;
            }
            stack.push(*next);
        }
    }
    false
}

/// 审查链祖先规则：与提交时的 validate_plan_with_roles 对齐，别把问题留到提交。
fn check_review_chain(tasks: &[TaskSpec]) -> Result<()> {
    let index_of: HashMap<&str, usize> = tasks
        .iter()
        .enumerate()
        .map(|(index, task)| (task.id.as_str(), index))
        .collect();
    let ancestors_of = |index: usize| -> Vec<usize> {
        let mut seen = HashSet::new();
        let mut stack: Vec<usize> = tasks[index]
            .depends_on
            .iter()
            .filter_map(|dep| index_of.get(dep.as_str()).copied())
            .collect();
        while let Some(node) = stack.pop() {
            if !seen.insert(node) {
                continue;
            }
            for dep in &tasks[node].depends_on {
                if let Some(&pos) = index_of.get(dep.as_str()) {
                    stack.push(pos);
                }
            }
        }
        seen.into_iter().collect()
    };
    for (index, task) in tasks.iter().enumerate() {
        let ancestor_roles: Vec<&str> = ancestors_of(index)
            .into_iter()
            .map(|ancestor| tasks[ancestor].role.as_str())
            .collect();
        if task.role == ROLE_REVIEWER
            && !ancestor_roles
                .iter()
                .any(|role| !REVIEW_CHAIN_ROLES.contains(role))
        {
            return Err(anyhow!(
                "任务「{}」（独立审稿）需要有三人组（审稿/审计/归档）之外的前置任务；请重试或手动调整依赖",
                task.id
            ));
        }
        if task.role == ROLE_AUDITOR && !ancestor_roles.contains(&ROLE_REVIEWER) {
            return Err(anyhow!(
                "任务「{}」（引用审计）需要以独立审稿为前置（直接或间接）；请重试或手动调整依赖",
                task.id
            ));
        }
        if task.role == ROLE_CURATOR && !ancestor_roles.contains(&ROLE_AUDITOR) {
            return Err(anyhow!(
                "任务「{}」（研究包归档）需要以引用审计为前置（直接或间接）；请重试或手动调整依赖",
                task.id
            ));
        }
    }
    Ok(())
}

/// 相对路径消毒：空、绝对路径、含 `..`/`\`/`:` 的一律丢弃。
fn safe_relative(path: &str) -> Option<String> {
    let path = path.trim().trim_start_matches('/');
    if path.is_empty() || path.contains("..") || path.contains('\\') || path.contains(':') {
        return None;
    }
    Some(path.to_string())
}

/// 全局产物去重：撞名时在最后一段插入 `-2`/`-3` 后缀。
fn unique_output(path: &str, seen: &mut HashSet<String>) -> String {
    let mut candidate = path.to_string();
    let mut suffix = 2;
    while !seen.insert(candidate.clone()) {
        candidate = match path.rsplit_once('.') {
            Some((stem, ext)) if !stem.rsplit('/').next().unwrap_or(stem).contains('.') => {
                format!("{stem}-{suffix}.{ext}")
            }
            _ => format!("{path}-{suffix}"),
        };
        suffix += 1;
    }
    candidate
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(key: &str) -> Pick {
        Pick {
            key: key.to_string(),
            name: key.to_string(),
            description: String::new(),
        }
    }

    fn agents() -> Vec<Pick> {
        vec![
            agent("as-literature-researcher"),
            agent("as-research-synthesizer"),
            agent("as-experiment-operator"),
            agent("as-independent-reviewer"),
            agent("as-quality-citation-auditor"),
            agent("as-research-package-curator"),
        ]
    }

    #[test]
    fn parse_tolerates_fences_and_prose() {
        let raw = "好的：\n```json\n{\"name\":\" 文献综述流程 \",\"tasks\":[\
                   {\"id\":\"task-1\",\"role\":\"as-literature-researcher\",\"brief\":\" 检索并筛选文献。 \",\
                   \"dependsOn\":[],\"outputs\":[\"task-1/papers.md\"]},\
                   {\"id\":\"task-2\",\"role\":\"as-research-synthesizer\",\"brief\":\" 综合成报告。 \",\
                   \"dependsOn\":[\"task-1\"],\"outputs\":[\"task-2/report.md\"]}]}\n```\n完毕。";
        let (name, tasks) = parse_draft(raw, &agents()).unwrap();
        assert_eq!(name, "文献综述流程");
        assert_eq!(tasks.len(), 2);
        assert_eq!(tasks[1].depends_on, vec!["task-1"]);
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn reads_bind_ancestor_outputs_without_extra_edges() {
        // 说明里点名要读的产物，生产者已经是上游（经由其他前置可达）时不再补边：
        // 输入按祖先绑定，连线只表达执行顺序。
        let raw = r#"{"name":"n","tasks":[
            {"id":"scan","role":"as-literature-researcher","brief":"检索","outputs":["scan/papers.md"]},
            {"id":"read","role":"as-research-synthesizer","brief":"深读","dependsOn":["scan"],"outputs":["read/cards.md"]},
            {"id":"run","role":"as-experiment-operator","brief":"复现","dependsOn":["read"],"outputs":["run/log.md"]},
            {"id":"write","role":"as-research-synthesizer","brief":"写作","dependsOn":["run"],
             "reads":["read/cards.md","run/log.md"],"outputs":["write/slides.md"]}]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        let write = tasks.iter().find(|task| task.id == "write").unwrap();
        assert_eq!(write.depends_on, vec!["run"]);
        // 输入按上游绑定：证据卡（间接祖先的产物）和运行日志都能绑定。
        assert!(write.inputs.contains(&"read/cards.md".to_string()));
        assert!(write.inputs.contains(&"run/log.md".to_string()));
    }

    #[test]
    fn generated_drafts_drop_transitively_redundant_dependencies() {
        // 模型多写了 a→c：a 已经由 b 在 c 上游，落稿前剔除，画布不出现平行重复线。
        let raw = r#"{"name":"n","tasks":[
            {"id":"a","role":"as-literature-researcher","brief":"b","outputs":["a/o.md"]},
            {"id":"b","role":"as-research-synthesizer","brief":"b","dependsOn":["a"],"outputs":["b/o.md"]},
            {"id":"c","role":"as-research-synthesizer","brief":"b","dependsOn":["b","a"],"outputs":["c/o.md"]}]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        let c = tasks.iter().find(|task| task.id == "c").unwrap();
        assert_eq!(c.depends_on, vec!["b"]);
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn reads_add_the_producer_when_it_is_not_an_ancestor() {
        // 生产者与任务之间没有任何路径时仍要补边：先保证顺序，输入才存在。
        let raw = r#"{"name":"n","tasks":[
            {"id":"scan","role":"as-literature-researcher","brief":"检索","outputs":["scan/papers.md"]},
            {"id":"read","role":"as-research-synthesizer","brief":"深读","outputs":["read/cards.md"]},
            {"id":"write","role":"as-research-synthesizer","brief":"写作","dependsOn":["scan"],
             "reads":["read/cards.md"],"outputs":["write/slides.md"]}]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        let write = tasks.iter().find(|task| task.id == "write").unwrap();
        assert!(write.depends_on.contains(&"read".to_string()));
        assert!(write.inputs.contains(&"read/cards.md".to_string()));
    }

    #[test]
    fn reads_resolve_a_unique_output_basename() {
        let raw = r#"{"name":"n","tasks":[
            {"id":"scan","role":"as-literature-researcher","brief":"检索","outputs":["scan/papers.md"]},
            {"id":"read","role":"as-research-synthesizer","brief":"深读","dependsOn":["scan"],"outputs":["read/cards.md"]},
            {"id":"write","role":"as-research-synthesizer","brief":"写作","dependsOn":["read"],"reads":["cards.md"],"outputs":["write/slides.md"]}]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        let write = tasks.iter().find(|task| task.id == "write").unwrap();
        assert!(write.depends_on.contains(&"read".to_string()));
    }

    #[test]
    fn invalid_ids_are_renamed_and_refs_follow() {
        let raw = r#"{"name":"n","tasks":[
            {"id":"任务 1","role":"as-literature-researcher","brief":"b","outputs":["o1"]},
            {"id":"task-2","role":"as-research-synthesizer","brief":"b","dependsOn":["任务 1"],"outputs":["o2"]}]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        // 中文字符逐个替换成 '-' 后再裁掉首尾横线，得到合法 id "1"；依赖引用跟随改名。
        assert_eq!(tasks[0].id, "1");
        assert_eq!(tasks[1].depends_on, vec!["1"]);
    }

    #[test]
    fn unknown_role_or_empty_brief_rejects_the_draft() {
        let raw =
            r#"{"name":"n","tasks":[{"id":"a","role":"as-ghost","brief":"b","outputs":["o"]}]}"#;
        let error = parse_draft(raw, &agents()).unwrap_err().to_string();
        assert!(error.contains("清单之外的专家"));
        let raw = r#"{"name":"n","tasks":[{"id":"a","role":"as-literature-researcher","brief":"  ","outputs":["o"]}]}"#;
        assert!(parse_draft(raw, &agents()).is_err());
    }

    #[test]
    fn outputs_are_defaulted_sanitized_and_globally_deduped() {
        let raw = r#"{"name":"n","tasks":[
            {"id":"task-1","role":"as-literature-researcher","brief":"b","dependsOn":[],"outputs":["/abs.md","../up.md","a\\b.md","c:d.md","  ","ok.md"]},
            {"id":"task-2","role":"as-research-synthesizer","brief":"b","dependsOn":["task-1"],"outputs":["ok.md"]}]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        // 开头 "/" 被裁掉后是合法相对路径，保留；`..`、`\`、`:` 与空白被丢弃。
        // 因为至少留下了一个产物，不触发兜底。
        assert_eq!(tasks[0].outputs, vec!["abs.md", "ok.md"]);
        // 第二个任务的 "ok.md" 全局撞名，自动加后缀。
        assert_eq!(tasks[1].outputs, vec!["ok-2.md"]);
    }

    #[test]
    fn all_outputs_unsafe_falls_back_to_id_result() {
        // 产物缺失、或全是非法路径时，兜底为 {id}/result.md。
        let raw = r#"{"name":"n","tasks":[
            {"id":"task-1","role":"as-literature-researcher","brief":"b","outputs":["../up.md","c:d.md"]},
            {"id":"task-2","role":"as-research-synthesizer","brief":"b","dependsOn":["task-1"]}]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        assert_eq!(tasks[0].outputs, vec!["task-1/result.md"]);
        assert_eq!(tasks[1].outputs, vec!["task-2/result.md"]);
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn duplicate_ids_get_suffixes() {
        let raw = r#"{"name":"n","tasks":[
            {"id":"step","role":"as-literature-researcher","brief":"b","outputs":["a.md"]},
            {"id":"step","role":"as-research-synthesizer","brief":"b","outputs":["b.md"]},
            {"id":"","role":"as-research-synthesizer","brief":"b","outputs":["c.md"]}]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        assert_eq!(
            tasks
                .iter()
                .map(|task| task.id.as_str())
                .collect::<Vec<_>>(),
            vec!["step", "step-2", "task-3"]
        );
    }

    #[test]
    fn too_many_tasks_is_rejected() {
        let tasks: Vec<String> = (0..15)
            .map(|n| {
                format!(
                    r#"{{"id":"t{n}","role":"as-literature-researcher","brief":"b","outputs":["t{n}/o.md"]}}"#
                )
            })
            .collect();
        let raw = format!(r#"{{"name":"n","tasks":[{}]}}"#, tasks.join(","));
        let error = parse_draft(&raw, &agents()).unwrap_err().to_string();
        assert!(error.contains("超出上限"));
    }

    #[test]
    fn dangling_and_self_deps_are_dropped() {
        let raw = r#"{"name":"n","tasks":[
            {"id":"a","role":"as-literature-researcher","brief":"b","dependsOn":["ghost","a"],"outputs":["o-a"]},
            {"id":"b","role":"as-research-synthesizer","brief":"b","dependsOn":["a","a"],"outputs":["o-b"]}]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        assert_eq!(tasks[0].depends_on, Vec::<String>::new());
        assert_eq!(tasks[1].depends_on, vec!["a"]);
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn cycles_are_broken_incrementally() {
        let raw = r#"{"name":"n","tasks":[
            {"id":"a","role":"as-literature-researcher","brief":"b","dependsOn":["b"],"outputs":["o-a"]},
            {"id":"b","role":"as-research-synthesizer","brief":"b","dependsOn":["a"],"outputs":["o-b"]}]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        // 按数组顺序接受边：b 依赖 a 保留，a 依赖 b 成环被丢——仍是合法 DAG。
        let total: usize = tasks.iter().map(|task| task.depends_on.len()).sum();
        assert_eq!(total, 1);
        assert_eq!(tasks[0].depends_on, vec!["b"]);
        assert_eq!(tasks[1].depends_on, Vec::<String>::new());
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn review_chain_rules_reject_violations() {
        // 审计没有审稿祖先。
        let raw = r#"{"name":"n","tasks":[
            {"id":"a","role":"as-literature-researcher","brief":"b","outputs":["o-a"]},
            {"id":"b","role":"as-quality-citation-auditor","brief":"b","dependsOn":["a"],"outputs":["o-b"]}]}"#;
        let error = parse_draft(raw, &agents()).unwrap_err().to_string();
        assert!(error.contains("独立审稿"));
        // 归档缺审计祖先。
        let raw = r#"{"name":"n","tasks":[
            {"id":"a","role":"as-literature-researcher","brief":"b","outputs":["o-a"]},
            {"id":"b","role":"as-research-package-curator","brief":"b","dependsOn":["a"],"outputs":["o-b"]}]}"#;
        let error = parse_draft(raw, &agents()).unwrap_err().to_string();
        assert!(error.contains("引用审计"));
        // 审稿没有三人组之外的前置。
        let raw = r#"{"name":"n","tasks":[
            {"id":"a","role":"as-independent-reviewer","brief":"b","outputs":["o-a"]}]}"#;
        let error = parse_draft(raw, &agents()).unwrap_err().to_string();
        assert!(error.contains("三人组"));
    }

    #[test]
    fn full_chain_passes_both_layers() {
        let raw = r#"{"name":"综述流水线","tasks":[
            {"id":"search","role":"as-literature-researcher","brief":"检索","dependsOn":[],"outputs":["search/papers.md"]},
            {"id":"synth","role":"as-research-synthesizer","brief":"综合","dependsOn":["search"],"outputs":["synth/themes.md"]},
            {"id":"review","role":"as-independent-reviewer","brief":"审稿","dependsOn":["synth"],"outputs":["review/report.md"]},
            {"id":"audit","role":"as-quality-citation-auditor","brief":"审计","dependsOn":["review"],"outputs":["audit/list.md"]},
            {"id":"package","role":"as-research-package-curator","brief":"归档","dependsOn":["audit"],"outputs":["package/manifest.md"]}]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn prompt_contains_intent_locale_roles_and_chain_rules() {
        let prompt = generation_prompt("文献综述流程", "zh-CN", &agents());
        assert!(prompt.contains("文献综述流程"));
        assert!(prompt.contains("zh-CN"));
        assert!(prompt.contains("as-literature-researcher"));
        assert!(prompt.contains("as-independent-reviewer"));
        assert!(prompt.contains("acyclic"));
        // 逐项处理节点已下线：提示词不能再把它教给模型。
        assert!(!prompt.contains("foreach"));
        // 分流改为智能体判断：提示词教的是判断标准，选项是直连的下游任务。
        assert!(prompt.contains("\"criteria\""));
        assert!(!prompt.contains("\"branch\""));
        assert!(prompt.contains("kind"));
        assert!(prompt.contains("\"reads\""));
    }

    /// 一张包含人工、三分流和审查链的生成稿：机械契约（兜底、选项连线、把关、
    /// 输入绑定）都应该由代码补齐，模型只写语义。
    fn control_fixture() -> &'static str {
        r#"{"name":"复现流程","tasks":[
            {"id":"scan","role":"as-literature-researcher","brief":"梳理候选论文","outputs":["scan/papers.md"]},
            {"id":"pick","kind":"human","brief":"挑选要复现的 1-3 篇","dependsOn":["scan"]},
            {"id":"run","role":"as-research-synthesizer","brief":"执行复现","dependsOn":["pick"],"outputs":["run/result.md"],"approve":true},
            {"id":"fork","kind":"route","brief":"复现结果分流","dependsOn":["run"],
             "route":{"criteria":"对照原文指标：差距在可接受范围内走「ok」；差距明显走「fail」；材料不足无法判断走「note」"}},
            {"id":"ok","role":"as-research-synthesizer","brief":"结果对比","dependsOn":["fork"],"outputs":["ok/report.md"]},
            {"id":"fail","role":"as-research-synthesizer","brief":"失败分析","dependsOn":["fork"],"outputs":["fail/analysis.md"]},
            {"id":"note","role":"as-research-synthesizer","brief":"记录待定","dependsOn":["fork"],"outputs":["note/pending.md"]},
            {"id":"review","role":"as-independent-reviewer","brief":"审稿","dependsOn":["ok","fail"],"outputs":["review/report.md"]},
            {"id":"audit","role":"as-quality-citation-auditor","brief":"审计","dependsOn":["review"],"outputs":["audit/report.md"]},
            {"id":"package","role":"as-research-package-curator","brief":"归档","dependsOn":["audit"],"outputs":["package/manifest.md"]}
        ]}"#
    }

    #[test]
    fn control_nodes_are_synthesized_and_hardened() {
        let (_, tasks) = parse_draft(control_fixture(), &agents()).unwrap();
        let task = |id: &str| tasks.iter().find(|task| task.id == id).unwrap();

        // 人工：缺省产物路径；不选专家。
        let pick = task("pick");
        assert_eq!(pick.kind, "human");
        assert!(pick.role.is_empty());
        assert_eq!(pick.outputs, vec!["pick/decision.md"]);

        // 专家任务上的 approve 变成 G5 检查点。
        assert!(task("run").requires_approval);

        // 分流：智能体判断，模型只写判断标准；选项是直连的下游任务；
        // 判断记录是它声明的唯一产物；来源任务不再被自动打开结论把关。
        let fork = task("fork");
        assert_eq!(fork.kind, "route");
        let route = fork.route.as_ref().unwrap();
        assert_eq!(route.on, "agent");
        assert!(route.source.is_empty() && route.verdict_is.is_empty());
        assert!(route.criteria.starts_with("对照原文指标"));
        assert!(route.branches.is_empty() && route.default_branch.is_empty());
        assert_eq!(fork.outputs, vec!["routes/fork.decision.json"]);
        assert!(!task("run").gate_downstream);

        // 选项任务不带分支标记，也不再回连分流的前置：运行结果是它们的祖先产物，
        // 经由分流即可绑定为输入，连线只表达顺序。
        assert!(task("ok").route_branch.is_empty());
        assert!(task("fail").route_branch.is_empty());
        assert!(task("note").route_branch.is_empty());
        assert_eq!(task("ok").depends_on, vec!["fork"]);
        assert_eq!(task("fail").depends_on, vec!["fork"]);

        // 审查链控制与内置文献综述模板一致。
        assert!(task("review").gate_downstream);
        assert_eq!(task("review").max_rework, 2);
        assert!(task("audit").gate_downstream);

        // 输入绑定：专家任务绑定直接前置与分流前置（祖先）的产物；
        // 判断记录只给流程看，不进下游专家的必读输入。
        assert!(task("scan").inputs.is_empty());
        assert!(pick.inputs.is_empty());
        assert_eq!(task("run").inputs, vec!["pick/decision.md"]);
        assert_eq!(fork.inputs, vec!["run/result.md"]);
        assert_eq!(task("ok").inputs, vec!["run/result.md"]);
        assert_eq!(
            task("review").inputs,
            vec!["ok/report.md", "fail/analysis.md"]
        );
        assert_eq!(task("package").inputs, vec!["audit/report.md"]);

        // 整份草稿能直接提交。
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn generated_route_needs_criteria_and_two_to_four_options() {
        let route = |children: &str| {
            format!(
                r#"{{"name":"n","tasks":[
                    {{"id":"run","role":"as-research-synthesizer","brief":"跑","outputs":["run/result.md"]}},
                    {{"id":"fork","kind":"route","brief":"分流","dependsOn":["run"],"route":{{"criteria":"看结果"}}}},
                    {children}
                ]}}"#
            )
        };
        let child = |id: &str| {
            format!(
                r#"{{"id":"{id}","role":"as-research-synthesizer","brief":"{id}","dependsOn":["fork"],"outputs":["{id}/report.md"]}}"#
            )
        };
        // 缺判断标准。
        let error = parse_draft(
            &format!(
                r#"{{"name":"n","tasks":[
                    {{"id":"run","role":"as-research-synthesizer","brief":"跑","outputs":["run/result.md"]}},
                    {{"id":"fork","kind":"route","brief":"分流","dependsOn":["run"],"route":{{}}}},
                    {},{}
                ]}}"#,
                child("x"),
                child("y")
            ),
            &agents(),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("缺少判断标准"), "{error}");
        // 只有一个选项。
        let error = parse_draft(&route(&child("x")), &agents())
            .unwrap_err()
            .to_string();
        assert!(error.contains("2–4 个直连下游任务"), "{error}");
        // 超过四个选项。
        let error = parse_draft(
            &route(
                &(1..=5)
                    .map(|n| child(&format!("t{n}")))
                    .collect::<Vec<_>>()
                    .join(","),
            ),
            &agents(),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("2–4 个直连下游任务"), "{error}");
        // 模型若还按旧协议写 branches/branch 键：整稿不受影响，选项只看连线。
        let legacy = parse_draft(
            &format!(
                r#"{{"name":"n","tasks":[
                    {{"id":"run","role":"as-research-synthesizer","brief":"跑","outputs":["run/result.md"]}},
                    {{"id":"fork","kind":"route","brief":"分流","dependsOn":["run"],"route":{{"criteria":"看结果","branches":[{{"key":"a","label":"甲"}}]}}}},
                    {},{}
                ]}}"#,
                child("x"),
                child("y")
            ),
            &agents(),
        )
        .unwrap();
        assert!(legacy.1.iter().all(|task| task.route_branch.is_empty()));
        assert!(validate_route_rules(&legacy.1).is_ok());
    }

    #[test]
    fn unsupported_control_kind_is_rejected_with_guidance() {
        let raw = r#"{"name":"n","tasks":[
            {"id":"run","kind":"experiment","brief":"跑实验","outputs":["run/result.md"]}
        ]}"#;
        let error = parse_draft(raw, &agents()).unwrap_err().to_string();
        assert!(error.contains("暂不支持自动生成"));
        assert!(error.contains("手动添加"));
    }

    #[test]
    fn a_route_on_an_experiment_step_reads_its_report() {
        // 实验执行任务不支持结论把关；以前分流只能改用「上游失败」谓词，
        // 现在流程管控智能体直接读运行报告，按判断标准在下游任务里选。
        let raw = r#"{"name":"n","tasks":[
            {"id":"run","role":"as-experiment-operator","brief":"跑复现","outputs":["run/report.md"]},
            {"id":"fork","kind":"route","brief":"复现结果分流","dependsOn":["run"],
             "route":{"criteria":"报告里的指标达到原文即走「cmp」；有差距走「why」"}},
            {"id":"cmp","role":"as-research-synthesizer","brief":"成功对照","dependsOn":["fork"],"outputs":["cmp/report.md"]},
            {"id":"why","role":"as-research-synthesizer","brief":"差距分析","dependsOn":["fork"],"outputs":["why/report.md"]}
        ]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        let task = |id: &str| tasks.iter().find(|task| task.id == id).unwrap();
        let route = task("fork").route.as_ref().unwrap();
        assert_eq!(route.on, "agent");
        assert!(!task("run").gate_downstream);
        assert_eq!(task("fork").inputs, vec!["run/report.md"]);
        assert!(task("cmp").route_branch.is_empty());
        assert!(task("why").route_branch.is_empty());
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn duplicate_json_takes_the_first_complete_object() {
        // 实机生成时模型把整份草稿输出过两遍；取首尾花括号会拼成非法 JSON。
        let raw = "```json\n{\"name\":\"n\",\"tasks\":[{\"id\":\"a\",\"role\":\"as-literature-researcher\",\"brief\":\"b\",\"outputs\":[\"o-a\"]}]}\n```\n说明\n```json\n{\"name\":\"重复\",\"tasks\":[]}\n```";
        let (name, tasks) = parse_draft(raw, &agents()).unwrap();
        assert_eq!(name, "n");
        assert_eq!(tasks.len(), 1);
    }

    #[test]
    fn reply_is_complete_once_the_first_draft_object_closes() {
        let draft = r#"{"name":"n","tasks":[{"id":"a","role":"as-literature-researcher","brief":"b","outputs":["o-a"]}]} "#;
        // 模型写完 JSON 后接着写说明：第一个完整对象一闭合就算写完，不等后面的客套话。
        assert!(reply_complete(&format!(
            "```json\n{draft}```\n需要调整分支的话告诉我。"
        )));
        // 只写了一半、或者只有说明文字：还不算。
        assert!(!reply_complete(&draft[..draft.len() - 3]));
        assert!(!reply_complete("我先想一下流程结构。"));
    }

    #[test]
    fn option_tasks_missing_the_route_edge_are_rejected() {
        // 实机样本（各推理档位都会出现）：选项任务的前置只连了被判断的那一步，漏连分流节点。
        // 新协议下选项由连线声明：漏连就凑不齐选项数，直接报错，不猜。
        let raw = r#"{"name":"复现流程","tasks":[
            {"id":"run","role":"as-experiment-operator","brief":"跑复现","outputs":["run/result.md"]},
            {"id":"fork","kind":"route","brief":"结果分流","dependsOn":["run"],"route":{"criteria":"对照原文指标"}},
            {"id":"compare","role":"as-research-synthesizer","brief":"成功对照","dependsOn":["run"],"outputs":["compare/report.md"]},
            {"id":"diagnose","role":"as-research-synthesizer","brief":"差距诊断","dependsOn":["fork"],"outputs":["diagnose/report.md"]}
        ]}"#;
        let error = parse_draft(raw, &agents()).unwrap_err().to_string();
        assert!(error.contains("2–4 个直连下游任务"), "{error}");
    }

    #[test]
    fn a_merge_lists_the_option_tasks_and_never_the_route() {
        // 汇合任务只等两条路径上的任务，不能挂在分流节点上——挂着就会被当成第三个选项。
        let raw = r#"{"name":"复现流程","tasks":[
            {"id":"run","role":"as-experiment-operator","brief":"跑复现","outputs":["run/result.md"]},
            {"id":"fork","kind":"route","brief":"结果判定","dependsOn":["run"],"route":{"criteria":"对照原文指标"}},
            {"id":"analysis","role":"as-research-synthesizer","brief":"成功分析","dependsOn":["fork"],"outputs":["analysis/report.md"]},
            {"id":"diagnose","role":"as-research-synthesizer","brief":"偏差诊断","dependsOn":["fork"],"outputs":["diagnose/report.md"]},
            {"id":"write","role":"as-research-synthesizer","brief":"写成对比报告","dependsOn":["analysis","diagnose"],"outputs":["write/report.md"]}
        ]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        let task = |id: &str| tasks.iter().find(|task| task.id == id).unwrap();
        assert_eq!(task("write").depends_on, vec!["analysis", "diagnose"]);
        assert!(task("write").route_branch.is_empty());
        assert_eq!(
            task("write").inputs,
            vec!["analysis/report.md", "diagnose/report.md"]
        );
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn expert_tasks_may_be_labelled_task() {
        // 实机样本：模型给专家任务写了 "kind":"task"，和留空是同一个意思。
        let raw = r#"{"name":"n","tasks":[
            {"id":"a","kind":"task","role":"as-literature-researcher","brief":"b","outputs":["a/o.md"]},
            {"id":"b","kind":"task","role":"as-research-synthesizer","brief":"b","dependsOn":["a"],"outputs":["b/o.md"]}]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        assert_eq!(tasks.len(), 2);
        assert!(tasks.iter().all(|task| task.kind.is_empty()));
        assert_eq!(tasks[1].inputs, vec!["a/o.md"]);
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn null_valued_fields_fall_back_to_their_defaults() {
        // 实机样本：人工任务写了 "role": null。显式 null 等于没写，不能让整稿反序列化失败；
        // 旧协议的分支键（"branch"）不再解析，模型若还写，按未知字段忽略。
        let raw = r#"{"name":"n","tasks":[
            {"id":"scan","role":"as-literature-researcher","brief":"检索","dependsOn":null,"branch":null,"outputs":["scan/papers.md"]},
            {"id":"pick","kind":"human","role":null,"brief":"挑选","dependsOn":["scan"],"route":null},
            {"id":"write","role":"as-research-synthesizer","brief":"写作","dependsOn":["pick"],"outputs":["write/report.md"]}]}"#;
        let (name, tasks) = parse_draft(raw, &agents()).unwrap();
        assert_eq!(name, "n");
        assert_eq!(tasks.len(), 3);
        assert_eq!(tasks[1].kind, "human");
        assert!(tasks[0].route_branch.is_empty() && tasks[0].depends_on.is_empty());
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn a_follow_up_of_an_option_depends_on_that_task_only() {
        // 选项路径上的第二个步骤只连同路径的上一步，不挂分流节点——挂着就会被当成额外选项。
        let raw = r#"{"name":"n","tasks":[
            {"id":"run","role":"as-research-synthesizer","brief":"跑","outputs":["run/result.md"]},
            {"id":"fork","kind":"route","brief":"分流","dependsOn":["run"],"route":{"criteria":"看结果"}},
            {"id":"a1","role":"as-research-synthesizer","brief":"甲一","dependsOn":["fork"],"outputs":["a1/o.md"]},
            {"id":"a2","role":"as-research-synthesizer","brief":"甲二","dependsOn":["a1"],"outputs":["a2/o.md"]},
            {"id":"b1","role":"as-research-synthesizer","brief":"乙一","dependsOn":["fork"],"outputs":["b1/o.md"]}
        ]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        let task = |id: &str| tasks.iter().find(|task| task.id == id).unwrap();
        assert!(task("a2").route_branch.is_empty());
        assert_eq!(task("a2").depends_on, vec!["a1"]);
        assert!(validate_route_rules(&tasks).is_ok());
    }

    fn ready(reply: String) -> std::future::Ready<Result<String>> {
        std::future::ready(Ok(reply))
    }

    #[tokio::test]
    async fn a_rejected_quick_draft_is_rewritten_on_the_default_tier() {
        let good = r#"{"name":"n","tasks":[{"id":"a","role":"as-literature-researcher","brief":"b","outputs":["o-a"]}]}"#;
        // 快档位那稿引用了清单外的专家：清一次预览，换默认档位重来，第二稿通过。
        let replies = std::cell::RefCell::new(std::collections::VecDeque::from([
            r#"{"name":"n","tasks":[{"id":"a","role":"as-ghost","brief":"b","outputs":["o-a"]}]}"#
                .to_string(),
            good.to_string(),
        ]));
        let mut tiers_seen = Vec::new();
        let restarts = std::cell::Cell::new(0);
        let (name, tasks) = write_draft(
            [Some("low"), None],
            |tier| {
                tiers_seen.push(tier.map(str::to_owned));
                ready(replies.borrow_mut().pop_front().unwrap_or_default())
            },
            || restarts.set(restarts.get() + 1),
            &agents(),
        )
        .await
        .unwrap();
        assert_eq!(name, "n");
        assert_eq!(tasks.len(), 1);
        assert_eq!(tiers_seen, vec![Some("low".to_string()), None]);
        assert_eq!(restarts.get(), 1);
    }

    #[tokio::test]
    async fn two_rejected_drafts_report_the_last_one() {
        let unknown_role =
            r#"{"name":"n","tasks":[{"id":"a","role":"as-ghost","brief":"b","outputs":["o-a"]}]}"#;
        let empty_brief = r#"{"name":"n","tasks":[{"id":"a","role":"as-literature-researcher","brief":" ","outputs":["o-a"]}]}"#;
        let mut replies = std::collections::VecDeque::from([unknown_role, empty_brief]);
        let mut calls = 0;
        let error = write_draft(
            [Some("low"), None],
            |_| {
                calls += 1;
                ready(replies.pop_front().unwrap_or_default().to_string())
            },
            || {},
            &agents(),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains("缺少工作说明"), "{error}");
        assert_eq!(calls, 2);
        // 没有快档位可用时只写一稿，不多花一次调用。
        let mut calls = 0;
        let error = write_draft(
            [None],
            |_| {
                calls += 1;
                ready(unknown_role.to_string())
            },
            || {},
            &agents(),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains("清单之外的专家"), "{error}");
        assert_eq!(calls, 1);
    }

    #[tokio::test]
    async fn an_engine_failure_is_not_retried_on_another_tier() {
        // 超时、引擎不可用不是想得够不够的问题：直接报错，不再等一轮。
        let mut calls = 0;
        let error = write_draft(
            [Some("low"), None],
            |_| {
                calls += 1;
                std::future::ready(Err(anyhow!("等了 420 秒模型还没返回")))
            },
            || {},
            &agents(),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(error.contains("420 秒"), "{error}");
        assert_eq!(calls, 1);
    }

    #[test]
    fn a_truncated_first_draft_falls_through_to_the_next() {
        let raw = r#"{"name":"坏的","tasks":[{"id":"a","role":"as-literature-researcher","brief":"b"
{"name":"好的","tasks":[{"id":"a","role":"as-literature-researcher","brief":"b","outputs":["o-a"]}]}"#;
        let (name, tasks) = parse_draft(raw, &agents()).unwrap();
        assert_eq!(name, "好的");
        assert_eq!(tasks.len(), 1);

        // 空壳草稿（有名字没任务）同样跳过，而不是拿它去报“没有任务”。
        let raw = r#"{"name":"空壳","tasks":[]} {"name":"好的","tasks":[{"id":"a","role":"as-literature-researcher","brief":"b","outputs":["o-a"]}]}"#;
        let (name, tasks) = parse_draft(raw, &agents()).unwrap();
        assert_eq!(name, "好的");
        assert_eq!(tasks.len(), 1);
    }

    #[test]
    fn missing_control_brief_falls_back_to_a_node_name() {
        // 缺名字的自动补齐：人工任务补「等你完成的一项」，分流节点补「条件分流」。
        let raw = r#"{"name":"n","tasks":[
            {"id":"scan","role":"as-literature-researcher","brief":"检索","outputs":["scan/papers.md"]},
            {"id":"fork","kind":"route","dependsOn":["scan"],"route":{"criteria":"看命中量"}},
            {"id":"read","role":"as-research-synthesizer","brief":"深读","dependsOn":["fork"],"outputs":["read/cards.md"]},
            {"id":"more","role":"as-literature-researcher","brief":"扩检索","dependsOn":["fork"],"outputs":["more/papers.md"]}
        ]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        assert_eq!(tasks[1].brief, "条件分流");
    }

    #[test]
    fn retired_node_kinds_are_rejected_instead_of_becoming_expert_tasks() {
        // 提示词不再教这两种节点；模型若凭习惯写了，整稿拒绝并说明原因，不能悄悄降级成专家任务。
        for kind in ["foreach", "wait"] {
            let raw = format!(
                r#"{{"name":"n","tasks":[
                    {{"id":"scan","role":"as-literature-researcher","brief":"检索","outputs":["scan/papers.md"]}},
                    {{"id":"loop","kind":"{kind}","dependsOn":["scan"]}}
                ]}}"#
            );
            let error = parse_draft(&raw, &agents()).unwrap_err().to_string();
            assert!(error.contains("暂不支持自动生成"), "{kind}: {error}");
            assert!(error.contains(&format!("「{kind}」")), "{kind}: {error}");
        }
    }
}
