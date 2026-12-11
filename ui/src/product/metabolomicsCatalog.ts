import type { LucideIcon } from "lucide-react";
import {
  Activity,
  BarChart3,
  BookOpen,
  Bot,
  CheckCircle2,
  Cpu,
  Database,
  Download,
  FileSpreadsheet,
  FileText,
  FlaskConical,
  HardDrive,
  Layers,
  Search,
  ShieldAlert,
} from "lucide-react";

export type MetabolomicsDrawerTab = "data" | "reviews" | "artifacts" | "env";

export interface MetabolomicsCapabilityChip {
  id: string;
  label: string;
  description: string;
  prompt: string;
  icon: LucideIcon;
}

export interface MetabolomicsCapabilityCategory {
  id: string;
  label: string;
  chips: MetabolomicsCapabilityChip[];
}

export const METABOLOMICS_CATEGORIES: MetabolomicsCapabilityCategory[] = [
  {
    id: "all",
    label: "全流程",
    chips: [
      {
        id: "plan-full",
        label: "全流程智能规划",
        description: "探测当前挂载数据起点，制定 RAW/mzML → MS-DIAL → 质控 → 差异 → 通路与报告计划",
        prompt:
          "请先扫描当前项目已挂载的数据目录和环境状态，根据数据起点（RAW / mzML / MS-DIAL 矩阵）规划完整的环境暴露代谢组学分析步骤，先从基础数据准备与质控开始执行。",
        icon: Activity,
      },
      {
        id: "sample-draft",
        label: "样本分组草稿",
        description: "扫描文件名并按实验设计生成 sample_metadata.csv（暂停交由研究者审核）",
        prompt:
          "请调用 prepare_sample_metadata 扫描已挂载数据目录中的样本文件，生成待审核样本分组草稿并告知我需要在「科研审核」中核对的要点。",
        icon: ShieldAlert,
      },
      {
        id: "qc-diff",
        label: "M05 质控与差异",
        description: "基于已批准分组和双口径面积矩阵执行特征过滤、漂移校正与 M06 差异分析",
        prompt:
          "请检查样本分组审核状态和 MS-DIAL 产物，使用确定性工具执行 M05 质控与 M06 差异统计分析，并总结主要显著代谢特征。",
        icon: BarChart3,
      },
      {
        id: "env-screening",
        label: "污染物筛查",
        description: "结合 GNPS/暴露库对显著及高关注特征进行环境污染物候选筛查",
        prompt:
          "请基于已通过质控的差异特征执行环境污染物候选筛查与 KEGG 化合物映射。",
        icon: Search,
      },
      {
        id: "report",
        label: "机制与中文报告",
        description: "联合 PubMed/CTD 与 MetaboAnalystR 生成可溯源中文科研报告",
        prompt:
          "请基于当前已完成的差异和通路结果，执行环境暴露文献证据绑定并生成可追溯的中文科学报告。",
        icon: FileText,
      },
    ],
  },
  {
    id: "preprocess",
    label: "预处理与峰提取",
    chips: [
      {
        id: "scan-inputs",
        label: "检测数据起点",
        description: "检查当前挂载目录中的厂商原始文件、mzML 极性与 MS-DIAL 矩阵",
        prompt: "请检查当前挂载目录中的所有质谱文件格式、正负离子扫描模式及推荐分析起点。",
        icon: HardDrive,
      },
      {
        id: "msconvert",
        label: "RAW/d 转 mzML",
        description: "调度 Thermo 原生快路径或 Wine ProteoWizard 容器批量转码为 mzML",
        prompt:
          "请调用厂商格式转码工具将当前挂载的原始质谱数据批量转换为标准 mzML，并报告每批文件的转码明细。",
        icon: Cpu,
      },
      {
        id: "msdial",
        label: "MS-DIAL 峰提取",
        description: "按正负离子模式运行 MS-DIAL 峰提取、去卷积、谱库注释与跨样本对齐",
        prompt: "请检查正/负离子方法模板与谱库状态，并运行 MS-DIAL 峰提取与谱库注释流水线。",
        icon: FlaskConical,
      },
      {
        id: "area-export",
        label: "双口径面积导出",
        description: "从原生 .arf2/.mdalign 导出 peak_area_matrix 与积分边界审计表",
        prompt: "请从 MS-DIAL 原生对齐文件导出双口径面积矩阵与积分边界审计表。",
        icon: FileSpreadsheet,
      },
    ],
  },
  {
    id: "stats",
    label: "质控与统计",
    chips: [
      {
        id: "draft-meta",
        label: "生成分组草稿",
        description: "根据样本名与实验设计生成待人工批准的分组元数据",
        prompt:
          "请扫描样本文件名并生成 sample_metadata.csv 分组草稿，等待我在「科研审核」抽屉确认。",
        icon: ShieldAlert,
      },
      {
        id: "m05-qc",
        label: "M05 质控过滤",
        description: "校验已批准分组并执行检出率、QC RSD 与信号漂移校正",
        prompt: "请基于已批准的 sample_metadata_approved.csv 执行 M05 质控过滤与漂移评估。",
        icon: CheckCircle2,
      },
      {
        id: "m06-diff",
        label: "M06 差异分析",
        description: "适配独立组、配对样本或三时间点重复测量设计计算 FDR 与倍数变化",
        prompt: "请根据当前实验设计执行 M06 差异统计分析，并总结各比较组的核心显著特征。",
        icon: BarChart3,
      },
      {
        id: "meta-summary",
        label: "代谢物综合汇总",
        description: "合并正负离子注释结果、MSI 置信等级与统计显著性摘要",
        prompt: "请汇总显著差异代谢物的统计检验结果、加合离子及注释可信度等级。",
        icon: Layers,
      },
    ],
  },
  {
    id: "env",
    label: "污染物与文献",
    chips: [
      {
        id: "gnps",
        label: "GNPS 污染物筛查",
        description: "对高权重特征筛查环境化学物、暴露标志物及其潜在转化产物",
        prompt:
          "请调用 environmental_screening_tool 对差异与高权重特征进行环境污染物候选筛查。",
        icon: Search,
      },
      {
        id: "kegg",
        label: "KEGG 化合物映射",
        description: "按标准名称、InChIKey 与精确分子式映射至人类 KEGG 代谢物标识",
        prompt: "请将显著差异代谢物标准化并映射到 KEGG 化合物数据库编号。",
        icon: Database,
      },
      {
        id: "pubmed-ctd",
        label: "PubMed/CTD 检索",
        description: "拉取目标暴露物与关键代谢物的毒理文献及基因/化学物关联记录",
        prompt:
          "请检索与目标环境暴露因素及显著差异代谢物相关的 PubMed 文献与 CTD 数据库记录。",
        icon: BookOpen,
      },
      {
        id: "extract",
        label: "文献证据抽取",
        description: "结构化抽取文献中的化学物-代谢物-通路方向性关联与条件约束",
        prompt: "请从已检索的暴露组文献摘要中抽取结构化的毒理关系与方向证据。",
        icon: FileText,
      },
    ],
  },
  {
    id: "pathway",
    label: "通路与报告",
    chips: [
      {
        id: "metaboanalyst",
        label: "MetaboAnalystR 通路",
        description: "调用 R MetaboAnalystR 人类通路库计算通路富集与拓扑影响因子",
        prompt:
          "请基于已映射的 KEGG 显著代谢物列表运行 MetaboAnalystR 通路富集分析。",
        icon: Activity,
      },
      {
        id: "evidence-bind",
        label: "因果证据链绑定",
        description: "逐条校验实验数值与文献方向一致性并生成可溯源证据链",
        prompt: "请将统计差异代谢物、污染物筛查与文献通路关联绑定为可溯源证据链。",
        icon: Layers,
      },
      {
        id: "mechanism",
        label: "毒理机制推理",
        description: "综合方向一致性与矛盾证据生成环境暴露机制假说",
        prompt: "请基于绑定证据链推理环境暴露诱导代谢扰动的机制假说与矛盾证据说明。",
        icon: Bot,
      },
      {
        id: "final-report",
        label: "导出科研报告",
        description: "生成带版本哈希与数据溯源的完整中文科学分析报告",
        prompt: "请汇总所有已验证表格、诊断图和证据链，生成完整可追溯的中文科研报告。",
        icon: Download,
      },
    ],
  },
];

export const METABOLOMICS_STARTERS = [
  {
    label: "扫描当前挂载数据目录并规划完整分析流程",
    prompt:
      "请先检查当前项目已挂载的样本数据目录和算力环境状态，判断所处分析起点并制定完整的阶段计划。",
  },
  {
    label: "生成待人工审核的 sample_metadata.csv 分组草稿",
    prompt:
      "请扫描已挂载数据目录中的样本文件，结合实验设计生成待审核的 sample_metadata.csv 分组草稿，等待我在右侧「科研审核」确认。",
  },
  {
    label: "从 MS-DIAL 产物继续执行 M05 质控与 M06 差异统计",
    prompt:
      "请核对当前已批准样本分组和 MS-DIAL 面积矩阵，执行 M05 质控过滤与 M06 差异统计分析并列出关键差异代谢物。",
  },
];
