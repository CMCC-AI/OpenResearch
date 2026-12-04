use std::collections::{HashMap, HashSet};

use super::*;
use crate::error::{anyhow, Result};

#[cfg(test)]
pub fn validate_plan(input: &PlanInput, mode: &str) -> Result<()> {
    validate_plan_with_roles(input, mode, false, |role| {
        crate::local::research::role(role).map(|_| ())
    })
}

/// 任务的全部上游（依赖的传递闭包）。输入产物与分流条件来源只要求是上游任务的产物，
/// 不再要求直接前置：连线只表达执行顺序，读谁的产物由节点上的 inputs 声明。
/// 闭包迭代对成环数据同样终止，可在循环校验之前使用。
fn ancestor_ids<'a>(tasks: &'a [TaskSpec], id: &str) -> HashSet<&'a str> {
    let mut ancestors: HashSet<&str> = tasks
        .iter()
        .find(|task| task.id == id)
        .map(|task| task.depends_on.iter().map(String::as_str).collect())
        .unwrap_or_default();
    loop {
        let before = ancestors.len();
        for candidate in tasks {
            if ancestors.contains(candidate.id.as_str()) {
                ancestors.extend(candidate.depends_on.iter().map(String::as_str));
            }
        }
        if ancestors.len() == before {
            break;
        }
    }
    ancestors
}

pub(crate) fn validate_plan_with_roles(
    input: &PlanInput,
    mode: &str,
    explicit_method: bool,
    mut validate_role: impl FnMut(&str) -> Result<()>,
) -> Result<()> {
    if let Some(workflow) = &input.workflow {
        if !crate::local::research::workflows().contains_key(workflow)
            || (mode != "team" && mode != workflow)
        {
            return Err(anyhow!("计划流程必须是有效预设，且与用户指定的流程一致"));
        }
    }
    let mode = input.workflow.as_deref().unwrap_or(mode);
    if input.summary.trim().is_empty()
        || input.summary.len() > 24000
        || input.tasks.is_empty()
        || input.tasks.len() > 40
    {
        return Err(anyhow!("计划需要摘要及 1–40 个任务"));
    }
    let ids: HashSet<_> = input.tasks.iter().map(|t| &t.id).collect();
    if ids.len() != input.tasks.len() {
        return Err(anyhow!("任务 ID 重复"));
    }
    let mut paths = HashSet::new();
    let outputs_by_id: HashMap<&str, &Vec<String>> = input
        .tasks
        .iter()
        .map(|task| (task.id.as_str(), &task.outputs))
        .collect();
    for task in &input.tasks {
        if task.id.is_empty()
            || task.id.len() > 80
            || !task
                .id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(anyhow!("任务 ID 仅允许字母、数字、横线和下划线"));
        }
        // 非专家节点（分流/人工/实验）不选择专家；角色与产物数量校验只针对专家任务，
        // 各类型自身的条件规则统一在 validate_route_rules 中检查。
        let is_agent = task.kind.is_empty() || task.kind == "agent";
        if is_agent {
            validate_role(&task.role)?;
            if task.brief.trim().is_empty()
                || task.brief.len() > 24000
                || task.outputs.is_empty()
                || task.outputs.len() > 30
            {
                return Err(anyhow!("每个任务需要简报和 1–30 个产物路径"));
            }
        } else if task.brief.trim().is_empty() || task.brief.len() > 24000 {
            return Err(anyhow!("节点 {} 需要名称说明", task.id));
        }
        if task.depends_on.iter().any(|d| !ids.contains(d)) {
            return Err(anyhow!("未知前置任务"));
        }
        if task
            .outputs
            .iter()
            .any(|p| !safe_relative(p) || !paths.insert(p))
        {
            return Err(anyhow!("产物路径越界或在多个任务间重复"));
        }
        if mode != "team"
            && !crate::local::research::workflows()
                .get(mode)
                .is_some_and(|w| w.allows_experiments)
            && task.role == "as-experiment-operator"
        {
            return Err(anyhow!(
                "所选流程不运行实验；需要真实复现请新建论文复现流程"
            ));
        }
        if task.inputs.iter().any(|path| !safe_relative(path)) {
            return Err(anyhow!("任务 {} 的输入路径越界", task.id));
        }
        if task.inputs.iter().collect::<HashSet<_>>().len() != task.inputs.len() {
            return Err(anyhow!("任务 {} 的输入存在重复路径", task.id));
        }
        let upstream = ancestor_ids(&input.tasks, &task.id);
        let upstream_outputs = upstream
            .iter()
            .flat_map(|dep| outputs_by_id[*dep].iter())
            .collect::<HashSet<_>>();
        if let Some(missing) = task
            .inputs
            .iter()
            .find(|path| !upstream_outputs.contains(path))
        {
            return Err(anyhow!(
                "任务 {} 的输入必须来自上游任务的产物: {missing}",
                task.id
            ));
        }
        if task.gate_downstream {
            if task.role == "as-experiment-operator" {
                return Err(anyhow!("实验执行任务不支持结论把关: {}", task.id));
            }
            if task.depends_on.is_empty() {
                return Err(anyhow!("结论把关任务需要至少一个前置任务: {}", task.id));
            }
        }
        if task.max_rework > MAX_REWORK {
            return Err(anyhow!(
                "任务 {} 的返工上限不能超过 {MAX_REWORK} 轮",
                task.id
            ));
        }
        if task.max_rework > 0 && !task.gate_downstream {
            return Err(anyhow!("任务 {} 设置返工上限需要同时开启结论把关", task.id));
        }
    }
    validate_route_rules(&input.tasks)?;
    let mut visited = HashSet::new();
    loop {
        let before = visited.len();
        for task in &input.tasks {
            if task.depends_on.iter().all(|d| visited.contains(d)) {
                visited.insert(task.id.clone());
            }
        }
        if visited.len() == ids.len() {
            break;
        }
        if before == visited.len() {
            return Err(anyhow!("任务依赖存在循环"));
        }
    }
    // 传递冗余的依赖线只会把画布画乱：前置已经经由其他前置可达时，直接连线是多余的。
    // 两种例外：「任一完成即继续」的汇合任务靠直接连线提前放行，语义不同；
    // 分流节点的出线是选项声明，不参与化简。
    let kind_of: HashMap<&str, &str> = input
        .tasks
        .iter()
        .map(|task| (task.id.as_str(), task.kind.as_str()))
        .collect();
    for task in &input.tasks {
        if task.wait_for == "any" {
            continue;
        }
        for dep in &task.depends_on {
            if kind_of.get(dep.as_str()) == Some(&ROUTE_KIND) {
                continue;
            }
            let redundant = task.depends_on.iter().any(|other| {
                other != dep && ancestor_ids(&input.tasks, other).contains(dep.as_str())
            });
            if redundant {
                return Err(anyhow!(
                    "任务 {} 重复依赖 {}：它已经经由其他前置在该任务上游，这条连线可以删掉",
                    task.id,
                    dep
                ));
            }
        }
    }
    for task in &input.tasks {
        if matches!(
            task.role.as_str(),
            "as-independent-reviewer"
                | "as-quality-citation-auditor"
                | "as-research-package-curator"
        ) {
            let mut ancestors: HashSet<String> = task.depends_on.iter().cloned().collect();
            loop {
                let before = ancestors.len();
                for candidate in &input.tasks {
                    if ancestors.contains(&candidate.id) {
                        ancestors.extend(candidate.depends_on.iter().cloned());
                    }
                }
                if ancestors.len() == before {
                    break;
                }
            }
            // 独立审稿只需要“待审材料”里的至少一个上游，不能要求计划中
            // 每个非审查角色都是它的祖先：分流、人工任务、成稿等常常排在
            // 审稿之后。审计/归档仍要求各自的上游审查者在祖先集合里。
            if task.role == "as-independent-reviewer" {
                let has_material = input.tasks.iter().any(|upstream| {
                    !matches!(
                        upstream.role.as_str(),
                        "as-independent-reviewer"
                            | "as-quality-citation-auditor"
                            | "as-research-package-curator"
                    ) && ancestors.contains(&upstream.id)
                });
                if !has_material {
                    return Err(anyhow!("审查任务必须依赖待审材料: {}", task.id));
                }
                continue;
            }
            for upstream in &input.tasks {
                let required = match task.role.as_str() {
                    "as-quality-citation-auditor" => upstream.role == "as-independent-reviewer",
                    _ => upstream.role == "as-quality-citation-auditor",
                };
                if required && !ancestors.contains(&upstream.id) {
                    return Err(anyhow!(
                        "审查任务必须依赖待审材料，归档必须依赖审查: {} -> {}",
                        upstream.id,
                        task.id
                    ));
                }
            }
        }
    }
    if let Some(profile) = crate::local::research::workflows().get(mode) {
        for required in &profile.required_roles {
            if !input.tasks.iter().any(|t| &t.role == required) {
                return Err(anyhow!("{} 计划缺少预设专家: {required}", profile.title));
            }
        }
        for task in &input.tasks {
            if profile.forbidden_roles.contains(&task.role) {
                return Err(anyhow!("{} 跳过专家: {}", profile.title, task.role));
            }
            let mut ancestors: HashSet<&str> = task.depends_on.iter().map(String::as_str).collect();
            loop {
                let before = ancestors.len();
                for candidate in &input.tasks {
                    if ancestors.contains(candidate.id.as_str()) {
                        ancestors.extend(candidate.depends_on.iter().map(String::as_str));
                    }
                }
                if ancestors.len() == before {
                    break;
                }
            }
            for [before, after] in &profile.dependencies {
                if &task.role == after
                    && input
                        .tasks
                        .iter()
                        .filter(|t| &t.role == before)
                        .any(|t| !ancestors.contains(t.id.as_str()))
                {
                    return Err(anyhow!(
                        "{} 预设依赖缺失: {before} -> {after}",
                        profile.title
                    ));
                }
            }
        }
    }
    // 专家团自动编排以独立审稿+引用审计兜底；用户显式提交的方法按其编排执行（W1 契约另行约束）。
    if (mode == "team" && !explicit_method) || mode == "review" {
        for required in ["as-independent-reviewer", "as-quality-citation-auditor"] {
            if !input.tasks.iter().any(|t| t.role == required) {
                return Err(anyhow!("计划必须包含独立审稿和引用审计"));
            }
        }
    }
    Ok(())
}

/// 条件分流与汇合的共享规则：草稿保存与计划提交共用同一套校验，
/// 保证画布保存、提交计划与引擎执行对分支拓扑的理解一致。
pub fn validate_route_rules(tasks: &[TaskSpec]) -> Result<()> {
    for task in tasks {
        match task.kind.as_str() {
            "" | "agent" => {
                if task.route.is_some() {
                    return Err(anyhow!("任务 {} 不是分流节点，不能配置分流条件", task.id));
                }
            }
            "route" => {
                if !task.role.is_empty() {
                    return Err(anyhow!("分流节点 {} 不选择专家", task.id));
                }
                if task.requires_approval || task.gate_downstream || task.max_rework > 0 {
                    return Err(anyhow!(
                        "分流节点 {} 不支持完成后确认、结论把关或返工",
                        task.id
                    ));
                }
                if task.depends_on.is_empty() {
                    return Err(anyhow!(
                        "分流节点 {} 还没有前置任务：先从上游连一条线进来",
                        task.id
                    ));
                }
                let Some(route) = task.route.as_ref() else {
                    return Err(anyhow!("分流节点 {} 缺少分流条件", task.id));
                };
                let branches = route.effective_branches();
                // 「判断不了时」的去向：智能体判断是一个直连下游任务（旧计划填的是命名分支 id，
                // 只要那个分支挂着直连下游任务，就仍折算得到任务），固定规则是一条分支。
                let default_ok = if route.is_agent_judged() {
                    tasks.iter().any(|candidate| {
                        candidate.depends_on.iter().any(|dep| dep == &task.id)
                            && (candidate.id == route.default_branch
                                || candidate.route_branch == route.default_branch)
                    })
                } else {
                    branches
                        .iter()
                        .any(|branch| branch.id == route.default_branch)
                };
                if !route.default_branch.is_empty() && !default_ok {
                    return Err(anyhow!(
                        "分流节点 {} 的兜底去向无效: {}",
                        task.id,
                        route.default_branch
                    ));
                }
                match route.on.as_str() {
                    ROUTE_AGENT => {
                        // 智能体判断：标准由研究负责人撰写，选项是全部直连的下游任务，
                        // 智能体在其中选一个继续，判断记录是它声明的唯一产物。
                        if route.criteria.trim().is_empty()
                            || route.criteria.chars().count() > 24000
                        {
                            return Err(anyhow!("分流节点 {} 需要判断标准（1–24000 字）", task.id));
                        }
                        if !route.source.is_empty() || !route.verdict_is.is_empty() {
                            return Err(anyhow!(
                                "分流节点 {} 由智能体判断，不需要选择来源产物或结论值",
                                task.id
                            ));
                        }
                        let options = tasks
                            .iter()
                            .filter(|candidate| {
                                candidate.depends_on.iter().any(|dep| dep == &task.id)
                            })
                            .count();
                        if !(2..=MAX_ROUTE_BRANCHES).contains(&options) {
                            return Err(anyhow!(
                                "分流节点 {} 需要 2–{} 个直连下游任务作为判断选项",
                                task.id,
                                MAX_ROUTE_BRANCHES
                            ));
                        }
                        if task.outputs != vec![route_decision_path_for(&task.id)] {
                            return Err(anyhow!(
                                "分流节点 {} 的判断记录必须声明为唯一产物：{}",
                                task.id,
                                route_decision_path_for(&task.id)
                            ));
                        }
                    }
                    "verdict" | "failure" => {
                        if !route.criteria.is_empty() || !route.branches.is_empty() {
                            return Err(anyhow!(
                                "分流节点 {} 按固定规则判断，只有「成立 / 不成立」两条分支；要起名或加分支请改为智能体判断",
                                task.id
                            ));
                        }
                        if !task.outputs.is_empty() {
                            return Err(anyhow!("分流节点 {} 不产出文件", task.id));
                        }
                        if !task.inputs.is_empty() {
                            return Err(anyhow!("分流节点 {} 不读取输入产物", task.id));
                        }
                        if route.on == "verdict" {
                            if route.verdict_is != "pass" && route.verdict_is != "blocked" {
                                return Err(anyhow!(
                                    "分流节点 {} 的结论条件只允许「通过」或「有问题」",
                                    task.id
                                ));
                            }
                            let owner = tasks.iter().find(|candidate| {
                                candidate
                                    .outputs
                                    .iter()
                                    .any(|output| output == &route.source)
                            });
                            let Some(owner) = owner else {
                                return Err(anyhow!(
                                    "分流节点 {} 的条件来源 {} 不是任何任务的产物",
                                    task.id,
                                    route.source
                                ));
                            };
                            if !ancestor_ids(tasks, &task.id).contains(owner.id.as_str()) {
                                return Err(anyhow!(
                                    "分流节点 {} 的条件来源必须来自上游任务的产物",
                                    task.id
                                ));
                            }
                            if !owner.gate_downstream {
                                return Err(anyhow!(
                                    "产物 {} 所在任务 {} 未开启结论把关，分流没有可读取的结论",
                                    route.source,
                                    owner.id
                                ));
                            }
                        } else if !route.source.is_empty() || !route.verdict_is.is_empty() {
                            return Err(anyhow!(
                                "分流节点 {} 的「上游失败」条件不需要选择来源产物或结论值",
                                task.id
                            ));
                        }
                    }
                    other => {
                        return Err(anyhow!("分流节点 {} 的条件类型无效: {other}", task.id));
                    }
                }
            }
            "human" => {
                if !task.role.is_empty() {
                    return Err(anyhow!("人工任务 {} 不选择专家：由你亲自完成", task.id));
                }
                if task.outputs.len() != 1 {
                    return Err(anyhow!(
                        "人工任务 {} 需要恰好一个产物路径：你的提交会写入它",
                        task.id
                    ));
                }
                if task.requires_approval {
                    return Err(anyhow!(
                        "人工任务 {} 不需要完成后确认：你的提交本身就是产出",
                        task.id
                    ));
                }
                if task.gate_downstream || task.max_rework > 0 {
                    return Err(anyhow!("人工任务 {} 不支持结论把关或返工", task.id));
                }
                if task.route.is_some() || !task.route_branch.is_empty() {
                    return Err(anyhow!("人工任务 {} 不支持分流或分支配置", task.id));
                }
            }
            "experiment" => {
                if !task.role.is_empty() {
                    return Err(anyhow!(
                        "实验节点 {} 不选择专家：运行由引擎按已批准的契约提交",
                        task.id
                    ));
                }
                if task.outputs.is_empty() || task.outputs.len() > 30 {
                    return Err(anyhow!(
                        "实验节点 {} 需要 1–30 个产物路径：运行结束后按它们验收",
                        task.id
                    ));
                }
                if task.requires_approval {
                    return Err(anyhow!(
                        "实验节点 {} 不需要完成后确认：G2/G3 批准即授权运行",
                        task.id
                    ));
                }
                if task.gate_downstream || task.max_rework > 0 {
                    return Err(anyhow!("实验节点 {} 不支持结论把关或返工", task.id));
                }
                if task.route.is_some() || !task.route_branch.is_empty() {
                    return Err(anyhow!("实验节点 {} 不支持分流或分支配置", task.id));
                }
            }
            other => {
                return Err(anyhow!("任务 {} 的节点类型无效: {other}", task.id));
            }
        }
        match task.wait_for.as_str() {
            "" | "all" => {}
            "any" => {
                if task.depends_on.len() < 2 {
                    return Err(anyhow!(
                        "任务 {} 的汇合策略「任一完成」需要至少两条前置连线",
                        task.id
                    ));
                }
            }
            other => {
                return Err(anyhow!("任务 {} 的汇合策略无效: {other}", task.id));
            }
        }
        if !task.route_branch.is_empty()
            && !task.depends_on.iter().any(|dep| {
                tasks
                    .iter()
                    .any(|candidate| candidate.id == *dep && candidate.kind == ROUTE_KIND)
            })
        {
            return Err(anyhow!(
                "任务 {} 标记了分支，但它的前置里没有分流节点",
                task.id
            ));
        }
    }
    // 分支拓扑（固定规则）：每个后续任务都要标一条「成立 / 不成立」，每条分支都要有后续任务。
    // 智能体判断的选项就是全部直连下游，数量在逐任务检查里把关，这里不再重复。
    for route in tasks.iter().filter(|task| task.kind == ROUTE_KIND) {
        let Some(spec) = route.route.as_ref() else {
            continue;
        };
        if spec.is_agent_judged() {
            continue;
        }
        let branches = spec.effective_branches();
        let children = tasks
            .iter()
            .filter(|candidate| candidate.depends_on.iter().any(|dep| dep == &route.id))
            .collect::<Vec<_>>();
        for child in &children {
            if !branches
                .iter()
                .any(|branch| branch.id == child.route_branch)
            {
                return Err(anyhow!(
                    "任务 {} 连在分流节点 {} 上，但还没有标记它走哪条分支",
                    child.id,
                    route.id
                ));
            }
        }
        for branch in &branches {
            if !children.iter().any(|child| child.route_branch == branch.id) {
                return Err(anyhow!(
                    "分流节点 {} 的分支「{}」还没有后续任务：每条分支都要接至少一个任务",
                    route.id,
                    branch.label
                ));
            }
        }
    }
    Ok(())
}

pub(crate) fn migrate(conn: &rusqlite::Connection) -> Result<()> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS research_studies (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL UNIQUE, document TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS research_studies_project ON research_studies(project_id);
        CREATE TABLE IF NOT EXISTS research_sessions (session_id TEXT PRIMARY KEY, study_id TEXT NOT NULL, task_id TEXT NOT NULL, version INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS chat_activity_spans (id INTEGER PRIMARY KEY, message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE, session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE, started_at INTEGER NOT NULL, observed_at INTEGER NOT NULL, ended_at INTEGER, complete INTEGER NOT NULL);
        CREATE UNIQUE INDEX IF NOT EXISTS chat_activity_spans_open ON chat_activity_spans(message_id) WHERE ended_at IS NULL;
        CREATE INDEX IF NOT EXISTS chat_activity_spans_session ON chat_activity_spans(session_id);
        CREATE TABLE IF NOT EXISTS research_experiments (experiment_id TEXT PRIMARY KEY, study_id TEXT NOT NULL, task_id TEXT NOT NULL, version INTEGER NOT NULL);
        CREATE TRIGGER IF NOT EXISTS research_project_cleanup AFTER DELETE ON local_projects BEGIN
        DELETE FROM research_sessions WHERE study_id IN (SELECT id FROM research_studies WHERE project_id=OLD.id);
        DELETE FROM research_experiments WHERE study_id IN (SELECT id FROM research_studies WHERE project_id=OLD.id);
        DELETE FROM research_studies WHERE project_id=OLD.id; END;")?;
    claims::migrate(conn)?;
    material_citations::migrate(conn)?;
    metric_citations::migrate(conn)?;
    delivery::migrate(conn)?;
    archive_retention::migrate(conn)?;
    conn.execute_batch(&format!(
        "CREATE INDEX IF NOT EXISTS idx_research_studies_active ON research_studies(id) WHERE {ACTIVE_STUDY_FILTER}"
    ))?;
    Ok(())
}
