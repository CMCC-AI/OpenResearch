import { m } from "../paraglide/messages.js";
import { createMetabolomicsExample } from "./exampleMetabolomics";
import { DELIVERY_GATE_ID, layeredPositions, SCOPE_GATE_ID, workflowExpertIds, type FlowPoint, type WorkflowAgent, type WorkflowDraftInput, type WorkflowTask } from "./model";

/** 工作流库页固定展示的示例：点开即进编辑器预填内容，用户动手编辑后由自动保存落成自己库里的一份。
 * build 拿当前实例的专家清单解析示例角色；代谢组示例的六位专家由后端首启装好，名字对不上就保留占位符。 */
export interface WorkflowExample {
  id: string;
  title: string;
  description: string;
  taskCount: number;
  expertCount: number;
  build(agents: WorkflowAgent[]): WorkflowDraftInput;
}

function dataAnalysisTasks(): WorkflowTask[] {
  return [
    {
      id: "asset-audit",
      role: "as-asset-auditor",
      brief: m.wf_ex_da_t1(),
      dependsOn: [],
      outputs: ["assets/inventory.md"],
    },
    {
      id: "analysis-plan",
      role: "as-code-data-engineer",
      brief: m.wf_ex_da_t2(),
      dependsOn: ["asset-audit"],
      outputs: ["plan/analysis-plan.md"],
      inputs: ["assets/inventory.md"],
      requiresApproval: true,
    },
    {
      id: "route-explore",
      role: "",
      brief: m.wf_ex_da_t3_brief(),
      dependsOn: ["analysis-plan"],
      outputs: ["routes/route-explore.decision.json"],
      kind: "route",
      route: {
        on: "agent",
        criteria: m.wf_ex_da_t3_crit(),
        defaultBranch: "pattern-explore",
      },
      inputs: ["assets/inventory.md", "plan/analysis-plan.md"],
    },
    {
      id: "group-explore",
      role: "",
      brief: m.wf_ex_da_t4(),
      dependsOn: ["route-explore"],
      outputs: ["analysis/group-tests.tsv", "analysis/group-summary.tsv", "figures/group-comparison.png"],
      inputs: ["plan/analysis-plan.md"],
      kind: "experiment",
    },
    {
      id: "pattern-explore",
      role: "",
      brief: m.wf_ex_da_t5(),
      dependsOn: ["route-explore"],
      outputs: ["analysis/distributions.tsv", "analysis/correlations.tsv", "figures/overview.png"],
      inputs: ["plan/analysis-plan.md"],
      kind: "experiment",
    },
    {
      id: "interpret",
      role: "as-result-analyst",
      brief: m.wf_ex_da_t6(),
      dependsOn: ["group-explore", "pattern-explore"],
      outputs: ["report/findings.md"],
    },
    {
      id: "package",
      role: "as-research-package-curator",
      brief: m.wf_ex_da_t7(),
      dependsOn: ["interpret"],
      outputs: ["package/manifest.md"],
      inputs: ["report/findings.md"],
    },
  ];
}

function createDataAnalysisExample(_agents: WorkflowAgent[]): WorkflowDraftInput {
  const tasks = dataAnalysisTasks();
  const positions: Record<string, FlowPoint> = layeredPositions(tasks);
  positions[":system:G5:analysis-plan"] = { x: 320, y: 500 };
  return {
    name: m.wf_ex_da_title(),
    objective: "",
    summary: "",
    workflow: "custom",
    tasks,
    expertIds: workflowExpertIds({ expertIds: [], tasks }),
    positions,
    viewport: null,
    frames: [],
    // G1/G4 默认不带首尾连线；示例显式补上 研究开始→起点任务 与 终点任务→研究结束，
    // 避免首尾节点孤悬在画布上。
    systemLinks: [{ source: SCOPE_GATE_ID, target: "asset-audit" }, { source: "package", target: DELIVERY_GATE_ID }],
  };
}

export const WORKFLOW_EXAMPLES: WorkflowExample[] = [
  {
    id: "data-analysis",
    get title() { return m.wf_ex_da_title(); },
    get description() { return m.wf_ex_da_desc(); },
    taskCount: 7,
    expertCount: 4,
    build: createDataAnalysisExample,
  },
  {
    id: "metabolomics",
    get title() { return m.wf_ex_metab_title(); },
    get description() { return m.wf_ex_metab_desc(); },
    taskCount: 29,
    expertCount: 12,
    build: createMetabolomicsExample,
  },
];
