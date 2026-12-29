import { createMetabolomicsExample } from "./exampleMetabolomics";
import { DELIVERY_GATE_ID, layeredPositions, SCOPE_GATE_ID, workflowExpertIds, type FlowPoint, type WorkflowAgent, type WorkflowDraftInput, type WorkflowTask } from "./model";

/** 工作流库页固定展示的示例：点开即进编辑器预填内容，用户动手编辑后由自动保存落成自己库里的一份。
 * build 拿当前实例的专家清单解析示例角色；代谢组示例的六位专家由后端首启装好，名字对不上就保留占位符。 */
export interface WorkflowExample {
  id: string;
  title: string;
  description: string;
  /** 卡片元信息直接读字段，不在渲染期重复 build。 */
  taskCount: number;
  expertCount: number;
  build(agents: WorkflowAgent[]): WorkflowDraftInput;
}

/** 「科学数据分析与绘图」：清点数据、确认探索方案，按数据形态分流做分组比较或通用探索，出图解读后归档。 */
const DATA_ANALYSIS_TASKS: WorkflowTask[] = [
  {
    id: "asset-audit",
    role: "as-asset-auditor",
    brief: "清点数据材料：逐个实际读取上传的数据文件，登记来源、行列数、字段与单位、缺失情况，标出无法读取或不支持的格式。",
    dependsOn: [],
    outputs: ["assets/inventory.md"],
  },
  {
    id: "analysis-plan",
    role: "as-code-data-engineer",
    brief: "依据清点结果制定数据探索与绘图方案：清洗规则、两条探索路线各自要算的统计量与图表清单（每张图给类型与想说明什么）；只提出会改变分析路线的问题。",
    dependsOn: ["asset-audit"],
    outputs: ["plan/analysis-plan.md"],
    inputs: ["assets/inventory.md"],
    requiresApproval: true,
  },
  {
    id: "route-explore",
    role: "",
    brief: "数据探索分流",
    dependsOn: ["analysis-plan"],
    outputs: ["routes/route-explore.decision.json"],
    kind: "route",
    route: {
      on: "agent",
      criteria: "读清点结果与已确认方案，判断这份数据适合哪种探索，只选一条分支：数据带明确分组标签（如对照组/处理组），且研究目标是组间差异 → 分组比较；没有分组标签、分组不清，或目标是先了解数据整体结构 → 通用探索。分组信息矛盾或无法判断时，按通用探索处理。",
      defaultBranch: "pattern-explore",
    },
    inputs: ["assets/inventory.md", "plan/analysis-plan.md"],
  },
  {
    id: "group-explore",
    role: "",
    brief: "按已确认方案做分组比较探索：清洗数据，按组计算描述统计与组间差异检验（如 Welch t 检验，附效应量与置信区间），出组间对比图（箱线图、均值与置信区间）。只使用 Python 与 pandas/NumPy/SciPy/matplotlib。",
    dependsOn: ["route-explore"],
    outputs: ["analysis/group-tests.tsv", "analysis/group-summary.tsv", "figures/group-comparison.png"],
    inputs: ["plan/analysis-plan.md"],
    kind: "experiment",
  },
  {
    id: "pattern-explore",
    role: "",
    brief: "按已确认方案做通用结构探索：清洗数据，查看每个变量的分布与缺失结构、变量之间的关联，出直方图、散点图与相关热图。只使用 Python 与 pandas/NumPy/SciPy/matplotlib。",
    dependsOn: ["route-explore"],
    outputs: ["analysis/distributions.tsv", "analysis/correlations.tsv", "figures/overview.png"],
    inputs: ["plan/analysis-plan.md"],
    kind: "experiment",
  },
  {
    id: "interpret",
    role: "as-result-analyst",
    brief: "核对实验节点的真实输出（分组比较与通用探索只实际运行一条），逐项对照方案解读统计结果：以统计表为准说明看到什么、结论强度如何、有什么限制；图是给人看的，无需读取图片文件；没有运行的路线不用补。",
    dependsOn: ["group-explore", "pattern-explore"],
    outputs: ["report/findings.md"],
  },
  {
    id: "package",
    role: "as-research-package-curator",
    brief: "整理清洗后的数据、统计表、图表与结论，形成成果归档清单。",
    dependsOn: ["interpret"],
    outputs: ["package/manifest.md"],
    inputs: ["report/findings.md"],
  },
];

function createDataAnalysisExample(_agents: WorkflowAgent[]): WorkflowDraftInput {
  const tasks = DATA_ANALYSIS_TASKS.map((task) => ({ ...task, dependsOn: [...task.dependsOn], outputs: [...task.outputs], inputs: task.inputs ? [...task.inputs] : undefined }));
  const positions: Record<string, FlowPoint> = layeredPositions(tasks);
  // analysis-plan 开了完成后确认：检查点坐标要显式给，否则画布的兜底布局会把它一路推到
  // 流程最底部，而它的语义连线（analysis-plan→检查点→分流）却指回上游，看起来像接错线。
  // 放在 analysis-plan 与分流之间的右侧空档，与运行视图「检查点串在链路旁」的表达一致。
  positions[":system:G5:analysis-plan"] = { x: 320, y: 500 };
  return {
    name: "科学数据分析与绘图",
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

/** 库页固定示例清单：简单在前好上手，复杂在后看全貌。 */
export const WORKFLOW_EXAMPLES: WorkflowExample[] = [
  {
    id: "data-analysis",
    title: "科学数据分析与绘图",
    description: "清点数据、确认探索方案，按数据形态分流做分组比较或通用探索，出图解读后归档。",
    taskCount: DATA_ANALYSIS_TASKS.length,
    expertCount: new Set(DATA_ANALYSIS_TASKS.map((task) => task.role).filter(Boolean)).size,
    build: createDataAnalysisExample,
  },
  {
    id: "metabolomics",
    title: "靶向LC-MS代谢组定量表处理",
    description: "从材料清点、协议确认，到质控分流、漂移校正、统计检验与报告归档的完整流水线。",
    taskCount: 29,
    expertCount: 12,
    build: createMetabolomicsExample,
  },
];
