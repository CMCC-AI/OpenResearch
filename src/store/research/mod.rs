//! Durable research orchestration. One versioned aggregate is updated under a
//! SQLite write transaction; native chats, experiments and runs remain canonical.
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{now_ms, Store, StoredRun};
use crate::error::{anyhow, Result};

mod archive_retention;
pub use archive_retention::ArchiveGcWindow;
mod claims;
mod delivery;
pub use delivery::{DeliverySnapshot, PreparedDelivery};
mod evidence;
mod material_citations;
mod metric_citations;
pub use claims::ClaimAmendmentInput;
pub use metric_citations::{MetricCitation, MetricSelection};
mod files;
mod plans;

/// The same membership drives accounting and lifecycle protection: the lead,
/// every registered expert (including past plans), and their chat descendants.
/// UNION deduplicates overlapping roots and terminates even for legacy cycles.
pub(super) const RESEARCH_MEMBERS_CTE: &str =
    "WITH RECURSIVE members(id) AS (SELECT ?2 UNION SELECT session_id FROM research_sessions WHERE study_id=?1 UNION SELECT s.id FROM chat_sessions s JOIN members m ON s.parent_session_id=m.id OR s.side_parent_session_id=m.id) ";

// Share the exact predicate so SQLite can use the partial index without
// parsing ended studies. Malformed legacy JSON must not prevent index creation.
const ACTIVE_STUDY_FILTER: &str =
    "CASE WHEN json_valid(document) THEN json_extract(document, '$.status') = 'active' ELSE 0 END";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskSpec {
    pub id: String,
    pub role: String,
    pub brief: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    pub outputs: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub force_rerun: bool,
    /// 声明要读取的上游产物路径；派发时注入子会话提示词并核对哈希。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub inputs: Vec<String>,
    /// 完成后需用户在人工确认页批准（G5:{任务id}）才放行下游。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub requires_approval: bool,
    /// 结论把关：完成时读取 `<首个产物>.verdict.json`，结论为阻塞时拦截下游派发。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub gate_downstream: bool,
    /// 结论为阻塞时自动带意见返工上游的轮数上限（0–3）。
    #[serde(default, skip_serializing_if = "is_zero")]
    pub max_rework: u32,
    /// 节点类型：空或 "agent" 为专家任务；"route" 为条件分流节点（引擎求值，不派发专家会话）。
    /// 空值兼容旧计划，不参与 plan_scope 哈希，已批准计划的哈希保持不变。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub kind: String,
    /// kind = "route" 时的条件定义；专家任务必须留空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route: Option<RouteSpec>,
    /// 分流节点直接下游的分支标记："then"（条件成立）或 "else"（不成立）。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub route_branch: String,
    /// 多前置汇合策略：空或 "all"（默认，全部完成/跳过）｜"any"（任一完成即继续）。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub wait_for: String,
    /// 已下线的「逐项处理」节点定义（旧 kind = "foreach"）。只为读出旧草稿与旧计划保留：
    /// 原样往返、键名不变，已批准计划的 plan_scope 哈希不受影响；新计划的校验会拒绝这种节点。
    #[serde(default, rename = "forEach", skip_serializing_if = "Option::is_none")]
    pub retired_for_each: Option<serde_json::Value>,
    /// 已下线的「事件等待」节点定义（旧 kind = "wait"），作用同上。
    #[serde(default, rename = "waitStep", skip_serializing_if = "Option::is_none")]
    pub retired_wait_step: Option<serde_json::Value>,
}
fn is_zero(value: &u32) -> bool {
    *value == 0
}
/// 分流节点的条件定义。固定规则（verdict / failure）由引擎求值，恒为「成立 / 不成立」两条分支；
/// 智能体判断（agent）由流程管控智能体按研究负责人写的 `criteria`，在直连的下游任务里选一个继续。
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RouteSpec {
    /// "verdict" 读取上游结论文件；"failure" 在任一直接前置执行失败时成立；
    /// "agent" 由流程管控智能体判断。
    pub on: String,
    /// verdict 谓词的来源产物路径（须为上游任务的产物，其旁存在 .verdict.json）。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source: String,
    /// verdict 谓词的成立值："pass" 或 "blocked"。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub verdict_is: String,
    /// 判断不了时的兜底去向：结论永远出不来（来源失败或被跳过），或智能体给不出列表内的去向。
    /// 固定规则为 "then" 或 "else"，智能体判断为下游任务 id；空串表示不兜底，停下等研究负责人处理。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub default_branch: String,
    /// 智能体判断的判断标准（自然语言）：由研究负责人撰写，进入计划哈希与确认范围。仅 on = "agent"。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub criteria: String,
    /// 旧版智能体判断的命名分支，已下线：读入时接受、原样往返，不再参与判断。
    /// 必须原样往返：`plan_scope` 由任务 spec 的序列化结果算哈希，丢掉旧字段会让
    /// 升级前已批准的研究被判成「计划有变」而卡在确认门。新计划不会产生这个字段。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub branches: Vec<RouteBranch>,
}
/// 智能体判断的一条分支：画布连线上的名字。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RouteBranch {
    /// 分支 id：后续任务用 routeBranch 指向它，判断记录里也填它。
    pub id: String,
    /// 画布与运行视图显示的分支名。
    pub label: String,
    /// 旧数据里每条分支的「什么时候走这里」说明，与判断标准重复，已下线：
    /// 读入时接受、原样往返（同上，保住旧计划的 `plan_scope` 哈希），新数据不再产生。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub when: String,
}
/// 一个分流节点最多有几条分支。
pub const MAX_ROUTE_BRANCHES: usize = 6;
impl RouteSpec {
    pub fn is_agent_judged(&self) -> bool {
        self.on == ROUTE_AGENT
    }
    /// 可选分支：智能体判断用显式列表，固定规则恒为「成立 / 不成立」两条。
    pub fn effective_branches(&self) -> Vec<RouteBranch> {
        if !self.branches.is_empty() {
            return self.branches.clone();
        }
        [(ROUTE_THEN, "成立"), (ROUTE_ELSE, "不成立")]
            .into_iter()
            .map(|(id, label)| RouteBranch {
                id: id.into(),
                label: label.into(),
                when: String::new(),
            })
            .collect()
    }
}
/// 分流节点最近一次求值结果，持久化在任务上供界面与排查追溯。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RouteDecision {
    /// "matched"（选中一条分支）、"unmatched"（固定规则不成立，走 else）
    /// 或 "fallback"（判断不了，按兜底分支放行）。
    pub outcome: String,
    /// 选中的分支：固定规则为 "then" / "else"，智能体判断为分支 id。旧记录没有此字段，按 outcome 推断。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub branch: String,
    /// 求值依据：上游结论状态、前置失败情况或智能体给出的理由，人类可读。
    pub basis: String,
    pub decided_at: i64,
}
/// 分流节点求值后的分支与任务状态常量。
pub const ROUTE_KIND: &str = "route";
pub const ROUTE_THEN: &str = "then";
pub const ROUTE_ELSE: &str = "else";
pub const ROUTE_AGENT: &str = "agent";
pub const TASK_SKIPPED: &str = "skipped";
/// 结论把关任务的机器可读验收结论，来自产物旁的 `<首个产物>.verdict.json`。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskVerdict {
    /// `pass` 或 `blocked`。
    pub status: String,
    pub reasons: Vec<String>,
    pub path: String,
    pub sha256: String,
}
pub const MAX_REWORK: u32 = 3;
/// 结论文件与产物一一对应：`review/independent.md` → `review/independent.md.verdict.json`。
pub fn verdict_path_for(output: &str) -> String {
    format!("{output}.verdict.json")
}
pub fn parse_verdict(path: &str, sha256: String, bytes: &[u8]) -> Result<TaskVerdict> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct VerdictFile {
        verdict: String,
        #[serde(default)]
        reasons: Vec<String>,
    }
    let file: VerdictFile = serde_json::from_slice(bytes)
        .map_err(|error| anyhow!("结论文件 {path} 不是有效的结论 JSON: {error}"))?;
    let status = match file.verdict.as_str() {
        "pass" => "pass",
        "blocked" => "blocked",
        other => {
            return Err(anyhow!(
                "结论文件 {path} 的 verdict 必须是 pass 或 blocked，当前为 {other}"
            ))
        }
    };
    if file.reasons.len() > 20 || file.reasons.iter().any(|r| r.len() > 500) {
        return Err(anyhow!(
            "结论文件 {path} 的 reasons 最多 20 条且每条不超过 500 字"
        ));
    }
    if status == "blocked" && file.reasons.iter().all(|r| r.trim().is_empty()) {
        return Err(anyhow!(
            "结论文件 {path} 结论为阻塞，需要在 reasons 中给出具体修订意见"
        ));
    }
    Ok(TaskVerdict {
        status: status.into(),
        reasons: file.reasons,
        path: path.into(),
        sha256,
    })
}
/// 智能体判断的判断记录：每个智能体分流声明它作为唯一产物，运行后留下分支与理由供追溯。
pub fn route_decision_path_for(task_id: &str) -> String {
    format!("routes/{task_id}.decision.json")
}
/// 流程管控智能体的一次判断结果。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RouteChoice {
    /// 选中的下游任务 id；None 表示智能体按标准判断不了（记录里 branch 留空）。
    pub branch: Option<String>,
    pub reason: String,
}
/// 解析判断记录 `{"branch":"<下游任务 id>","reason":"…"}`。branch 只能是 `allowed` 里的一项或留空；
/// 空理由、未知字段、列表外的去向一律拒绝，不猜、不默认。
pub fn parse_route_decision(path: &str, bytes: &[u8], allowed: &[String]) -> Result<RouteChoice> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct DecisionFile {
        #[serde(default)]
        branch: String,
        reason: String,
    }
    let file: DecisionFile = serde_json::from_slice(bytes)
        .map_err(|error| anyhow!("判断记录 {path} 不是有效的判断 JSON: {error}"))?;
    let reason = file.reason.trim();
    if reason.is_empty() || reason.chars().count() > 2000 {
        return Err(anyhow!(
            "判断记录 {path} 的 reason 需要 1–2000 字，说明依据了哪些材料"
        ));
    }
    let branch = file.branch.trim();
    let branch = if branch.is_empty() {
        None
    } else if allowed.iter().any(|entry| entry == branch) {
        Some(branch.to_string())
    } else {
        let allowed = allowed
            .iter()
            .map(|entry| entry.as_str())
            .collect::<Vec<_>>()
            .join(" / ");
        return Err(anyhow!(
            "判断记录 {path} 的 branch 只能是 {allowed} 之一，当前为 {branch}"
        ));
    };
    Ok(RouteChoice {
        branch,
        reason: reason.to_string(),
    })
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow: Option<String>,
    pub summary: String,
    pub tasks: Vec<TaskSpec>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Artifact {
    pub path: String,
    pub sha256: String,
    pub bytes: u64,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RunContract {
    pub experiment_id: String,
    pub revision: String,
    pub command: String,
    pub options: serde_json::Value,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResearchTask {
    #[serde(flatten)]
    pub spec: TaskSpec,
    pub state: String,
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub previous_sessions: Vec<String>,
    #[serde(default)]
    pub attempts: u32,
    #[serde(default)]
    pub contract_batch: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_nudge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_nudge_turn_id: Option<String>,
    pub summary: Option<String>,
    pub artifacts: Vec<Artifact>,
    /// Files present when this attempt was bound. Unchanged files require an
    /// explicit `research finish` acknowledgement; absence means legacy data.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_baseline: Option<Vec<Artifact>>,
    pub run_contract: Option<RunContract>,
    pub run_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub previous_run_ids: Vec<String>,
    #[serde(default)]
    pub evidence_digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<crate::workflow::AgentSnapshot>,
    /// 结论把关任务最近一次验收结论；返工期间保留供界面展示，下一次验收覆盖。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub verdict: Option<TaskVerdict>,
    /// 结论阻塞触发的自动返工已用轮数（上限为 spec.max_rework）。
    #[serde(default, skip_serializing_if = "is_zero")]
    pub rework_count: u32,
    /// 返工时附加给直接上游的修订意见，派发时注入提示词，验收后清空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rework_feedback: Option<String>,
    /// 分流节点最近一次求值结果；返工/计划修订重置时清空，重新求值。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub route_decision: Option<RouteDecision>,
}
/// 人工任务等待用户提交时的状态：派发资格已满足，等待用户在任务卡提交产物。
pub const TASK_AWAITING: &str = "awaiting";
impl ResearchTask {
    pub fn run_gate_scope(&self) -> Result<String> {
        let contract = self
            .run_contract
            .as_ref()
            .ok_or_else(|| anyhow!("先用 prepare-run 绑定真实实验"))?;
        let batch = self.contract_batch;
        if batch == 0 {
            Ok(serde_json::to_string(contract)?)
        } else {
            let mut scope = serde_json::to_value(contract)?;
            if let Some(obj) = scope.as_object_mut() {
                obj.insert("batch".into(), serde_json::json!(batch));
            }
            Ok(serde_json::to_string(&scope)?)
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResearchPlan {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow_source: Option<crate::workflow::WorkflowSource>,
    /// Immutable package IDs visible on the lead's branch when this plan was created.
    /// None is legacy data; Some(empty) explicitly fixes a plan with no materials.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub material_ids: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workflow: Option<String>,
    pub summary: String,
    pub tasks: Vec<ResearchTask>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HumanDecision {
    pub id: String,
    pub gate: String,
    pub scope: String,
    pub scope_hash: String,
    pub version: u32,
    pub status: String,
    pub reason: Option<String>,
    pub approver: Option<String>,
    pub requested_at: i64,
    pub decided_at: Option<i64>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClaimInput {
    pub text: String,
    pub support: String,
    pub source: String,
    pub location: Option<String>,
    pub run_id: Option<String>,
    pub line_start: Option<usize>,
    pub line_end: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub material_read_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metric: Option<MetricSelection>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceClaim {
    pub id: String,
    #[serde(flatten)]
    pub input: ClaimInput,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub material_citation: Option<super::material_reads::MaterialCitation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metric_citation: Option<MetricCitation>,
    pub commit_sha: Option<String>,
    pub log_sha256: Option<String>,
    pub excerpt: Option<String>,
    pub created_at: i64,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelBlock {
    /// 触发额度失败的研究会话（负责人或某个专家）。
    pub session_id: String,
    /// 该会话当时使用的模型；没有显式模型时为空。
    pub model: Option<String>,
    pub created_at: i64,
}
/// Result of switching a blocked study to a new model.
pub struct ModelSwitch {
    pub lead_session: String,
    /// The lead itself hit the limit, so it needs an explicit continuation.
    pub lead_failed: bool,
    /// Dedupes the continuation note when the same block is switched twice.
    pub block_created_at: i64,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Study {
    pub id: String,
    pub project_id: String,
    pub session_id: String,
    pub mode: String,
    pub objective: String,
    pub status: String,
    pub plans: Vec<ResearchPlan>,
    pub decisions: Vec<HumanDecision>,
    pub claims: Vec<EvidenceClaim>,
    /// 带草稿创建新会话时先暂存草稿 id，等首条带材料的用户消息入库时在同一事务里登记计划 v1，
    /// 避免材料范围在消息上传前冻结为空、专家抢跑。计划登记后清除。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_workflow_draft_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub claim_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub material_citation_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metric_citation_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_error: Option<String>,
    /// 已确认交付仍然有效，但工作区文件在确认后被改动；这不是阻断错误。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_notice: Option<String>,
    /// `delivery_notice` 的来源：`human`（人工产物对账）或 `package`（交付包校验）。
    /// 写入方只清除自己的提示，避免两个周期任务互相清掉对方造成提示振荡。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_notice_source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery_snapshot: Option<DeliverySnapshot>,
    /// 模型额度耗尽后的研究级阻断：派发停止、由负责人对话上的换模型卡片清除。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_block: Option<ModelBlock>,
    /// 上次换模型的时刻：换模型前已在跑的 turn 失败时不得重新阻断。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_switched_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}
fn same_json_encoding(left: &serde_json::Value, right: &serde_json::Value) -> bool {
    use serde_json::Value;
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => {
            left == right && left.as_f64().map(f64::to_bits) == right.as_f64().map(f64::to_bits)
        }
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| same_json_encoding(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|((left_key, left), (right_key, right))| {
                        left_key == right_key && same_json_encoding(left, right)
                    })
        }
        _ => left == right,
    }
}

impl Study {
    fn same_document(&self, other: &Self) -> bool {
        if self != other {
            return false;
        }
        // RunContract.options is the open JSON subtree. Value equality alone
        // equates -0.0 and 0.0, while approval scopes distinguish their encoding.
        self.plans
            .iter()
            .flat_map(|plan| &plan.tasks)
            .zip(other.plans.iter().flat_map(|plan| &plan.tasks))
            .all(
                |(left, right)| match (&left.run_contract, &right.run_contract) {
                    (Some(left), Some(right)) => same_json_encoding(&left.options, &right.options),
                    _ => true, // Structural equality above already checked presence.
                },
            )
    }

    pub fn plan(&self) -> Result<&ResearchPlan> {
        self.plans.last().ok_or_else(|| anyhow!("先提交研究计划"))
    }
    pub fn plan_mut(&mut self) -> Result<&mut ResearchPlan> {
        self.plans
            .last_mut()
            .ok_or_else(|| anyhow!("先提交研究计划"))
    }
    pub fn task(&self, id: &str) -> Result<&ResearchTask> {
        self.plan()?
            .tasks
            .iter()
            .find(|t| t.spec.id == id)
            .ok_or_else(|| anyhow!("任务不存在: {id}"))
    }
    pub fn task_mut(&mut self, id: &str) -> Result<&mut ResearchTask> {
        self.plan_mut()?
            .tasks
            .iter_mut()
            .find(|t| t.spec.id == id)
            .ok_or_else(|| anyhow!("任务不存在: {id}"))
    }
    pub fn ensure_active(&self) -> Result<()> {
        if self.status != "active" {
            return Err(anyhow!(if self.status == "paused" {
                "研究已暂停，请先继续研究"
            } else {
                "研究已停止"
            }));
        }
        Ok(())
    }
    /// G1（研究范围）与 G4（成果交付）是逻辑节点：登记即开跑、验收即交付，不再人工确认。
    /// 决策记录仍保留（批准人标记为 system-auto）作审计轨迹；提案模式的交付门是 G3，不在此列。
    pub fn gate_is_logical(gate: &str) -> bool {
        matches!(gate, "G1" | "G4")
    }
    pub fn require_gate(&self, gate: &str, scope: &str) -> Result<()> {
        if Self::gate_is_logical(gate) {
            return Ok(());
        }
        let version = self.plan()?.version;
        let hash = digest(scope.as_bytes());
        if !self.decisions.iter().any(|d| {
            d.version == version && d.gate == gate && d.scope_hash == hash && d.status == "approved"
        }) {
            return Err(anyhow!("{gate} 尚未批准当前版本，请在研究面板确认"));
        }
        Ok(())
    }
    pub fn request_gate(&mut self, gate: &str, scope: String) -> Result<()> {
        let version = self.plan()?.version;
        let hash = digest(scope.as_bytes());
        let is_plan_wide =
            gate == "G1" || gate == crate::local::research::delivery_gate(self.workflow_mode());
        if is_plan_wide {
            for d in &mut self.decisions {
                if d.version == version
                    && d.gate == gate
                    && d.scope_hash != hash
                    && d.status != "superseded"
                {
                    d.status = "superseded".into();
                }
            }
        }
        if self.decisions.iter().any(|d| {
            d.version == version
                && d.gate == gate
                && d.scope_hash == hash
                && d.status != "superseded"
        }) {
            return Ok(());
        }
        let logical = Self::gate_is_logical(gate);
        self.decisions.push(HumanDecision {
            id: uuid::Uuid::new_v4().to_string(),
            gate: gate.into(),
            scope,
            scope_hash: hash,
            version,
            status: if logical { "approved" } else { "pending" }.into(),
            reason: None,
            approver: if logical {
                Some("system-auto".into())
            } else {
                None
            },
            requested_at: now_ms(),
            decided_at: if logical { Some(now_ms()) } else { None },
        });
        Ok(())
    }
    /// 旧数据里可能还留着待确认的 G1/G4：逻辑节点不再等待人工，统一补记为系统批准。
    pub fn auto_approve_logical_gates(&mut self) -> bool {
        let mut changed = false;
        for d in &mut self.decisions {
            if d.status == "pending" && Self::gate_is_logical(&d.gate) {
                d.status = "approved".into();
                d.approver = Some("system-auto".into());
                d.decided_at = Some(now_ms());
                changed = true;
            }
        }
        changed
    }
    pub fn supersede_gate(&mut self, gate: &str) -> Result<()> {
        let version = self.plan()?.version;
        for d in &mut self.decisions {
            if d.version == version && d.gate == gate && d.status != "superseded" {
                d.status = "superseded".into();
            }
        }
        Ok(())
    }
    /// Automatic team studies select a route per versioned plan; manual studies keep their explicit route.
    pub fn workflow_mode(&self) -> &str {
        if self.mode == "team" {
            self.plans
                .last()
                .and_then(|p| p.workflow.as_deref())
                .unwrap_or("team")
        } else {
            &self.mode
        }
    }
    /// 当前交付快照是否已通过交付门（默认 G4）人工确认；研究成果页与下载入口共用这一判定。
    pub fn delivery_approved(&self) -> bool {
        let Some(snapshot) = self.delivery_snapshot.as_ref() else {
            return false;
        };
        let gate = crate::local::research::delivery_gate(self.workflow_mode());
        self.decisions.iter().any(|d| {
            d.version == self.plans.last().map_or(0, |p| p.version)
                && d.gate == gate
                && d.status == "approved"
                && d.scope_hash == snapshot.scope_hash
        })
    }
    pub fn plan_scope(&self) -> Result<String> {
        let plan = self.plan()?;
        let mut scope = serde_json::json!({"objective":self.objective,"version":plan.version,"summary":plan.summary,"tasks":plan.tasks.iter().map(|t| &t.spec).collect::<Vec<_>>()});
        // Preserve existing approval hashes when deserializing older plans.
        if let Some(workflow) = &plan.workflow {
            scope["workflow"] = serde_json::json!(workflow);
        }
        if let Some(ids) = &plan.material_ids {
            scope["materialIds"] = serde_json::json!(ids);
        }
        if let Some(source) = &plan.workflow_source {
            scope["workflowSource"] = serde_json::to_value(source)?;
        }
        let agents: Vec<_> = plan
            .tasks
            .iter()
            .filter_map(|task| {
                task.agent.as_ref().map(|agent| {
                    serde_json::json!({
                        "role": task.spec.role,
                        "promptSha256": digest(agent.prompt.as_bytes()),
                    })
                })
            })
            .collect();
        if !agents.is_empty() {
            scope["agentDefinitions"] = serde_json::json!(agents);
        }
        Ok(serde_json::to_string(&scope)?)
    }
    /// 任务确认门的范围：同一任务产物或摘要变化后哈希随之变化，旧的批准自动失效。
    pub fn task_gate_scope(&self, task_id: &str) -> Result<String> {
        let task = self.task(task_id)?;
        let scope = serde_json::json!({
            "kind": "taskApproval",
            "taskId": task_id,
            "version": self.plan()?.version,
            "artifacts": task.artifacts,
            "summary": task.summary,
        });
        Ok(serde_json::to_string(&scope)?)
    }
    pub fn task_gate_id(task_id: &str) -> String {
        format!("G5:{task_id}")
    }
    pub fn ready(&self, id: &str) -> Result<()> {
        self.ensure_active()?;
        if self.model_block.is_some() {
            return Err(anyhow!("模型额度已用完，请先在对话上方切换模型"));
        }
        self.require_gate("G1", &self.plan_scope()?)?;
        let task = self.task(id)?;
        let wait_any = task.spec.wait_for == "any";
        let mut completed = 0usize;
        let mut satisfied = 0usize;
        for dep in &task.spec.depends_on {
            let dep_task = self.task(dep)?;
            if dep_task.state == "completed" {
                completed += 1;
                satisfied += 1;
            } else if dep_task.state == TASK_SKIPPED {
                // 分流未走此分支：默认汇合下视为已满足；「任一完成」不把跳过计入满足数。
                if !wait_any {
                    satisfied += 1;
                }
            } else if !wait_any {
                return Err(anyhow!("前置任务 {dep} 未通过产物验收"));
            }
            if dep_task.state != "completed" {
                continue;
            }
            if dep_task.spec.requires_approval {
                let scope = self.task_gate_scope(dep)?;
                self.require_gate(&Self::task_gate_id(dep), &scope)?;
            }
            if dep_task.spec.gate_downstream
                && dep_task
                    .verdict
                    .as_ref()
                    .is_some_and(|verdict| verdict.status == "blocked")
                && !task.reads_verdict_from(dep_task)
                && !task
                    .spec
                    .route
                    .as_ref()
                    .is_some_and(|route| route.is_agent_judged())
            {
                // 读结论的固定分流与智能体判断读到阻塞结论属于预期（阻塞本身就是
                // 它们的判断输入，走备用路径是分流的本职）；failure 型分流与其余下游维持暂停。
                return Err(anyhow!(
                    "前置任务 {dep} 结论为阻塞，需研究负责人处理后再派发"
                ));
            }
        }
        if task.spec.depends_on.is_empty() {
            // 无前置任务时不需要汇合判定。
        } else if wait_any {
            if completed == 0 {
                return Err(anyhow!("汇合策略为「任一完成」，但前置任务还没有完成的"));
            }
        } else if satisfied < task.spec.depends_on.len() {
            return Err(anyhow!("前置任务未全部通过产物验收或被分流跳过"));
        }
        if task.spec.role == "as-experiment-operator" || task.spec.kind == "experiment" {
            let scope = task.run_gate_scope()?;
            self.require_gate("G2", &scope)?;
            self.require_gate("G3", &scope)?;
        }
        Ok(())
    }
    /// 求值所有就绪的固定规则分流节点并把未选中的分支传播为 skipped。
    /// 幂等：已求值或未就绪的节点保持原状；在派发、验收与后台对账前调用。
    /// 智能体判断的分流不在这里求值：判定由判断对话结束时写入（见 `finish_judged_route`）。
    pub fn resolve_routes(&mut self) -> Result<()> {
        loop {
            let mut changed = false;
            // 求值阶段：先收集待求值节点及其前置快照，再逐个写回，避免同时借用。
            let route_ids: Vec<String> = self
                .plan()?
                .tasks
                .iter()
                .filter(|task| {
                    task.spec.kind == ROUTE_KIND
                        && task.state == "pending"
                        && task.session_id.is_none()
                        && task.spec.route.is_some()
                        && !task
                            .spec
                            .route
                            .as_ref()
                            .is_some_and(|route| route.is_agent_judged())
                })
                .map(|task| task.spec.id.clone())
                .collect();
            for route_id in route_ids {
                let (route, deps) = {
                    let task = self.task(&route_id)?;
                    let route = task.spec.route.clone().unwrap_or_default();
                    let deps: Vec<ResearchTask> = task
                        .spec
                        .depends_on
                        .iter()
                        .filter_map(|dep| self.task(dep).ok())
                        .cloned()
                        .collect();
                    (route, deps)
                };
                if deps.len() != self.task(&route_id)?.spec.depends_on.len() {
                    continue;
                }
                // 正常求值优先；结论出不来且已无法再出（verdict 来源失败或被跳过）时，
                // 按配置的兜底分支放行，分流节点不再无限等待。
                let resolution = route_outcome(&route, &deps)
                    .map(|(matched, basis)| {
                        let branch = if matched { ROUTE_THEN } else { ROUTE_ELSE };
                        (branch, basis, false)
                    })
                    .or_else(|| {
                        let basis = route_fallback(&route, &deps)?;
                        (!route.default_branch.is_empty()).then_some((
                            route.default_branch.as_str(),
                            basis,
                            true,
                        ))
                    });
                let Some((branch, basis, fallback)) = resolution else {
                    continue; // 触发条件尚未就绪或未配置兜底，等下一轮。
                };
                self.apply_route_decision(&route_id, branch, basis, fallback)?;
                changed = true;
            }
            // 传播阶段：前置全部完成或跳过、且至少一个跳过的任务同样跳过；
            // 「任一完成」的汇合不传播，只有全部前置都被跳过时才跳过。
            let candidates: Vec<(String, bool)> = self
                .plan()?
                .tasks
                .iter()
                .filter(|task| {
                    task.state == "pending"
                        && task.session_id.is_none()
                        && !task.spec.depends_on.is_empty()
                })
                .map(|task| {
                    // 只有全部前置都被跳过才传播跳过：混合「已完成 + 已跳过」前置的任务
                    // 仍然运行（跳过的一侧按默认汇合视为已满足），与 ready() 语义一致。
                    let all_deps_skipped = !task.spec.depends_on.is_empty()
                        && task.spec.depends_on.iter().all(|dep| {
                            self.task(dep)
                                .map(|t| t.state == TASK_SKIPPED)
                                .unwrap_or(false)
                        });
                    (task.spec.id.clone(), all_deps_skipped)
                })
                .collect();
            for (task_id, skippable) in candidates {
                if !skippable {
                    continue;
                }
                let task = self.task_mut(&task_id)?;
                if task.state == "pending" && task.session_id.is_none() {
                    task.state = TASK_SKIPPED.into();
                    task.summary = Some("上游分流未选中，任务已跳过。".into());
                    changed = true;
                }
            }
            if !changed {
                return Ok(());
            }
        }
    }
    /// 写入一次分流判定：分流节点转为已完成，没选中的下游任务标为跳过。
    /// 智能体判断的选项是直连的下游任务（记录里填任务 id）；固定规则求值沿用「成立 / 不成立」。
    /// 跳过向更下游的传播由之后的 `resolve_routes` 完成。
    pub fn apply_route_decision(
        &mut self,
        route_id: &str,
        branch: &str,
        basis: String,
        fallback: bool,
    ) -> Result<()> {
        let route = self.task(route_id)?.spec.route.clone().unwrap_or_default();
        let agent_judged = route.is_agent_judged();
        let plan = self.plan()?;
        // 旧计划里判断记录与兜底填的是命名分支 id：折算成直连下游任务 id，
        // 升级前批准的计划也按任务推进；新计划里两者本来就相同。任务 id 先认，
        // 免得某个旧分支 id 恰好同名时把选中的任务换成另一个。
        let branch = if agent_judged
            && !plan.tasks.iter().any(|candidate| {
                candidate.spec.id == branch
                    && candidate.spec.depends_on.iter().any(|dep| dep == route_id)
            }) {
            plan.tasks
                .iter()
                .find(|candidate| {
                    candidate.spec.route_branch == branch
                        && candidate.spec.depends_on.iter().any(|dep| dep == route_id)
                })
                .map(|candidate| candidate.spec.id.clone())
                .unwrap_or_else(|| branch.to_string())
        } else {
            branch.to_string()
        };
        // 显示名：智能体判断用选中的下游任务名；固定规则用分支名。
        let label = if agent_judged {
            plan.tasks
                .iter()
                .find(|entry| entry.spec.id == branch)
                .map(|entry| entry.spec.brief.trim().to_string())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| branch.to_string())
        } else {
            route
                .effective_branches()
                .iter()
                .find(|entry| entry.id == branch)
                .map(|entry| entry.label.clone())
                .unwrap_or_else(|| branch.to_string())
        };
        // 没选中的下游标为跳过：智能体判断按任务 id，固定规则按分支标记。
        let dropped: Vec<String> = plan
            .tasks
            .iter()
            .filter(|candidate| {
                candidate.spec.depends_on.iter().any(|dep| dep == route_id) && {
                    if agent_judged {
                        candidate.spec.id != branch
                    } else {
                        !candidate.spec.route_branch.is_empty()
                            && candidate.spec.route_branch != branch
                    }
                }
            })
            .map(|candidate| candidate.spec.id.clone())
            .collect();
        {
            let task = self.task_mut(route_id)?;
            task.state = "completed".into();
            task.summary = Some(if agent_judged {
                if fallback {
                    format!("分流判定：{basis}，按兜底继续「{label}」。")
                } else {
                    format!("分流判定：{basis}，继续「{label}」。")
                }
            } else if fallback {
                format!("分流判定：{basis}，按兜底走「{label}」分支。")
            } else {
                format!("分流判定：{basis}，走「{label}」分支。")
            });
            task.route_decision = Some(RouteDecision {
                // 固定规则的「不成立」沿用旧记录的 unmatched，其余选中都记 matched；
                // 选中的是哪一个以 branch 为准。
                outcome: if fallback {
                    "fallback".into()
                } else if route.branches.is_empty() && branch == ROUTE_ELSE {
                    "unmatched".into()
                } else {
                    "matched".into()
                },
                branch,
                basis,
                decided_at: now_ms(),
            });
        }
        for child in dropped {
            if let Ok(child_task) = self.task_mut(&child) {
                if child_task.state == "pending" && child_task.session_id.is_none() {
                    child_task.state = TASK_SKIPPED.into();
                    child_task.summary = Some("上游分流未选中此任务，已跳过。".into());
                }
            }
        }
        Ok(())
    }
    /// 智能体判断的收尾：判断对话结束时读取判断记录并写入判定。
    /// 记录缺失或不合法时返回错误，交给派发器的提醒与重试阶梯；智能体明确表示判断不了、
    /// 或对话最终失败时，按「判断不了时怎么办」处理——走约定的兜底分支，或停下来等研究负责人。
    fn finish_judged_route(
        &mut self,
        task_id: &str,
        success: bool,
        summary: &str,
        root: &Path,
        automatic: bool,
    ) -> Result<()> {
        let (route, output) = {
            let task = self.task(task_id)?;
            let route = task
                .spec
                .route
                .clone()
                .ok_or_else(|| anyhow!("分流节点 {task_id} 缺少分流条件"))?;
            (route, route_decision_path_for(task_id))
        };
        let choice = if success {
            let (canonical, mut source) = files::open_artifact(root, &output)?;
            let artifact = Artifact {
                path: output.clone(),
                sha256: source.hash()?,
                bytes: source.bytes(),
            };
            if artifact.bytes == 0 {
                return Err(anyhow!("产物为空: {output}"));
            }
            let sha256 = &artifact.sha256;
            if automatic
                && self
                    .task(task_id)?
                    .output_baseline
                    .as_ref()
                    .is_none_or(|baseline| {
                        baseline
                            .iter()
                            .any(|old| old.path == output && old.sha256 == *sha256)
                    })
            {
                return Err(anyhow!(
                    "产物尚未登记为本轮结果: {output}；请核查后执行 orx research finish 显式登记"
                ));
            }
            let bytes = std::fs::read(&canonical)?;
            // 选项是直连的下游任务；旧计划里判断记录填的是分支 id，按后续任务的分支标记折算成任务 id，
            // 让升级前派发、升级后收尾的旧流程也能验收。
            let plan = self.plan()?;
            let children: Vec<String> = plan
                .tasks
                .iter()
                .filter(|candidate| candidate.spec.depends_on.iter().any(|dep| dep == task_id))
                .map(|candidate| candidate.spec.id.clone())
                .collect();
            let mut allowed = children.clone();
            allowed.extend(route.branches.iter().map(|branch| branch.id.clone()));
            let mut choice = parse_route_decision(&output, &bytes, &allowed)?;
            if let Some(branch) = choice.branch.clone() {
                if !children.iter().any(|child| child == &branch) {
                    let legacy = plan.tasks.iter().find(|candidate| {
                        candidate.spec.route_branch == branch
                            && candidate.spec.depends_on.iter().any(|dep| dep == task_id)
                    });
                    if let Some(child) = legacy {
                        choice.branch = Some(child.spec.id.clone());
                    }
                }
            }
            self.task_mut(task_id)?.artifacts = vec![artifact];
            choice
        } else {
            self.task_mut(task_id)?.artifacts = Vec::new();
            RouteChoice {
                branch: None,
                reason: summary.to_string(),
            }
        };
        {
            let task = self.task_mut(task_id)?;
            task.pending_nudge = None;
            task.pending_nudge_turn_id = None;
            task.rework_feedback = None;
        }
        match choice.branch {
            Some(branch) => {
                // 理由常以句号收尾，后面还要接「，走「X」分支」，去掉它免得出现「。，走」。
                let reason = choice.reason.trim_end_matches('。').to_string();
                self.apply_route_decision(task_id, &branch, reason, false)?;
            }
            None => {
                let basis = if success {
                    format!("流程管控智能体按判断标准无法判断：{}", choice.reason)
                } else {
                    format!("流程管控智能体没能完成判断：{}", choice.reason)
                };
                if route.default_branch.is_empty() {
                    let task = self.task_mut(task_id)?;
                    task.state = "failed".into();
                    task.summary = Some(format!(
                        "{basis}。可 `orx research retry {task_id}` 重新判断，或修订计划指定「判断不了时怎么办」。"
                    ));
                } else {
                    self.apply_route_decision(task_id, &route.default_branch, basis, true)?;
                }
            }
        }
        self.resolve_routes()?;
        self.resolve_human_tasks();
        Ok(())
    }
    /// 就绪的人工任务转入等待用户提交：不派发专家会话，用户提交即验收完成。
    /// 幂等；在分流求值与派发判定之前调用。
    pub fn resolve_human_tasks(&mut self) {
        loop {
            let mut changed = false;
            let candidates: Vec<String> = self
                .plan()
                .map(|plan| {
                    plan.tasks
                        .iter()
                        .filter(|task| task.spec.kind == "human" && task.state == "pending")
                        .map(|task| task.spec.id.clone())
                        .collect()
                })
                .unwrap_or_default();
            for task_id in candidates {
                if self.ready(&task_id).is_ok() {
                    let task = self.task_mut(&task_id);
                    if let Ok(task) = task {
                        if task.state == "pending" && task.session_id.is_none() {
                            task.state = TASK_AWAITING.into();
                            task.summary = Some("等待你完成并提交产物。".into());
                            changed = true;
                        }
                    }
                }
            }
            if !changed {
                return;
            }
        }
    }
}
/// 分流谓词求值：返回 None 表示触发条件未就绪。
fn route_outcome(route: &RouteSpec, deps: &[ResearchTask]) -> Option<(bool, String)> {
    match route.on.as_str() {
        "verdict" => {
            let source_task = deps.iter().find(|task| {
                task.spec
                    .outputs
                    .iter()
                    .any(|output| output == &route.source)
            })?;
            if source_task.state != "completed" {
                return None;
            }
            let verdict = source_task
                .verdict
                .as_ref()
                .map(|verdict| verdict.status.clone())
                .unwrap_or_else(|| "missing".into());
            Some((verdict == route.verdict_is, format!("上游结论为 {verdict}")))
        }
        "failure" => {
            // 任一直接前置仍在执行或等待时不下结论；全部到达终态后按失败情况判定。
            if !deps
                .iter()
                .all(|task| matches!(task.state.as_str(), "completed" | "failed" | "skipped"))
            {
                return None;
            }
            let failed = deps
                .iter()
                .filter(|task| task.state == "failed")
                .map(|task| task.spec.id.as_str())
                .collect::<Vec<_>>();
            Some((
                !failed.is_empty(),
                if failed.is_empty() {
                    "上游任务全部通过".into()
                } else {
                    format!("上游任务失败：{}", failed.join("、"))
                },
            ))
        }
        _ => None,
    }
}
/// 分流兜底判定：结论永远出不来时返回依据文案，否则 None。
/// verdict 来源任务失败或被跳过后不再有结论；failure 谓词在前置到终态后必然可判定。
fn route_fallback(route: &RouteSpec, deps: &[ResearchTask]) -> Option<String> {
    if route.on != "verdict" {
        return None;
    }
    let source_task = deps.iter().find(|task| {
        task.spec
            .outputs
            .iter()
            .any(|output| output == &route.source)
    })?;
    if source_task.state == "failed" {
        return Some(format!(
            "条件来源任务 {} 失败，结论无法产生",
            source_task.spec.id
        ));
    }
    if source_task.state == TASK_SKIPPED {
        return Some(format!(
            "条件来源任务 {} 被跳过，结论无法产生",
            source_task.spec.id
        ));
    }
    None
}
impl ResearchTask {
    /// 该任务是否以 verdict 方式读取指定上游的结论（固定分流节点的预期读取路径）。
    fn reads_verdict_from(&self, upstream: &ResearchTask) -> bool {
        self.spec.kind == ROUTE_KIND
            && self.spec.route.as_ref().is_some_and(|route| {
                route.on == "verdict"
                    && upstream
                        .spec
                        .outputs
                        .iter()
                        .any(|output| output == &route.source)
            })
    }
}
/// 结论阻塞触发的有界返工：重置门控任务的直接上游及其全部传递下游。
/// 只重置已验收/已失败的任务（归档其会话回到待执行），运行中的任务不动；
/// 实验执行任务保持原状，避免已批准的 G2/G3 运行契约被作废。
/// 直接上游附带本轮返工意见，派发时注入提示词。
fn rework_upstream_tasks(study: &mut Study, gate_task_id: &str, reasons: &[String]) -> Result<()> {
    let (round, deps) = {
        let gate_task = study.task(gate_task_id)?;
        (
            gate_task.rework_count + 1,
            gate_task.spec.depends_on.clone(),
        )
    };
    let feedback = format!("第 {round} 轮返工意见：{}", reasons.join("；"));
    // 重置范围 = 直接上游 ∪ 其全部传递下游（含门控任务自身）。
    let mut reset_ids: HashSet<String> = deps.iter().cloned().collect();
    loop {
        let before = reset_ids.len();
        for task in study.plan()?.tasks.iter() {
            if task
                .spec
                .depends_on
                .iter()
                .any(|dep| reset_ids.contains(dep))
            {
                reset_ids.insert(task.spec.id.clone());
            }
        }
        if reset_ids.len() == before {
            break;
        }
    }
    for task_id in &reset_ids {
        let task = study.task_mut(task_id)?;
        if task.spec.role == "as-experiment-operator"
            || !matches!(
                task.state.as_str(),
                "completed" | "failed" | "skipped" | "awaiting"
            )
        {
            continue;
        }
        if let Some(old_session) = task.session_id.take() {
            task.previous_sessions.push(old_session);
        }
        task.pending_nudge = None;
        task.pending_nudge_turn_id = None;
        task.summary = None;
        task.rework_feedback = None;
        // 分流节点连同其历史判定一起重置：重新求值后才放行对应分支。
        task.route_decision = None;
        // 实验节点归档旧运行并等待重新提交。
        if task.spec.kind == "experiment" && !task.run_ids.is_empty() {
            task.previous_run_ids.append(&mut task.run_ids);
        }
        task.state = "pending".into();
        if deps.contains(task_id) {
            task.rework_feedback = Some(feedback.clone());
        }
    }
    let task = study.task_mut(gate_task_id)?;
    task.rework_count = round;
    Ok(())
}

/// 人工任务验收作废时，计算需要重新等待提交的种子，以及它们的全部传递下游。
/// 如果某个种子本身是另一个种子的下游，它会被级联重置，不再单独作为 awaiting 种子。
fn human_reopen_sets(study: &Study, task_ids: &[String]) -> Result<(Vec<String>, HashSet<String>)> {
    let plan = study.plan()?;
    let requested: HashSet<&str> = task_ids.iter().map(String::as_str).collect();
    let candidates: Vec<String> = plan
        .tasks
        .iter()
        .filter(|task| {
            requested.contains(task.spec.id.as_str())
                && task.spec.kind == "human"
                && task.state == "completed"
        })
        .map(|task| task.spec.id.clone())
        .collect();
    if candidates.is_empty() {
        return Ok((Vec::new(), HashSet::new()));
    }
    let mut closures: Vec<(String, HashSet<String>)> = Vec::new();
    for seed in &candidates {
        let mut ids = HashSet::from([seed.clone()]);
        loop {
            let before = ids.len();
            for task in plan.tasks.iter() {
                if task.spec.depends_on.iter().any(|dep| ids.contains(dep)) {
                    ids.insert(task.spec.id.clone());
                }
            }
            if ids.len() == before {
                break;
            }
        }
        closures.push((seed.clone(), ids));
    }
    // 只保留最上游的种子；更下游的种子会随上游一起被重置。
    let seeds: Vec<String> = candidates
        .into_iter()
        .filter(|seed| {
            !closures
                .iter()
                .any(|(other, ids)| other != seed && ids.contains(seed))
        })
        .collect();
    let seed_set: HashSet<&str> = seeds.iter().map(String::as_str).collect();
    let mut descendants = HashSet::new();
    for seed in &seeds {
        if let Some((_, ids)) = closures.iter().find(|(candidate, _)| candidate == seed) {
            for id in ids {
                if !seed_set.contains(id.as_str()) {
                    descendants.insert(id.clone());
                }
            }
        }
    }
    Ok((seeds, descendants))
}

/// 验收作废时重置人工任务的下游：归档会话与运行，清空产物/判定，回到 pending。
/// 运行中的下游拒绝重置，避免打断正在执行的专家或实验。
fn reset_human_descendants(study: &mut Study, descendants: &HashSet<String>) -> Result<()> {
    let mut gates = Vec::new();
    for task_id in descendants {
        let task = study.task_mut(task_id)?;
        if task.state == "running" {
            return Err(anyhow!("下游任务 {task_id} 正在运行，结束后才能修改这一步"));
        }
        if let Some(old_session) = task.session_id.take() {
            task.previous_sessions.push(old_session);
        }
        let experiment =
            task.spec.kind == "experiment" || task.spec.role == "as-experiment-operator";
        if experiment {
            if !task.run_ids.is_empty() {
                task.previous_run_ids.append(&mut task.run_ids);
            }
            task.run_contract = None;
            task.contract_batch = 0;
        }
        task.pending_nudge = None;
        task.pending_nudge_turn_id = None;
        task.summary = None;
        task.rework_feedback = None;
        task.verdict = None;
        task.route_decision = None;
        task.artifacts.clear();
        task.output_baseline = None;
        task.evidence_digest = None;
        task.state = "pending".into();
        if task.spec.requires_approval {
            gates.push(Study::task_gate_id(task_id));
        }
    }
    for gate in gates {
        study.supersede_gate(&gate)?;
    }
    Ok(())
}

pub fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
pub fn safe_relative(path: &str) -> bool {
    !path.is_empty()
        && !path.contains('\\')
        && !path.contains(':')
        && Path::new(path)
            .components()
            .all(|c| matches!(c, Component::Normal(_)))
}
const MAX_ARTIFACT_BYTES: u64 = 32 * 1024 * 1024;

pub fn inspect_artifact(root: &Path, relative: &str) -> Result<Artifact> {
    let (_, mut source) = files::open_artifact(root, relative)?;
    Ok(Artifact {
        path: relative.into(),
        sha256: source.hash()?,
        bytes: source.bytes(),
    })
}

mod lifecycle;
mod store_ops;
#[cfg(test)]
mod tests;
mod validation;

pub(crate) use validation::migrate;
#[cfg(test)]
pub use validation::validate_plan;
pub(crate) use validation::validate_plan_with_roles;
pub use validation::validate_route_rules;
