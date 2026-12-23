import heroCrystal from "../assets/disciplines/hero-crystal.webp";
import pkuEmbodiedCover from "../assets/disciplines/pku-embodied.webp";
import pkuComputePowerCover from "../assets/disciplines/pku-compute-power.svg";
import xjtuIndustrialOptCover from "../assets/disciplines/xjtu-industrial-opt.svg";
import xjtuAgentSecurityCover from "../assets/disciplines/xjtu-agent-security.svg";
import buptTrustworthySciCover from "../assets/disciplines/bupt-trustworthy-sci.svg";
import seuPrecisionHealthCover from "../assets/disciplines/seu-precision-health.webp";
import metabolomicsWorkbenchCover from "../assets/disciplines/metabolomics-workbench.svg";
import type { UniversityId } from "./UniversityBadge";
import { layeredPositions, type WorkflowDraftInput, type WorkflowTask } from "../workflow/model";

export type DisciplineCategory =
  | "全部"
  | "具身智能"
  | "算电协同"
  | "工业优化"
  | "安全对抗"
  | "可信科研"
  | "精准健康";

export type CoBuildStatus = "重点共建" | "深度协同" | "重点筹备";

export interface DisciplineApp {
  id: string;
  title: string;
  subtitle: string;
  discipline: Exclude<DisciplineCategory, "全部">;
  badge: string;
  capabilities: string[];
  cover: string;
  keywords: string[];
  appRoute: "/apps/metabolomics";
  actionLabel: string;
}

export const DISCIPLINE_APPS: readonly DisciplineApp[] = [
  {
    id: "metabolomics-workbench",
    title: "环境暴露代谢组学 AI 工作台",
    subtitle: "基于 MobileSci 执行引擎与双层 x86_64 容器，打通 LC-MS/MS 转码、MS-DIAL 注释、科研审核、MetaboAnalystR 通路与机制报告。",
    discipline: "精准健康",
    badge: "原生工作台 · 立即使用",
    capabilities: ["Thermo/Wine 双路转码", "MS-DIAL 5.5 注释", "SHA-256 科研审核锁", "MetaboAnalystR + CTD 机制链"],
    cover: metabolomicsWorkbenchCover,
    keywords: ["代谢组学", "环境暴露", "LC-MS/MS", "MS-DIAL", "MetaboAnalystR", "KEGG", "精准健康", "污染物", "mzML"],
    appRoute: "/apps/metabolomics",
    actionLabel: "进入工作台",
  },
];

export interface DisciplinePlatform {
  id: string;
  title: string;
  subtitle: string;
  discipline: Exclude<DisciplineCategory, "全部">;
  universityId: UniversityId;
  universityName: string;
  universityShort: string;
  status: CoBuildStatus;
  ecosystemRole: string;
  ecosystemProgress: string;
  highlights: string[];
  cover: string;
  keywords: string[];
  url?: string;
  appRoute?: "/apps/metabolomics";
  actionLabel?: string;
}

export interface UniversityPartnerSummary {
  universityId: UniversityId;
  universityName: string;
  universityShort: string;
  status: CoBuildStatus;
  directions: string[];
  summary: string;
  ecosystemRole: string;
  ecosystemProgress: string;
}

export const HERO_CRYSTAL_COVER = heroCrystal;

export const DISCIPLINE_CATEGORIES: readonly DisciplineCategory[] = [
  "全部",
  "具身智能",
  "算电协同",
  "工业优化",
  "安全对抗",
  "可信科研",
  "精准健康",
] as const;

export const UNIVERSITY_PARTNERS: readonly UniversityPartnerSummary[] = [
  {
    universityId: "seu",
    universityName: "东南大学",
    universityShort: "SEU",
    status: "重点共建",
    directions: ["精准健康 · 环境暴露代谢组学"],
    summary: "深度接入 MobileSci 执行引擎与科研审核门禁，打通 LC-MS/MS 转码、MS-DIAL 注释与 MetaboAnalystR 通路分析。",
    ecosystemRole: "原生工作台 · 立即使用",
    ecosystemProgress: "结合移动智算底座与多组学工作流，拓展生命健康生态。",
  },
  {
    universityId: "pku",
    universityName: "北京大学",
    universityShort: "PKU",
    status: "重点共建",
    directions: ["具身智能领域教学", "算电协同联合研发"],
    summary: "构建完整 3D 物理仿真教学实验体系，并联合研发跨区域算力调度与电力负荷动态协同智能体。",
    ecosystemRole: "产教融合 + 联合研发",
    ecosystemProgress: "对接教育部 AI+虚拟仿真示范与国家算电协同方向，沉淀标杆案例。",
  },
  {
    universityId: "xjtu",
    universityName: "西安交通大学",
    universityShort: "XJTU",
    status: "重点共建",
    directions: ["工业复杂系统优化", "Agent 安全红蓝对抗"],
    summary: "面向订单优化与生产排程开展数学建模求解，并依托国家自然科学基金开展大模型 Agent 红蓝攻防演练。",
    ecosystemRole: "国自然支撑 + 工业落地",
    ecosystemProgress: "兼顾工业运筹优化转化与大模型 Agent 安全护栏验证。",
  },
  {
    universityId: "bupt",
    universityName: "北京邮电大学",
    universityShort: "BUPT",
    status: "深度协同",
    directions: ["可信科研与因果证据链核验"],
    summary: "打通“原始数据—代码运行—论文结论”闭环验证，攻关实验图表真实性核查与防伪检测机制。",
    ecosystemRole: "联合攻关 + 底座集成",
    ecosystemProgress: "成果直接融入 MobileSci 独立审稿与引用审计，树立可信标杆。",
  },
];

export const DISCIPLINE_PLATFORMS: readonly DisciplinePlatform[] = [
  {
    id: "seu-precision-health",
    title: "环境暴露代谢组学 AI 工作台",
    subtitle: "面向精准健康与多组学探索，深度接入 MobileSci 执行引擎与科研审核门禁，打通 LC-MS/MS 转码、MS-DIAL 注释与 MetaboAnalystR 通路分析。",
    discipline: "精准健康",
    universityId: "seu",
    universityName: "东南大学",
    universityShort: "SEU",
    status: "重点共建",
    ecosystemRole: "原生工作台 · 立即使用",
    ecosystemProgress: "结合移动智算底座与多组学工作流，拓展生命健康生态。",
    highlights: [
      "环境暴露代谢组学全流程：基于 MobileSci 执行引擎与双层 x86_64 容器，打通 Thermo/Wine 双路转码、MS-DIAL 5.5 注释、SHA-256 科研审核锁与 MetaboAnalystR + CTD 机制链。",
      "环境蛋白质组与早筛：面向人类生命健康前沿，筹备开展环境蛋白质组学分析、疾病早期诊断与高灵敏度筛查方法研究。",
    ],
    cover: seuPrecisionHealthCover,
    keywords: [
      "东南",
      "SEU",
      "东南大学",
      "精准健康",
      "生命健康",
      "蛋白质组",
      "疾病早筛",
      "多组学",
      "代谢组学",
      "环境暴露",
      "LC-MS/MS",
      "MS-DIAL",
      "MetaboAnalystR",
      "KEGG",
      "污染物",
      "mzML",
    ],
    url: undefined,
    appRoute: "/apps/metabolomics",
    actionLabel: "进入工作台",
  },
  {
    id: "pku-embodied",
    title: "具身智能 3D 仿真教学平台",
    subtitle: "构建完整 3D 物理仿真教学实验体系，直观展示任意角动量变化对机器人整体运动与姿态的影响。",
    discipline: "具身智能",
    universityId: "pku",
    universityName: "北京大学",
    universityShort: "PKU",
    status: "重点共建",
    ecosystemRole: "产教融合 + 联合研发",
    ecosystemProgress: "对接教育部 AI+虚拟仿真示范与国家算电协同方向，沉淀标杆案例。",
    highlights: [
      "具身智能 3D 仿真教学实验：构建完整 3D 物理仿真教学实验体系，可直观展示任意角动量变化对机器人整体运动与姿态的影响。",
    ],
    cover: pkuEmbodiedCover,
    keywords: ["北大", "PKU", "北京大学", "具身智能", "3D 仿真", "虚拟仿真", "机器人", "角动量"],
    url: undefined,
  },
  {
    id: "pku-compute-power",
    title: "算电协同 Agent 研发平台",
    subtitle: "聚焦国家重点关注的算电协同方向，联合研发跨区域算力调度与电力负荷动态协同智能体。",
    discipline: "算电协同",
    universityId: "pku",
    universityName: "北京大学",
    universityShort: "PKU",
    status: "重点共建",
    ecosystemRole: "产教融合 + 联合研发",
    ecosystemProgress: "对接教育部 AI+虚拟仿真示范与国家算电协同方向，沉淀标杆案例。",
    highlights: [
      "算电协同 Agent 研发：聚焦国家重点关注的算电协同方向，联合研发跨区域算力调度与电力负荷动态协同智能体。",
    ],
    cover: pkuComputePowerCover,
    keywords: ["北大", "PKU", "北京大学", "算电协同", "算力调度", "电力负荷", "Agent"],
    url: undefined,
  },
  {
    id: "xjtu-industrial-opt",
    title: "工业复杂系统优化平台",
    subtitle: "针对复杂工业场景中的订单优化、生产排程优化等难题，开展复杂系统数学建模与智能体求解攻关。",
    discipline: "工业优化",
    universityId: "xjtu",
    universityName: "西安交通大学",
    universityShort: "XJTU",
    status: "重点共建",
    ecosystemRole: "国自然支撑 + 工业落地",
    ecosystemProgress: "兼顾工业运筹优化转化与大模型 Agent 安全护栏验证。",
    highlights: [
      "工业制造数学建模优化：针对复杂工业场景中的订单优化、生产排程优化等难题，开展复杂系统数学建模与智能体求解攻关。",
    ],
    cover: xjtuIndustrialOptCover,
    keywords: ["西交大", "XJTU", "西安交通大学", "工业优化", "数学建模", "订单优化", "生产排程", "运筹优化"],
    url: undefined,
  },
  {
    id: "xjtu-agent-security",
    title: "大模型 Agent 红蓝对抗平台",
    subtitle: "依托国家自然科学基金项目支撑，开展智能体安全对抗与大模型 Agent 红蓝方攻防演练研究。",
    discipline: "安全对抗",
    universityId: "xjtu",
    universityName: "西安交通大学",
    universityShort: "XJTU",
    status: "重点共建",
    ecosystemRole: "国自然支撑 + 工业落地",
    ecosystemProgress: "兼顾工业运筹优化转化与大模型 Agent 安全护栏验证。",
    highlights: [
      "大模型 Agent 红蓝对抗：依托国家自然科学基金项目支撑，开展智能体安全对抗与大模型 Agent 红蓝方攻防演练研究。",
    ],
    cover: xjtuAgentSecurityCover,
    keywords: ["西交大", "XJTU", "西安交通大学", "安全对抗", "红蓝对抗", "攻防演练", "安全护栏", "Agent"],
    url: undefined,
  },
  {
    id: "bupt-trustworthy-sci",
    title: "可信科研与因果证据链核验平台",
    subtitle: "打通“原始数据—代码运行—论文结论”闭环验证与实验图表防伪检测，保障科研 AI 输出真实可信。",
    discipline: "可信科研",
    universityId: "bupt",
    universityName: "北京邮电大学",
    universityShort: "BUPT",
    status: "深度协同",
    ecosystemRole: "联合攻关 + 底座集成",
    ecosystemProgress: "成果直接融入 MobileSci 独立审稿与引用审计，树立可信标杆。",
    highlights: [
      "完整因果链与可靠性保障：研究如何确保科研 AI 输出内容真实可信、因果链路完整，打通“原始数据—代码运行—论文结论”闭环验证。",
      "学术诚信与图表防伪检测：针对科研诚信风险，攻关实验图表真实性核查机制，精准识别图表是否由随机数生成或人为伪造。",
    ],
    cover: buptTrustworthySciCover,
    keywords: ["北邮", "BUPT", "北京邮电大学", "可信科研", "因果证据链", "图表防伪", "学术诚信", "引用审计"],
    url: undefined,
  },
];

export interface DisciplineFilterOptions {
  query?: string;
  discipline?: DisciplineCategory;
  universityId?: UniversityId | "all";
}

export function filterDisciplinePlatforms(
  platforms: readonly DisciplinePlatform[],
  { query = "", discipline = "全部", universityId = "all" }: DisciplineFilterOptions = {},
): DisciplinePlatform[] {
  const normalizedQuery = query.trim().toLowerCase();
  return platforms.filter((item) => {
    if (discipline !== "全部" && item.discipline !== discipline) return false;
    if (universityId !== "all" && item.universityId !== universityId) return false;
    if (!normalizedQuery) return true;
    const haystack = [
      item.title,
      item.subtitle,
      item.discipline,
      item.universityName,
      item.universityShort,
      item.status,
      item.ecosystemRole,
      item.ecosystemProgress,
      ...item.highlights,
      ...item.keywords,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

export type WorkflowShelfCategory = "全部方法" | "文献与综述" | "数据分析" | "计算与仿真";

export type WorkflowShelfTone = "emerald" | "blue" | "purple" | "sky" | "teal" | "amber";

export type WorkflowShelfIcon = "dna" | "sliders" | "book" | "bot" | "zap" | "shield";

export interface WorkflowShelfItem {
  id: string;
  title: string;
  description: string;
  category: Exclude<WorkflowShelfCategory, "全部方法">;
  discipline: Exclude<DisciplineCategory, "全部">;
  universityId: UniversityId;
  universityName: string;
  universityShort: string;
  tone: WorkflowShelfTone;
  icon: WorkflowShelfIcon;
  steps: readonly [string, string, string];
  inputLabel: string;
  outputLabel: string;
  keywords: string[];
  tasks: WorkflowTask[];
}

export const WORKFLOW_SHELF_CATEGORIES: readonly WorkflowShelfCategory[] = [
  "全部方法",
  "文献与综述",
  "数据分析",
  "计算与仿真",
] as const;

export const WORKFLOW_ROLE_LABELS: Record<string, string> = {
  "as-asset-auditor": "科研资产盘点专家 - 阿简",
  "as-code-data-engineer": "科研代码工程专家 - 阿程",
  "as-evidence-writer": "证据写作专家 - 阿文",
  "as-experiment-designer": "实验设计专家 - 阿密",
  "as-experiment-diagnostician": "实验诊断专家 - 阿查",
  "as-experiment-operator": "实验执行专家 - 阿行",
  "as-independent-reviewer": "独立审稿专家 - 阿严",
  "as-literature-researcher": "论文发现专家 - 阿罗",
  "as-literature-strategist": "文献检索策略专家 - 阿寻",
  "as-methodology-designer": "方法论设计专家 - 阿方",
  "as-paper-evidence-analyst": "论文证据分析专家 - 阿读",
  "as-quality-citation-auditor": "引用审计专家 - 阿凭",
  "as-research-synthesizer": "研究综合专家 - 阿容",
  "as-result-analyst": "结果分析专家 - 阿析",
};

export const WORKFLOW_SHELF_ITEMS: readonly WorkflowShelfItem[] = [
  {
    id: "seu-multiomics-analysis",
    title: "精准健康多组学分析",
    description: "对环境蛋白质组与多组学表达数据进行质控、特征聚类与早筛标志物解释。",
    category: "数据分析",
    discipline: "精准健康",
    universityId: "seu",
    universityName: "东南大学",
    universityShort: "SEU",
    tone: "emerald",
    icon: "dna",
    steps: ["数据质控", "特征聚类", "早筛解释"],
    inputLabel: "表达矩阵",
    outputLabel: "分析图谱",
    keywords: ["东南", "SEU", "东南大学", "精准健康", "多组学", "蛋白质组", "聚类", "早筛"],
    tasks: [
      {
        id: "omics-audit",
        role: "as-asset-auditor",
        brief: "盘点多组学样本表达矩阵、临床分组与元数据完整性，检查缺失值与批次标记。",
        dependsOn: [],
        outputs: ["audit/omics_assets.md"],
      },
      {
        id: "omics-design",
        role: "as-experiment-designer",
        brief: "制定标准化清洗、批次校正、特征筛选与聚类分层对比方案。",
        dependsOn: ["omics-audit"],
        outputs: ["design/omics_protocol.md"],
        requiresApproval: true,
      },
      {
        id: "omics-pipeline",
        role: "as-code-data-engineer",
        brief: "实现并运行质控、降维聚类与差异蛋白特征提取脚本，留存可复现图表。",
        dependsOn: ["omics-design"],
        outputs: ["pipeline/clustering.md"],
      },
      {
        id: "omics-analysis",
        role: "as-result-analyst",
        brief: "汇总亚群特征、生物通路富集与早筛候选标志物统计结论。",
        dependsOn: ["omics-pipeline"],
        outputs: ["analysis/biomarker_findings.md"],
      },
    ],
  },
  {
    id: "xjtu-industrial-scheduling",
    title: "工业排程建模与求解",
    description: "围绕订单与产线约束建立数学规划模型，完成多策略求解对比与方案输出。",
    category: "数据分析",
    discipline: "工业优化",
    universityId: "xjtu",
    universityName: "西安交通大学",
    universityShort: "XJTU",
    tone: "blue",
    icon: "sliders",
    steps: ["约束建模", "算法求解", "方案对比"],
    inputLabel: "订单约束表",
    outputLabel: "对比报告",
    keywords: ["西交大", "XJTU", "西安交通大学", "工业优化", "排程", "数学建模", "求解"],
    tasks: [
      {
        id: "sched-model",
        role: "as-methodology-designer",
        brief: "将订单交期、设备产能与换线代价形式化为可求解的调度优化模型与评价指标。",
        dependsOn: [],
        outputs: ["model/formulation.md"],
      },
      {
        id: "sched-solver",
        role: "as-code-data-engineer",
        brief: "编写 MILP 与启发式基线求解脚本，验证约束可行性与求解稳定性。",
        dependsOn: ["sched-model"],
        outputs: ["solver/implementation.md"],
      },
      {
        id: "sched-bench",
        role: "as-experiment-operator",
        brief: "在不同订单规模与扰动场景下运行求解对比实验并记录耗时与目标值。",
        dependsOn: ["sched-solver"],
        outputs: ["runs/benchmark_metrics.md"],
      },
      {
        id: "sched-compare",
        role: "as-result-analyst",
        brief: "对比不同排程策略的履约率、瓶颈利用率与敏感性结论，形成选型报告。",
        dependsOn: ["sched-bench"],
        outputs: ["analysis/scheduling_comparison.md"],
      },
    ],
  },
  {
    id: "bupt-evidence-review",
    title: "跨论文证据综述与审计",
    description: "围绕研究问题检索相关论文，提取带定位证据并完成可信引用审计。",
    category: "文献与综述",
    discipline: "可信科研",
    universityId: "bupt",
    universityName: "北京邮电大学",
    universityShort: "BUPT",
    tone: "purple",
    icon: "book",
    steps: ["检索策略", "证据提取", "引用审计"],
    inputLabel: "研究问题",
    outputLabel: "证据综述",
    keywords: ["北邮", "BUPT", "北京邮电大学", "可信科研", "文献综述", "证据提取", "引用审计"],
    tasks: [
      {
        id: "lit-strategy",
        role: "as-literature-strategist",
        brief: "制定可复现检索式、数据库范围、纳入排除标准与时间窗口。",
        dependsOn: [],
        outputs: ["strategy/search_plan.md"],
        requiresApproval: true,
      },
      {
        id: "lit-discovery",
        role: "as-literature-researcher",
        brief: "执行文献检索与初筛，记录命中量、去重结果与排除理由。",
        dependsOn: ["lit-strategy"],
        outputs: ["discovery/shortlist.md"],
      },
      {
        id: "lit-evidence",
        role: "as-paper-evidence-analyst",
        brief: "逐篇精读核心文献，提取带页码或章节定位的方法、实验结果与局限性。",
        dependsOn: ["lit-discovery"],
        outputs: ["evidence/paper_cards.md"],
      },
      {
        id: "lit-synthesis",
        role: "as-research-synthesizer",
        brief: "综合多篇证据，梳理共识、分歧与可信验证缺口，形成主题综述。",
        dependsOn: ["lit-evidence"],
        outputs: ["synthesis/evidence_review.md"],
      },
      {
        id: "lit-audit",
        role: "as-quality-citation-auditor",
        brief: "核验核心论断与原文证据、数据来源的一致性，排查无依据推论。",
        dependsOn: ["lit-synthesis"],
        outputs: ["audit/citation_audit.md"],
        gateDownstream: true,
      },
    ],
  },
  {
    id: "pku-grasp-evaluation",
    title: "具身抓取策略仿真评估",
    description: "在 3D 物理仿真环境中评估机械臂抓取与角动量控制策略，输出轨迹与评估报告。",
    category: "计算与仿真",
    discipline: "具身智能",
    universityId: "pku",
    universityName: "北京大学",
    universityShort: "PKU",
    tone: "sky",
    icon: "bot",
    steps: ["环境准备", "仿真评估", "轨迹分析"],
    inputLabel: "策略与场景",
    outputLabel: "评估报告",
    keywords: ["北大", "PKU", "北京大学", "具身智能", "抓取", "仿真", "3D", "机器人"],
    tasks: [
      {
        id: "grasp-design",
        role: "as-experiment-designer",
        brief: "设计多物体形状、摩擦系数与初始位姿扰动下的 3D 仿真评估矩阵。",
        dependsOn: [],
        outputs: ["design/grasp_eval_plan.md"],
        requiresApproval: true,
      },
      {
        id: "grasp-harness",
        role: "as-code-data-engineer",
        brief: "搭建仿真评估脚本与角动量/姿态采样日志记录模块。",
        dependsOn: ["grasp-design"],
        outputs: ["harness/sim_runner.md"],
      },
      {
        id: "grasp-run",
        role: "as-experiment-operator",
        brief: "批量运行抓取仿真回合，采集成功率、碰撞与姿态稳定性轨迹数据。",
        dependsOn: ["grasp-harness"],
        outputs: ["runs/trajectory_logs.md"],
      },
      {
        id: "grasp-report",
        role: "as-result-analyst",
        brief: "分析失败模态、角动量扰动敏感性并生成策略评估报告。",
        dependsOn: ["grasp-run"],
        outputs: ["analysis/grasp_report.md"],
      },
    ],
  },
  {
    id: "pku-compute-power-sim",
    title: "算电协同负荷仿真分析",
    description: "对跨区域算力调度与电力负荷进行参数配置与协同仿真，形成运行效率报告。",
    category: "计算与仿真",
    discipline: "算电协同",
    universityId: "pku",
    universityName: "北京大学",
    universityShort: "PKU",
    tone: "teal",
    icon: "zap",
    steps: ["参数配置", "协同仿真", "调度报告"],
    inputLabel: "系统参数",
    outputLabel: "仿真结果",
    keywords: ["北大", "PKU", "北京大学", "算电协同", "算力调度", "电力负荷", "仿真"],
    tasks: [
      {
        id: "cp-audit",
        role: "as-asset-auditor",
        brief: "检查算力节点容量、电价时段与负荷曲线参数文件的完整性与量纲一致性。",
        dependsOn: [],
        outputs: ["audit/grid_compute_inputs.md"],
      },
      {
        id: "cp-method",
        role: "as-methodology-designer",
        brief: "确定算电协同调度目标函数、碳排约束与动态响应仿真口径。",
        dependsOn: ["cp-audit"],
        outputs: ["method/dispatch_spec.md"],
      },
      {
        id: "cp-sim",
        role: "as-experiment-operator",
        brief: "执行峰谷负荷与跨区算力迁移仿真，保存各节点吞吐与能耗曲线。",
        dependsOn: ["cp-method"],
        outputs: ["runs/sim_outputs.md"],
      },
      {
        id: "cp-report",
        role: "as-evidence-writer",
        brief: "基于仿真输出撰写算电协同调度效率与消纳改善分析报告。",
        dependsOn: ["cp-sim"],
        outputs: ["report/compute_power_report.md"],
      },
    ],
  },
  {
    id: "xjtu-agent-redteam",
    title: "大模型 Agent 红蓝安全评测",
    description: "构造提示注入与越权测试集开展攻防演练，定位护栏薄弱点并输出安全评估报告。",
    category: "计算与仿真",
    discipline: "安全对抗",
    universityId: "xjtu",
    universityName: "西安交通大学",
    universityShort: "XJTU",
    tone: "amber",
    icon: "shield",
    steps: ["攻击构造", "攻防演练", "护栏审查"],
    inputLabel: "用例集",
    outputLabel: "安全报告",
    keywords: ["西交大", "XJTU", "西安交通大学", "安全对抗", "红蓝对抗", "Agent", "安全护栏"],
    tasks: [
      {
        id: "sec-design",
        role: "as-experiment-designer",
        brief: "设计覆盖提示注入、工具越权与数据外泄场景的红蓝对抗评测用例集。",
        dependsOn: [],
        outputs: ["design/redteam_cases.md"],
        requiresApproval: true,
      },
      {
        id: "sec-run",
        role: "as-experiment-operator",
        brief: "在受控沙箱中执行红队探测与蓝队护栏拦截演练，留存完整交互日志。",
        dependsOn: ["sec-design"],
        outputs: ["runs/redteam_logs.md"],
      },
      {
        id: "sec-diag",
        role: "as-experiment-diagnostician",
        brief: "定位护栏漏防层级与触发路径，给出有边界的防护策略修复建议。",
        dependsOn: ["sec-run"],
        outputs: ["diag/guardrail_gaps.md"],
      },
      {
        id: "sec-review",
        role: "as-independent-reviewer",
        brief: "独立复核攻防覆盖率、误报代价与最终安全结论的可靠性。",
        dependsOn: ["sec-diag"],
        outputs: ["review/security_assessment.md"],
        gateDownstream: true,
      },
    ],
  },
];

export interface WorkflowShelfFilterOptions {
  query?: string;
  discipline?: DisciplineCategory;
  category?: WorkflowShelfCategory;
}

export function filterWorkflowShelf(
  items: readonly WorkflowShelfItem[],
  { query = "", discipline = "全部", category = "全部方法" }: WorkflowShelfFilterOptions = {},
): WorkflowShelfItem[] {
  const normalizedQuery = query.trim().toLowerCase();
  return items.filter((item) => {
    if (discipline !== "全部" && item.discipline !== discipline) return false;
    if (category !== "全部方法" && item.category !== category) return false;
    if (!normalizedQuery) return true;
    const haystack = [
      item.title,
      item.description,
      item.category,
      item.discipline,
      item.universityName,
      item.universityShort,
      ...item.steps,
      item.inputLabel,
      item.outputLabel,
      ...item.keywords,
      ...item.tasks.map((task) => task.brief),
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(normalizedQuery);
  });
}

export function toWorkflowDraftInput(item: WorkflowShelfItem): WorkflowDraftInput {
  return {
    name: item.title,
    objective: "",
    summary: "",
    workflow: "custom",
    tasks: item.tasks,
    positions: layeredPositions(item.tasks),
    viewport: null,
    frames: [],
  };
}
