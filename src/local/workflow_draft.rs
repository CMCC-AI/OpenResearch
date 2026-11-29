//! One-shot drafts for whole workflows: the researcher describes the flow in
//! one sentence, a headless harness child writes a workflow name plus a DAG of
//! expert tasks and control nodes, and the sanitizer turns that into a draft
//! the editor can save and submit. The model only writes the semantic half —
//! which step repeats per item, where a person must decide, where a run may
//! fail and what the fallback is. The mechanical half (list sidecar, verdict
//! gate, branch markers, input bindings, review gates) is derived here so a
//! small model cannot get the dense contracts wrong. Roles must exist locally;
//! the result passes `validate_route_rules` and the plan validator, so a
//! generated draft never fails at submission. No cache: every draft starts
//! from what the user just typed.

use std::collections::{BTreeSet, HashMap, HashSet};

use serde::Deserialize;

use super::draft_support::{
    built_in_picks, clip, custom_agent_picks, first_json_object, generation_agent, staged,
    DraftStage, Pick, GENERATION_TIMEOUT,
};
use super::harness::{OneShot, OneShotQuality, OneShotSink};
use crate::error::{anyhow, Result};
use crate::store::research::{
    route_decision_path_for, validate_plan_with_roles, validate_route_rules, PlanInput,
    RouteBranch, RouteSpec, TaskSpec, ROUTE_AGENT,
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
const BRANCH_LABEL_CHARS: usize = 60;
const BRANCH_WHEN_CHARS: usize = 2000;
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
pub fn agent_inventory(store: &Store) -> Result<Vec<Pick>> {
    let mut agents = built_in_picks();
    agents.extend(custom_agent_picks(store)?);
    Ok(agents)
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
    let (harness, model, reasoning) = generation_agent()
        .await
        .ok_or_else(|| anyhow!("没有可用的对话引擎；请先在对话设置里登录一个引擎"))?;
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
                .map_err(|e| anyhow!("引擎调用失败：{e}"))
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
         \"role\", \"kind\", \"branch\", \"reads\" and \"outputs\" stay in ASCII.\n\n\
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
         upstream file. List every file the brief names, even when the producer is already an \
         ancestor — only direct prerequisites can be bound as inputs. The runtime adds each \
         producer to \"dependsOn\" automatically.\n\
         - \"outputs\": one or two relative file paths starting with the task id, like \
         \"{{id}}/result.md\"; unique across the whole workflow; no leading \"/\", no \"..\".\n\
         - Do NOT write \"inputs\": they are derived from \"reads\" and the direct prerequisites.\n\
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
         outputs and how to decide\",\"branches\":[{{\"key\":\"<short ascii key>\",\"label\":\"<branch \
         name in the request language>\",\"when\":\"one sentence: when to take this branch\"}}]}}. \
         Give 2 to 4 branches and order them so the LAST one is the catch-all for \"none of the \
         above\". The route takes the step it judges as its direct prerequisite; a flow-control \
         agent reads that step's outputs and picks exactly one branch. Every task right after \
         the route lists the route's own id in \"dependsOn\" (not only the step it judges) and \
         carries \"branch\":\"<one of its keys>\", and every branch needs at least one such \
         task; branches may merge into a later task that lists them all in \"dependsOn\". At most \
         two.\n\
         - Route shape, exactly: the route node {{\"id\":\"fork\",\"kind\":\"route\",\"dependsOn\":[\"task-3\"],\
         \"route\":{{...}}}}, then per branch one or more tasks with \
         \"dependsOn\":[\"fork\"],\"branch\":\"<key>\", then (optional) one merge task with \
         \"dependsOn\":[\"<a task from each branch>\"] and no \"branch\". List a branch only \
         together with its own task. An outcome that only continues to the shared next step still \
         needs a task on its branch (a short analysis or a confirmation step), and the merge task \
         must not list the route in \"dependsOn\".\n\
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
    /// 产出它的任务会被自动补成直接前置：只有直接前置的产物才能绑定为任务输入。
    reads: Vec<String>,
    outputs: Vec<String>,
    /// 空或 "agent" 为专家任务；"human" / "route" 为控制节点。
    kind: String,
    /// 分流节点子任务的分支标记：所属分流节点某个分支的 key。
    branch: String,
    /// 专家任务完成后停一次等主理人确认。
    approve: bool,
    route: Option<RawRoute>,
}

/// 智能体判断的分流：模型只写判断标准与命名分支，分支 id 由代码按 key 消毒后落位。
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawRoute {
    criteria: String,
    branches: Vec<RawBranch>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct RawBranch {
    key: String,
    label: String,
    when: String,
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
                // 智能体判断的分流：模型只写判断标准与命名分支，分支 id 由代码按 key 消毒；
                // 最后一条分支当作「判断不了时」的去向，判断记录是它声明的唯一产物。
                spec.kind = "route".into();
                if spec.brief.is_empty() {
                    spec.brief = "条件分流".into();
                }
                let raw_route = raw_task.route.clone().unwrap_or_default();
                let criteria = clip(raw_route.criteria.trim(), BRIEF_CHARS);
                if criteria.is_empty() {
                    return Err(anyhow!("分流节点「{id}」缺少判断标准；请重试或换个说法"));
                }
                if raw_route.branches.len() < 2 {
                    return Err(anyhow!(
                        "分流节点「{id}」至少需要两条分支；请重试或手动调整"
                    ));
                }
                // 分支太多时保留前几条和最后一条：最后一条是「其余情况」的兜底，不能丢。
                let count = raw_route.branches.len();
                let kept: Vec<usize> = (0..count)
                    .filter(|index| {
                        *index < MAX_GENERATED_ROUTE_BRANCHES - 1 || *index == count - 1
                    })
                    .collect();
                let mut used_keys = HashSet::new();
                let mut branches = Vec::new();
                for (position, index) in kept.into_iter().enumerate() {
                    let raw_branch = &raw_route.branches[index];
                    let key = raw_branch.key.trim();
                    let usable = !key.is_empty()
                        && key.len() <= 40
                        && key
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                        && used_keys.insert(key.to_string());
                    let id = if usable {
                        key.to_string()
                    } else {
                        let mut fallback = format!("b{}", position + 1);
                        while !used_keys.insert(fallback.clone()) {
                            fallback.push('_');
                        }
                        fallback
                    };
                    let label = clip(raw_branch.label.trim(), BRANCH_LABEL_CHARS);
                    branches.push(RouteBranch {
                        id,
                        label: if label.is_empty() {
                            format!("分支 {}", position + 1)
                        } else {
                            label
                        },
                        when: clip(raw_branch.when.trim(), BRANCH_WHEN_CHARS),
                    });
                }
                let default_branch = branches
                    .last()
                    .map(|branch| branch.id.clone())
                    .unwrap_or_default();
                spec.route = Some(RouteSpec {
                    on: ROUTE_AGENT.into(),
                    default_branch,
                    criteria,
                    branches,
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

    // 专家任务的 reads：说明里点名要读的文件，产出它的任务必须是直接前置，
    // 否则运行时不会把文件绑定成输入（间接祖先只保证顺序，不转交文件）。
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
        // 直接读取的产物，其生产者必须进前置，否则输入绑定不到。
        for &owner in &read_owners[index] {
            if owner != index && !deps[index].contains(&owner) {
                deps[index].push(owner);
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

    // 分支任务漏连分流节点：模型常把分支任务的前置写成被判断的那一步，分支标记却写对了
    // （各推理档位下都会出现）。标记能唯一对上某个分流节点的分支、且补线不成环时，
    // 把分流节点补成直接前置；对不上或对上多个的留给下面的规则报错，不猜。
    for index in 0..tasks.len() {
        let branch = raw.tasks[index].branch.trim();
        if branch.is_empty() || tasks[index].kind == "route" {
            continue;
        }
        let attached = tasks[index].depends_on.iter().any(|dep| {
            tasks
                .iter()
                .any(|task| &task.id == dep && task.kind == "route")
        });
        if attached {
            continue;
        }
        // 先收集全部候选再判「恰好一个」：边迭代边 next 会消耗元素，
        // 三个候选时会把第三个误判成唯一匹配。
        let routes: Vec<usize> = tasks
            .iter()
            .enumerate()
            .filter(|(route, task)| {
                task.kind == "route"
                    && task
                        .route
                        .as_ref()
                        .is_some_and(|spec| spec.branches.iter().any(|entry| entry.id == branch))
                    && !reaches(&downstream, index, *route)
            })
            .map(|(route, _)| route)
            .collect();
        if routes.len() != 1 {
            continue;
        }
        let route = routes[0];
        tasks[index].depends_on.push(ids[route].clone());
        downstream[route].insert(index);
    }

    // 分支标记：挂在哪个分流节点下，就记那个分流节点的哪条分支（按 key）。
    // 模型偶尔把标记写错位置：分流节点自身的标记忽略。
    for index in 0..tasks.len() {
        if tasks[index].kind == "route" {
            continue;
        }
        let branch = raw.tasks[index].branch.trim();
        if branch.is_empty() {
            continue;
        }
        let routes: Vec<usize> = tasks[index]
            .depends_on
            .iter()
            .filter_map(|dep| {
                tasks
                    .iter()
                    .position(|task| &task.id == dep && task.kind == "route")
            })
            .collect();
        match routes.len() {
            1 => {
                let route = &tasks[routes[0]];
                let known = route
                    .route
                    .as_ref()
                    .is_some_and(|spec| spec.branches.iter().any(|entry| entry.id == branch));
                if !known {
                    return Err(anyhow!(
                        "任务「{}」标记的分支「{branch}」不在分流节点「{}」的分支里；请重试或手动调整",
                        tasks[index].id,
                        route.brief
                    ));
                }
                tasks[index].route_branch = branch.to_string();
            }
            0 => {
                return Err(anyhow!(
                    "任务「{}」标记了分支，但前置里没有分流节点；请重试或手动调整",
                    tasks[index].id
                ))
            }
            _ => {
                return Err(anyhow!(
                    "任务「{}」同时挂在多个分流节点下，无法判断分支；请重试或手动调整",
                    tasks[index].id
                ))
            }
        }
    }
    // 没写分支的后续任务按声明顺序补到还没有任务的分支上；补完每条分支都要有任务。
    let route_ids: Vec<String> = tasks
        .iter()
        .filter(|task| task.kind == "route")
        .map(|task| task.id.clone())
        .collect();
    // 没写分支标记、却挂在分流节点下的后续任务，看它等的是谁。等的是好几条分支上的任务，
    // 它就是汇合点：不属于任何分支，只等各分支任务，把分流节点从它的前置里摘掉
    // （挂着就成了「每条分支都已经有任务」的错）。人工任务不能进分支，同样按汇合处理。
    // 只等一条分支上任务的，是这条分支里的后续步骤，沿用该分支。
    // 两种情况都不是的，留给下一条规则按顺序补位。
    for index in 0..tasks.len() {
        if tasks[index].kind == "route" || !tasks[index].route_branch.is_empty() {
            continue;
        }
        for route_id in &route_ids {
            if !tasks[index].depends_on.contains(route_id) {
                continue;
            }
            let mut waited: Vec<String> = tasks[index]
                .depends_on
                .iter()
                .filter_map(|dep| tasks.iter().find(|task| &task.id == dep))
                .filter(|task| !task.route_branch.is_empty() && task.depends_on.contains(route_id))
                .map(|task| task.route_branch.clone())
                .collect();
            waited.sort();
            waited.dedup();
            if waited.len() > 1 || tasks[index].kind == "human" {
                tasks[index].depends_on.retain(|dep| dep != route_id);
            } else if let Some(mark) = waited.first() {
                tasks[index].route_branch = mark.clone();
            }
        }
    }
    for route_id in route_ids {
        let route_index = tasks
            .iter()
            .position(|task| task.id == route_id)
            .ok_or_else(|| anyhow!("分流节点不存在"))?;
        let branch_ids: Vec<String> = tasks[route_index]
            .route
            .as_ref()
            .map(|spec| {
                spec.branches
                    .iter()
                    .map(|branch| branch.id.clone())
                    .collect()
            })
            .unwrap_or_default();
        let children: Vec<usize> = tasks
            .iter()
            .enumerate()
            .filter(|(index, task)| *index != route_index && task.depends_on.contains(&route_id))
            .map(|(index, _)| index)
            .collect();
        let mut unmarked: Vec<usize> = children
            .iter()
            .copied()
            .filter(|index| tasks[*index].route_branch.is_empty())
            .collect();
        for branch in &branch_ids {
            if unmarked.is_empty() {
                break;
            }
            if !children
                .iter()
                .any(|index| tasks[*index].route_branch == *branch)
            {
                let index = unmarked.remove(0);
                tasks[index].route_branch = branch.clone();
            }
        }
        if let Some(index) = unmarked.first() {
            return Err(anyhow!(
                "任务「{}」连在分流节点「{}」上，但每条分支都已经有任务；请重试或手动调整",
                tasks[*index].id,
                tasks[route_index].brief
            ));
        }
        let taken: Vec<&str> = children
            .iter()
            .map(|index| tasks[*index].route_branch.as_str())
            .collect();
        if let Some(branch) = tasks[route_index].route.as_ref().and_then(|spec| {
            spec.branches
                .iter()
                .find(|branch| !taken.contains(&branch.id.as_str()))
        }) {
            return Err(anyhow!(
                "分流节点「{}」的分支「{}」还没有后续任务；请重试或手动调整",
                tasks[route_index].brief,
                branch.label
            ));
        }
    }

    // 分支任务还要直接连回分流节点的前置：分支里要读的运行结果/证据只有作为
    // 直接前置才能绑定输入，否则只剩一个不产出文件的分流节点可连。
    for index in 0..tasks.len() {
        if tasks[index].route_branch.is_empty() {
            continue;
        }
        let route_deps: Vec<String> = tasks[index]
            .depends_on
            .iter()
            .filter_map(|dep| {
                tasks
                    .iter()
                    .find(|task| &task.id == dep && task.kind == "route")
            })
            .flat_map(|route| route.depends_on.clone())
            .collect();
        for dep in route_deps {
            if dep != tasks[index].id && !tasks[index].depends_on.contains(&dep) {
                tasks[index].depends_on.push(dep);
            }
        }
    }

    // 输入绑定由系统补齐：直接前置产出的文件全部登记，派发时注入并核对哈希。
    // 智能体判断的分流同样绑定：流程管控智能体按这些材料判断走哪条分支。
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
    for task in &mut tasks {
        let judged_route = task.kind == "route"
            && task
                .route
                .as_ref()
                .is_some_and(|route| route.is_agent_judged());
        if !matches!(task.kind.as_str(), "" | "agent") && !judged_route {
            continue;
        }
        let mut inputs: Vec<String> = Vec::new();
        for dep in &task.depends_on {
            for output in dep_outputs.get(dep).into_iter().flatten() {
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
    fn reads_add_the_producing_task_as_a_direct_prerequisite() {
        // 说明里点名要读某个祖先的产物时，只连顺序前置是不够的：
        // 运行时只把直接前置的产物绑定成输入，所以生产者必须补成直接前置。
        let raw = r#"{"name":"n","tasks":[
            {"id":"scan","role":"as-literature-researcher","brief":"检索","outputs":["scan/papers.md"]},
            {"id":"read","role":"as-research-synthesizer","brief":"深读","dependsOn":["scan"],"outputs":["read/cards.md"]},
            {"id":"run","role":"as-experiment-operator","brief":"复现","dependsOn":["read"],"outputs":["run/log.md"]},
            {"id":"write","role":"as-research-synthesizer","brief":"写作","dependsOn":["run"],
             "reads":["read/cards.md","run/log.md"],"outputs":["write/slides.md"]}]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        let write = tasks.iter().find(|task| task.id == "write").unwrap();
        assert!(write.depends_on.contains(&"read".to_string()));
        assert!(write.depends_on.contains(&"run".to_string()));
        // 输入由直接前置的产物补齐：证据卡和运行日志都能绑定。
        assert!(write.inputs.contains(&"read/cards.md".to_string()));
        assert!(write.inputs.contains(&"run/log.md".to_string()));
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
        // 分流改为智能体判断：提示词教的是判断标准加命名分支，不再是读结论。
        assert!(prompt.contains("\"criteria\""));
        assert!(prompt.contains("\"branches\""));
        assert!(prompt.contains("kind"));
        assert!(prompt.contains("\"reads\""));
    }

    /// 一张包含人工、三分流和审查链的生成稿：机械契约（分支 id、兜底分支、
    /// 分支标记、把关、输入绑定）都应该由代码补齐，模型只写语义。
    fn control_fixture() -> &'static str {
        r#"{"name":"复现流程","tasks":[
            {"id":"scan","role":"as-literature-researcher","brief":"梳理候选论文","outputs":["scan/papers.md"]},
            {"id":"pick","kind":"human","brief":"挑选要复现的 1-3 篇","dependsOn":["scan"]},
            {"id":"run","role":"as-research-synthesizer","brief":"执行复现","dependsOn":["pick"],"outputs":["run/result.md"],"approve":true},
            {"id":"fork","kind":"route","brief":"复现结果分流","dependsOn":["run"],
             "route":{"criteria":"对照原文指标：差距在可接受范围内走可信；差距明显走需复核；材料不足无法判断走其余情况",
                      "branches":[{"key":"trust","label":"可信","when":"指标差距可接受"},
                                   {"key":"recheck","label":"需复核","when":"指标差距明显"},
                                   {"key":"other","label":"其余情况","when":"材料不足或无法判断"}]}},
            {"id":"ok","role":"as-research-synthesizer","brief":"结果对比","dependsOn":["fork"],"branch":"trust","outputs":["ok/report.md"]},
            {"id":"fail","role":"as-research-synthesizer","brief":"失败分析","dependsOn":["fork"],"branch":"recheck","outputs":["fail/analysis.md"]},
            {"id":"note","role":"as-research-synthesizer","brief":"记录待定","dependsOn":["fork"],"branch":"other","outputs":["note/pending.md"]},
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

        // 分流：智能体判断，分支按 key 落位，最后一条是「判断不了时」的去向；
        // 判断记录是它声明的唯一产物；来源任务不再被自动打开结论把关。
        let fork = task("fork");
        assert_eq!(fork.kind, "route");
        let route = fork.route.as_ref().unwrap();
        assert_eq!(route.on, "agent");
        assert!(route.source.is_empty() && route.verdict_is.is_empty());
        assert!(route.criteria.starts_with("对照原文指标"));
        let branches: Vec<(&str, &str)> = route
            .branches
            .iter()
            .map(|branch| (branch.id.as_str(), branch.label.as_str()))
            .collect();
        assert_eq!(
            branches,
            [
                ("trust", "可信"),
                ("recheck", "需复核"),
                ("other", "其余情况")
            ]
        );
        assert_eq!(route.default_branch, "other");
        assert_eq!(fork.outputs, vec!["routes/fork.decision.json"]);
        assert!(!task("run").gate_downstream);

        // 分支标记按 key 归位；分支任务直接连回分流的前置，才读得到运行结果。
        assert_eq!(task("ok").route_branch, "trust");
        assert_eq!(task("fail").route_branch, "recheck");
        assert_eq!(task("note").route_branch, "other");
        assert_eq!(task("ok").depends_on, vec!["fork", "run"]);
        assert_eq!(task("fail").depends_on, vec!["fork", "run"]);

        // 审查链控制与内置文献综述模板一致。
        assert!(task("review").gate_downstream);
        assert_eq!(task("review").max_rework, 2);
        assert!(task("audit").gate_downstream);

        // 输入绑定：专家任务与智能体判断的分流都绑定直接前置产物；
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
    fn generated_route_needs_criteria_and_a_task_on_every_branch() {
        let route = |route: &str, children: &str| {
            format!(
                r#"{{"name":"n","tasks":[
                    {{"id":"run","role":"as-research-synthesizer","brief":"跑","outputs":["run/result.md"]}},
                    {{"id":"fork","kind":"route","brief":"分流","dependsOn":["run"],"route":{route}}},
                    {children}
                ]}}"#
            )
        };
        let child = |id: &str, branch: &str| {
            format!(
                r#"{{"id":"{id}","role":"as-research-synthesizer","brief":"{id}","dependsOn":["fork"],"branch":"{branch}","outputs":["{id}/report.md"]}}"#
            )
        };
        let list = r#"[{"key":"a","label":"甲"},{"key":"b","label":"乙"}]"#;
        let branches = format!(r#"{{"branches":{list}}}"#);
        // 缺判断标准。
        let error = parse_draft(
            &route(
                &branches,
                &format!("{},{}", child("x", "a"), child("y", "b")),
            ),
            &agents(),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("缺少判断标准"), "{error}");
        // 不足两条分支。
        let error = parse_draft(
            &route(
                r#"{"criteria":"看结果","branches":[{"key":"a","label":"甲"}]}"#,
                &child("x", "a"),
            ),
            &agents(),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("至少需要两条分支"), "{error}");
        // 某条分支没有后续任务。
        let error = parse_draft(
            &route(
                &format!(r#"{{"criteria":"看结果","branches":{list}}}"#),
                &child("x", "a"),
            ),
            &agents(),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("「乙」还没有后续任务"), "{error}");
        // 后续任务标了分流节点没有的分支。
        let error = parse_draft(
            &route(
                &format!(r#"{{"criteria":"看结果","branches":{list}}}"#),
                &format!("{},{}", child("x", "a"), child("y", "nope")),
            ),
            &agents(),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("「nope」不在分流节点"), "{error}");
    }

    #[test]
    fn unmarked_children_fill_free_branches_and_keys_are_sanitized() {
        // 一个后续任务没写分支：补到还没有任务的分支上；非法或重复的 key 换成 b1、b2…。
        let raw = r#"{"name":"n","tasks":[
            {"id":"run","role":"as-research-synthesizer","brief":"跑","outputs":["run/result.md"]},
            {"id":"fork","kind":"route","brief":"分流","dependsOn":["run"],
             "route":{"criteria":"看结果","branches":[{"key":"好的 分支!","label":"甲"},{"key":"","label":"乙"}]}},
            {"id":"x","role":"as-research-synthesizer","brief":"x","dependsOn":["fork"],"branch":"b1","outputs":["x/report.md"]},
            {"id":"y","role":"as-research-synthesizer","brief":"y","dependsOn":["fork"],"outputs":["y/report.md"]}
        ]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        let task = |id: &str| tasks.iter().find(|task| task.id == id).unwrap();
        let ids: Vec<&str> = task("fork")
            .route
            .as_ref()
            .unwrap()
            .branches
            .iter()
            .map(|branch| branch.id.as_str())
            .collect();
        assert_eq!(ids, ["b1", "b2"]);
        assert_eq!(task("x").route_branch, "b1");
        assert_eq!(task("y").route_branch, "b2");
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn extra_branches_keep_the_catch_all_last_one() {
        let branches = (1..=5)
            .map(|n| format!(r#"{{"key":"b{n}","label":"分支{n}"}}"#))
            .collect::<Vec<_>>()
            .join(",");
        let children = (1..=4)
            .map(|n| {
                format!(
                    r#"{{"id":"t{n}","role":"as-research-synthesizer","brief":"t{n}","dependsOn":["fork"],"branch":"{}","outputs":["t{n}/report.md"]}}"#,
                    if n == 4 { "b5".to_string() } else { format!("b{n}") }
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        let raw = format!(
            r#"{{"name":"n","tasks":[
                {{"id":"run","role":"as-research-synthesizer","brief":"跑","outputs":["run/result.md"]}},
                {{"id":"fork","kind":"route","brief":"分流","dependsOn":["run"],"route":{{"criteria":"看结果","branches":[{branches}]}}}},
                {children}
            ]}}"#
        );
        let (_, tasks) = parse_draft(&raw, &agents()).unwrap();
        let route = tasks[1].route.as_ref().unwrap();
        let ids: Vec<&str> = route
            .branches
            .iter()
            .map(|branch| branch.id.as_str())
            .collect();
        // 最多 4 条：前 3 条加最后一条兜底。
        assert_eq!(ids, ["b1", "b2", "b3", "b5"]);
        assert_eq!(route.default_branch, "b5");
        assert!(validate_route_rules(&tasks).is_ok());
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
        // 现在流程管控智能体直接读运行报告，按判断标准走分支。
        let raw = r#"{"name":"n","tasks":[
            {"id":"run","role":"as-experiment-operator","brief":"跑复现","outputs":["run/report.md"]},
            {"id":"fork","kind":"route","brief":"复现结果分流","dependsOn":["run"],
             "route":{"criteria":"报告里的指标达到原文即走复现成功","branches":[{"key":"ok","label":"复现成功"},{"key":"gap","label":"存在差距"}]}},
            {"id":"cmp","role":"as-research-synthesizer","brief":"成功对照","dependsOn":["fork"],"branch":"ok","outputs":["cmp/report.md"]},
            {"id":"why","role":"as-research-synthesizer","brief":"差距分析","dependsOn":["fork"],"branch":"gap","outputs":["why/report.md"]}
        ]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        let task = |id: &str| tasks.iter().find(|task| task.id == id).unwrap();
        let route = task("fork").route.as_ref().unwrap();
        assert_eq!(route.on, "agent");
        assert!(!task("run").gate_downstream);
        assert_eq!(task("fork").inputs, vec!["run/report.md"]);
        assert_eq!(task("cmp").route_branch, "ok");
        assert_eq!(task("why").route_branch, "gap");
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
    fn branch_tasks_missing_the_route_edge_are_attached_to_their_route() {
        // 实机样本（各推理档位都会出现）：分支标记写对了，前置却只连了被判断的那一步。
        let raw = r#"{"name":"复现流程","tasks":[
            {"id":"run","role":"as-experiment-operator","brief":"跑复现","outputs":["run/result.md"]},
            {"id":"fork","kind":"route","brief":"结果分流","dependsOn":["run"],
             "route":{"criteria":"对照原文指标","branches":[{"key":"match","label":"一致"},{"key":"deviate","label":"有差距"}]}},
            {"id":"compare","role":"as-research-synthesizer","brief":"成功对照","dependsOn":["run"],"branch":"match","outputs":["compare/report.md"]},
            {"id":"diagnose","role":"as-research-synthesizer","brief":"差距诊断","dependsOn":["run"],"branch":"deviate","outputs":["diagnose/report.md"]},
            {"id":"fix","role":"as-research-synthesizer","brief":"修正后重跑","dependsOn":["diagnose"],"branch":"deviate","outputs":["fix/log.md"]}
        ]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        let task = |id: &str| tasks.iter().find(|task| task.id == id).unwrap();
        assert_eq!(task("compare").depends_on, vec!["run", "fork"]);
        assert_eq!(task("compare").route_branch, "match");
        assert_eq!(task("diagnose").depends_on, vec!["run", "fork"]);
        // 同一条分支上的后续任务也补线：它原本只连了上一个分支任务，
        // 同时按既有规则连回分流节点的前置。
        assert_eq!(task("fix").depends_on, vec!["diagnose", "fork", "run"]);
        assert_eq!(task("fix").route_branch, "deviate");
        // 分支任务读得到被判断那一步的产物。
        assert_eq!(task("compare").inputs, vec!["run/result.md"]);
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn a_branch_mark_matching_no_route_is_still_rejected() {
        // 对不上任何分流节点的分支：不猜，仍按原规则报错。
        let raw = r#"{"name":"n","tasks":[
            {"id":"run","role":"as-research-synthesizer","brief":"跑","outputs":["run/result.md"]},
            {"id":"fork","kind":"route","brief":"分流","dependsOn":["run"],"route":{"criteria":"看结果","branches":[{"key":"a","label":"甲"},{"key":"b","label":"乙"}]}},
            {"id":"x","role":"as-research-synthesizer","brief":"x","dependsOn":["run"],"branch":"nope","outputs":["x/report.md"]},
            {"id":"y","role":"as-research-synthesizer","brief":"y","dependsOn":["fork"],"branch":"b","outputs":["y/report.md"]}
        ]}"#;
        let error = parse_draft(raw, &agents()).unwrap_err().to_string();
        assert!(
            error.contains("标记了分支，但前置里没有分流节点"),
            "{error}"
        );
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
        // 实机样本：人工任务写了 "role": null，专家任务写了 "branch": null。显式 null 等于没写，
        // 不能让整稿反序列化失败。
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
    fn a_merge_hanging_off_the_route_waits_on_the_branches_only() {
        // 实机样本：汇合任务同时列了分流节点和两条分支上的任务。它是汇合点，不属于任何
        // 分支；挂在分流节点上会被判成「每条分支都已经有任务」。
        let raw = r#"{"name":"复现流程","tasks":[
            {"id":"run","role":"as-experiment-operator","brief":"跑复现","outputs":["run/result.md"]},
            {"id":"fork","kind":"route","brief":"结果判定","dependsOn":["run"],"route":{"criteria":"对照原文指标","branches":[{"key":"ok","label":"复现成功"},{"key":"off","label":"存在偏差"}]}},
            {"id":"analysis","role":"as-research-synthesizer","brief":"成功分析","dependsOn":["fork"],"branch":"ok","outputs":["analysis/report.md"]},
            {"id":"diagnose","role":"as-research-synthesizer","brief":"偏差诊断","dependsOn":["fork"],"branch":"off","outputs":["diagnose/report.md"]},
            {"id":"write","role":"as-research-synthesizer","brief":"写成对比报告","dependsOn":["fork","analysis","diagnose"],"outputs":["write/report.md"]}
        ]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        let task = |id: &str| tasks.iter().find(|task| task.id == id).unwrap();
        // 汇合任务只等两条分支上的任务，不进任何分支；两份产物都读得到。
        assert_eq!(task("write").depends_on, vec!["analysis", "diagnose"]);
        assert!(task("write").route_branch.is_empty());
        assert_eq!(
            task("write").inputs,
            vec!["analysis/report.md", "diagnose/report.md"]
        );
        assert!(validate_route_rules(&tasks).is_ok());
    }

    #[test]
    fn an_unmarked_follower_of_one_branch_stays_on_that_branch() {
        // 分支里的第二个步骤没写标记、只等同分支的上一步：沿用该分支，而不是报错或被补到别的分支。
        let raw = r#"{"name":"n","tasks":[
            {"id":"run","role":"as-research-synthesizer","brief":"跑","outputs":["run/result.md"]},
            {"id":"fork","kind":"route","brief":"分流","dependsOn":["run"],"route":{"criteria":"看结果","branches":[{"key":"a","label":"甲"},{"key":"b","label":"乙"}]}},
            {"id":"a1","role":"as-research-synthesizer","brief":"甲一","dependsOn":["fork"],"branch":"a","outputs":["a1/o.md"]},
            {"id":"a2","role":"as-research-synthesizer","brief":"甲二","dependsOn":["fork","a1"],"outputs":["a2/o.md"]},
            {"id":"b1","role":"as-research-synthesizer","brief":"乙一","dependsOn":["fork"],"branch":"b","outputs":["b1/o.md"]}
        ]}"#;
        let (_, tasks) = parse_draft(raw, &agents()).unwrap();
        let task = |id: &str| tasks.iter().find(|task| task.id == id).unwrap();
        assert_eq!(task("a2").route_branch, "a");
        assert_eq!(task("a2").depends_on, vec!["fork", "a1", "run"]);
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
        // 分支上只能挂专家任务（人工任务和实验节点不能挂在分支上）。
        let raw = r#"{"name":"n","tasks":[
            {"id":"scan","role":"as-literature-researcher","brief":"检索","outputs":["scan/papers.md"]},
            {"id":"fork","kind":"route","dependsOn":["scan"],
             "route":{"criteria":"看命中量","branches":[{"key":"deep","label":"够精读"},{"key":"widen","label":"要扩检索"}]}},
            {"id":"read","role":"as-research-synthesizer","brief":"深读","dependsOn":["fork"],"branch":"deep","outputs":["read/cards.md"]},
            {"id":"more","role":"as-literature-researcher","brief":"扩检索","dependsOn":["fork"],"branch":"widen","outputs":["more/papers.md"]}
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
