import { m } from "../paraglide/messages.js";
import { approvalGateId, DELIVERY_GATE_ID, SCOPE_GATE_ID, workflowExpertIds, type FlowPoint, type WorkflowAgent, type WorkflowDraftInput, type WorkflowTask } from "./model";

// 「靶向LC-MS代谢组定量表处理」固定示例：29 个任务的任务简报、依赖、产物与画布坐标移植自
// ~/.local/share/openresearch-metabolomics-trial/workflow.json（修正版设计包，2026-11-29 经部署脚本
// 灌入 slot-1 并随真实研究一路跑到交付），role 占位符按专家名解析成本实例的专家 id，并做两处适配：
// 1) 去掉传递性冗余的直接依赖（如 ingest-plan 同时挂 protocol 和 asset-audit）——执行顺序经
//    传递闭包不变、产物读取走 inputs，编辑器却会把这类线标成「多余的连线」挡住提交；
// 2) 分流「判断不了时怎么办」从旧版分支号（b1/b2/b3）改成直连下游任务 id——现行校验要求兜底
//    指向真实存在的直连下游任务；
// 3) 补检查点（G5:protocol）显式坐标与首尾 G1→起点、终点→G4 手动连线——无坐标时画布兜底布局
//    会把检查点推到流程底部、语义连线指回上游，G4 默认不带入线，两者观感都像接错线。
// 六位示例专家由后端在数据目录首次启动时装好（src/local/example_pack.rs，含各自挂的技能），
// 名字与 agent-skills/metabolomics-example/agents.json 一致；这里按名字找本实例的专家 id。
// 用户改名或删除后示例解析不到，对应任务红标且不再补建——改坏了是用户自己的操作。

/** 设计包里的 @roleKey 占位符 → 示例专家名（与 example_pack 安装的 agents.json 同源）。 */
const METABOLOMICS_AGENT_NAMES: Record<string, string> = {
  "@as-metabolomics-designer": "\u4ee3\u8c22\u7ec4\u7814\u7a76\u8bbe\u8ba1\u4e13\u5bb6\uff08\u963f\u8c31\uff09", // i18n-legacy-cjk
  "@as-metabolomics-data-steward": "\u4ee3\u8c22\u7ec4\u6570\u636e\u6574\u7406\u4e13\u5bb6\uff08\u963f\u6574\uff09", // i18n-legacy-cjk
  "@as-metabolomics-qc": "\u4ee3\u8c22\u7ec4\u8d28\u91cf\u63a7\u5236\u4e13\u5bb6\uff08\u963f\u8861\uff09", // i18n-legacy-cjk
  "@as-metabolomics-correction": "\u4ee3\u8c22\u7ec4\u6f02\u79fb\u6821\u6b63\u4e13\u5bb6\uff08\u963f\u7a33\uff09", // i18n-legacy-cjk
  "@as-metabolomics-statistician": "\u4ee3\u8c22\u7ec4\u7edf\u8ba1\u5206\u6790\u4e13\u5bb6\uff08\u963f\u5dee\uff09", // i18n-legacy-cjk
  "@as-metabolomics-interpreter": "\u4ee3\u8c22\u7269\u751f\u5316\u89e3\u91ca\u4e13\u5bb6\uff08\u963f\u91ca\uff09", // i18n-legacy-cjk
};

function metabolomicsTasks(): WorkflowTask[] {
  return [
    {
      id: "asset-audit",
      role: "as-asset-auditor",
      brief: m.wf_ex_metab_t_asset_audit(),
      dependsOn: [],
      outputs: ["assets/inventory.md", "assets/hashes.tsv"],
    },
    {
      id: "protocol",
      role: "@as-metabolomics-designer",
      brief: m.wf_ex_metab_t_protocol(),
      dependsOn: ["asset-audit"],
      outputs: ["protocol/protocol.json", "protocol/questions.md"],
      inputs: ["assets/inventory.md", "assets/hashes.tsv"],
      requiresApproval: true,
    },
    {
      id: "ingest-plan",
      role: "@as-metabolomics-data-steward",
      brief: m.wf_ex_metab_t_ingest_plan(),
      dependsOn: ["protocol"],
      outputs: ["data/data-contract.json", "data/transform-rules.json"],
      inputs: ["protocol/protocol.json", "assets/inventory.md"],
    },
    {
      id: "exp-ingest-qc",
      role: "",
      brief: m.wf_ex_metab_t_exp_ingest_qc(),
      dependsOn: ["ingest-plan"],
      outputs: ["data/normalized/measurements.tsv", "data/normalized/samples.tsv", "qc/initial/metrics.tsv", "qc/initial/filter-masks.tsv"],
      kind: "experiment",
    },
    {
      id: "qc-initial",
      role: "@as-metabolomics-qc",
      brief: m.wf_ex_metab_t_qc_initial(),
      dependsOn: ["exp-ingest-qc"],
      outputs: ["qc/initial/assessment.json", "qc/initial/report.md"],
      inputs: ["qc/initial/metrics.tsv", "protocol/protocol.json"],
    },
    {
      id: "route-qc",
      role: "",
      brief: m.wf_ex_metab_route_qc(),
      dependsOn: ["qc-initial"],
      outputs: ["routes/route-qc.decision.json"],
      kind: "route",
      route: {
        on: "agent",
        criteria: m.wf_ex_metab_c_route_qc(),
        branches: [
          { id: "b1", label: m.wf_ex_metab_b_analysis(), when: m.wf_ex_metab_b_analysis_w() },
          { id: "b2", label: m.wf_ex_metab_b_correct(), when: m.wf_ex_metab_b_correct_w() },
          { id: "b3", label: m.wf_ex_metab_b_manual(), when: m.wf_ex_metab_b_manual_w() },
        ],
        defaultBranch: "manual-qc-note",
      },
      inputs: ["qc/initial/assessment.json", "qc/initial/report.md", "qc/initial/metrics.tsv"],
    },
    {
      id: "select-version",
      role: "@as-metabolomics-data-steward",
      brief: m.wf_ex_metab_t_select_version(),
      dependsOn: ["route-qc"],
      outputs: ["data/selected-version.json"],
      inputs: ["data/normalized/measurements.tsv", "data/normalized/samples.tsv"],
      routeBranch: "b1",
    },
    {
      id: "correction-plan",
      role: "@as-metabolomics-correction",
      brief: m.wf_ex_metab_t_correction_plan(),
      dependsOn: ["route-qc"],
      outputs: ["correction/plan.json"],
      inputs: ["qc/initial/assessment.json", "qc/initial/metrics.tsv"],
      routeBranch: "b2",
    },
    {
      id: "manual-qc-note",
      role: "@as-metabolomics-qc",
      brief: m.wf_ex_metab_t_manual_qc_note(),
      dependsOn: ["route-qc"],
      outputs: ["manual/initial-qc/issues.md"],
      inputs: ["qc/initial/assessment.json"],
      routeBranch: "b3",
    },
    {
      id: "manual-qc",
      role: "",
      brief: m.wf_ex_metab_t_manual_qc(),
      dependsOn: ["manual-qc-note"],
      outputs: ["manual/initial-qc/handling.md"],
      kind: "human",
    },
    {
      id: "exp-correct",
      role: "",
      brief: m.wf_ex_metab_t_exp_correct(),
      dependsOn: ["correction-plan"],
      outputs: ["data/corrected/measurements.tsv", "correction/factors.tsv", "correction/validation.json", "qc/post-correction/metrics.tsv"],
      kind: "experiment",
    },
    {
      id: "qc-recheck",
      role: "@as-metabolomics-qc",
      brief: m.wf_ex_metab_t_qc_recheck(),
      dependsOn: ["exp-correct"],
      outputs: ["qc/post-correction/assessment.json", "qc/post-correction/report.md"],
      inputs: ["qc/post-correction/metrics.tsv", "correction/validation.json"],
    },
    {
      id: "route-recheck",
      role: "",
      brief: m.wf_ex_metab_route_recheck(),
      dependsOn: ["qc-recheck"],
      outputs: ["routes/route-recheck.decision.json"],
      kind: "route",
      route: {
        on: "agent",
        criteria: m.wf_ex_metab_c_route_recheck(),
        branches: [
          { id: "b1", label: m.wf_ex_metab_b_recheck_pass(), when: m.wf_ex_metab_b_recheck_pass_w() },
          { id: "b2", label: m.wf_ex_metab_b_manual(), when: m.wf_ex_metab_b_recheck_fail_w() },
        ],
        defaultBranch: "manual-recheck-note",
      },
      inputs: ["qc/post-correction/assessment.json", "qc/post-correction/report.md"],
    },
    {
      id: "select-version-corrected",
      role: "@as-metabolomics-data-steward",
      brief: m.wf_ex_metab_t_select_version_corrected(),
      dependsOn: ["route-recheck"],
      outputs: ["data/selected-version-corrected.json"],
      inputs: ["data/corrected/measurements.tsv", "correction/factors.tsv", "correction/validation.json"],
      routeBranch: "b1",
    },
    {
      id: "manual-recheck-note",
      role: "@as-metabolomics-qc",
      brief: m.wf_ex_metab_t_manual_recheck_note(),
      dependsOn: ["route-recheck"],
      outputs: ["manual/post-correction/issues.md"],
      inputs: ["qc/post-correction/assessment.json"],
      routeBranch: "b2",
    },
    {
      id: "manual-recheck",
      role: "",
      brief: m.wf_ex_metab_t_manual_recheck(),
      dependsOn: ["manual-recheck-note"],
      outputs: ["manual/post-correction/handling.md"],
      kind: "human",
    },
    {
      id: "route-design",
      role: "",
      brief: m.wf_ex_metab_route_design(),
      dependsOn: ["select-version", "select-version-corrected"],
      outputs: ["routes/route-design.decision.json"],
      kind: "route",
      route: {
        on: "agent",
        criteria: m.wf_ex_metab_c_route_design(),
        branches: [
          { id: "b1", label: m.wf_ex_metab_b_paired(), when: m.wf_ex_metab_b_paired_w() },
          { id: "b2", label: m.wf_ex_metab_b_indep(), when: m.wf_ex_metab_b_indep_w() },
          { id: "b3", label: m.wf_ex_metab_b_invalid(), when: m.wf_ex_metab_b_invalid_w() },
        ],
        defaultBranch: "manual-design-note",
      },
      inputs: ["data/selected-version.json", "data/selected-version-corrected.json"],
    },
    {
      id: "stats-contract-paired",
      role: "@as-metabolomics-statistician",
      brief: m.wf_ex_metab_t_stats_paired(),
      dependsOn: ["route-design"],
      outputs: ["analysis/contract.paired.json"],
      routeBranch: "b1",
    },
    {
      id: "stats-contract-independent",
      role: "@as-metabolomics-statistician",
      brief: m.wf_ex_metab_t_stats_indep(),
      dependsOn: ["route-design"],
      outputs: ["analysis/contract.independent.json"],
      routeBranch: "b2",
    },
    {
      id: "manual-design-note",
      role: "@as-metabolomics-statistician",
      brief: m.wf_ex_metab_t_manual_design_note(),
      dependsOn: ["route-design"],
      outputs: ["manual/design/issues.md"],
      routeBranch: "b3",
    },
    {
      id: "manual-design",
      role: "",
      brief: m.wf_ex_metab_t_manual_design(),
      dependsOn: ["manual-design-note"],
      outputs: ["manual/design/handling.md"],
      kind: "human",
    },
    {
      id: "exp-stats",
      role: "",
      brief: m.wf_ex_metab_t_exp_stats(),
      dependsOn: ["stats-contract-paired", "stats-contract-independent"],
      outputs: ["analysis/tests.tsv", "analysis/effect-sizes.tsv", "analysis/sensitivity.tsv", "analysis/summary.json"],
      kind: "experiment",
    },
    {
      id: "stats-verify",
      role: "@as-metabolomics-statistician",
      brief: m.wf_ex_metab_t_stats_verify(),
      dependsOn: ["exp-stats"],
      outputs: ["analysis/verification.json", "analysis/verification.md"],
      inputs: ["analysis/tests.tsv", "analysis/effect-sizes.tsv", "analysis/summary.json"],
    },
    {
      id: "interpret",
      role: "@as-metabolomics-interpreter",
      brief: m.wf_ex_metab_t_interpret(),
      dependsOn: ["stats-verify"],
      outputs: ["interpretation/mapping.tsv", "interpretation/claims.json", "interpretation/report.md"],
      inputs: ["analysis/tests.tsv", "analysis/effect-sizes.tsv", "analysis/verification.json"],
    },
    {
      id: "write-report",
      role: "as-evidence-writer",
      brief: m.wf_ex_metab_t_write_report(),
      dependsOn: ["interpret"],
      outputs: ["report/draft.md"],
      inputs: ["interpretation/report.md", "interpretation/claims.json", "analysis/summary.json"],
    },
    {
      id: "edit-figures",
      role: "as-figure-citation-editor",
      brief: m.wf_ex_metab_t_edit_figures(),
      dependsOn: ["write-report"],
      outputs: ["report/report.md"],
      inputs: ["report/draft.md"],
    },
    {
      id: "independent-review",
      role: "as-independent-reviewer",
      brief: m.wf_ex_metab_t_independent_review(),
      dependsOn: ["edit-figures"],
      outputs: ["review/independent.md"],
      inputs: ["report/report.md"],
      gateDownstream: true,
      maxRework: 2,
    },
    {
      id: "citation-audit",
      role: "as-quality-citation-auditor",
      brief: m.wf_ex_metab_t_citation_audit(),
      dependsOn: ["independent-review"],
      outputs: ["audit/citations.md"],
      inputs: ["report/report.md"],
      gateDownstream: true,
    },
    {
      id: "package",
      role: "as-research-package-curator",
      brief: m.wf_ex_metab_t_package(),
      dependsOn: ["citation-audit"],
      outputs: ["package/manifest.md"],
      inputs: ["report/report.md", "review/independent.md", "audit/citations.md"],
    },
  ];
}

const METABOLOMICS_POSITIONS: Record<string, FlowPoint> = {
  "asset-audit": { x: 0, y: 0 },
  "protocol": { x: 0, y: 300 },
  "ingest-plan": { x: 0, y: 600 },
  "exp-ingest-qc": { x: 0, y: 900 },
  "qc-initial": { x: 0, y: 1200 },
  "route-qc": { x: 0, y: 1500 },
  "select-version": { x: 0, y: 1800 },
  "correction-plan": { x: 320, y: 1800 },
  "manual-qc-note": { x: 640, y: 1800 },
  "exp-correct": { x: 0, y: 2100 },
  "manual-qc": { x: 320, y: 2100 },
  "qc-recheck": { x: 0, y: 2400 },
  "route-recheck": { x: 0, y: 2700 },
  "select-version-corrected": { x: 0, y: 3000 },
  "manual-recheck-note": { x: 320, y: 3000 },
  "manual-recheck": { x: 0, y: 3300 },
  "route-design": { x: 320, y: 3300 },
  "stats-contract-paired": { x: 0, y: 3600 },
  "stats-contract-independent": { x: 320, y: 3600 },
  "manual-design-note": { x: 640, y: 3600 },
  "exp-stats": { x: 0, y: 3900 },
  "manual-design": { x: 320, y: 3900 },
  "stats-verify": { x: 0, y: 4200 },
  "interpret": { x: 0, y: 4500 },
  "write-report": { x: 0, y: 4800 },
  "edit-figures": { x: 0, y: 5100 },
  "independent-review": { x: 0, y: 5400 },
  "citation-audit": { x: 0, y: 5700 },
  "package": { x: 0, y: 6000 },
};

const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function createMetabolomicsExample(agents: WorkflowAgent[]): WorkflowDraftInput {
  // 占位符 → 本实例专家：先按 roleKey 查专家名，再在用户专家清单里按名字精确匹配。
  // 名字对不上（被改名或删除）时保留占位符原样，校验照常红标，不猜也不补建。
  const byName = new Map(agents.map((agent) => [agent.name, agent.id]));
  const resolveRole = (role: string): string => {
    const name = METABOLOMICS_AGENT_NAMES[role];
    return name ? byName.get(name) ?? role : role;
  };
  const tasks: WorkflowTask[] = metabolomicsTasks().map((task) =>
    task.role.startsWith("@") ? { ...task, role: resolveRole(task.role) } : task,
  );
  const positions: Record<string, FlowPoint> = clone(METABOLOMICS_POSITIONS);
  positions[approvalGateId("protocol")] = { x: 320, y: 500 };
  return {
    name: m.wf_ex_metab_title(),
    objective: "",
    summary: "",
    workflow: "custom",
    tasks,
    expertIds: workflowExpertIds({ expertIds: [], tasks }),
    positions,
    viewport: null,
    frames: [],
    // 首尾手动连线：补上 研究开始→起点任务 与 终点任务→研究结束，首尾节点不悬空。
    systemLinks: [{ source: SCOPE_GATE_ID, target: "asset-audit" }, { source: "package", target: DELIVERY_GATE_ID }],
  };
}
