import heroCrystal from "../assets/disciplines/hero-crystal.webp";
import pkuEmbodiedCover from "../assets/disciplines/pku-embodied.webp";
import pkuComputePowerCover from "../assets/disciplines/pku-compute-power.svg";
import xjtuIndustrialOptCover from "../assets/disciplines/xjtu-industrial-opt.svg";
import xjtuAgentSecurityCover from "../assets/disciplines/xjtu-agent-security.svg";
import buptTrustworthySciCover from "../assets/disciplines/bupt-trustworthy-sci.svg";
import seuPrecisionHealthCover from "../assets/disciplines/seu-precision-health.webp";
import type { UniversityId } from "./UniversityBadge";

export type DisciplineCategory =
  | "全部"
  | "具身智能"
  | "算电协同"
  | "工业优化"
  | "安全对抗"
  | "可信科研"
  | "精准健康";

export type CoBuildStatus = "重点共建" | "深度协同" | "重点筹备";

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
  {
    universityId: "seu",
    universityName: "东南大学",
    universityShort: "SEU",
    status: "重点筹备",
    directions: ["生命健康 · “精准健康”"],
    summary: "筹备开展环境蛋白质组学分析与疾病早筛方法研究，结合多维生物特征挖掘探索 AI+精准健康路径。",
    ecosystemRole: "重点筹备共创中",
    ecosystemProgress: "结合移动智算底座与多组学工作流，拓展生命健康生态。",
  },
];

export const DISCIPLINE_PLATFORMS: readonly DisciplinePlatform[] = [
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
  {
    id: "seu-precision-health",
    title: "精准健康与多组学探索平台",
    subtitle: "面向人类生命健康前沿，筹备开展环境蛋白质组学分析、疾病早筛与 AI 赋能多组学探索。",
    discipline: "精准健康",
    universityId: "seu",
    universityName: "东南大学",
    universityShort: "SEU",
    status: "重点筹备",
    ecosystemRole: "重点筹备共创中",
    ecosystemProgress: "结合移动智算底座与多组学工作流，拓展生命健康生态。",
    highlights: [
      "环境蛋白质组与早筛：面向人类生命健康前沿，筹备开展环境蛋白质组学分析、疾病早期诊断与高灵敏度筛查方法研究。",
      "AI 特性赋能多组学探索：充分发挥 AI 在多维生物特征关联与模式挖掘中的优势，探索“AI+精准健康”新型科研发现路径。",
    ],
    cover: seuPrecisionHealthCover,
    keywords: ["东南", "SEU", "东南大学", "精准健康", "生命健康", "蛋白质组", "疾病早筛", "多组学"],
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
