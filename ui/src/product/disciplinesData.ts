import heroCrystal from "../assets/disciplines/hero-crystal.webp";
import pkuEmbodiedCover from "../assets/disciplines/pku-embodied.webp";
import pkuComputePowerCover from "../assets/disciplines/pku-compute-power.svg";
import xjtuIndustrialOptCover from "../assets/disciplines/xjtu-industrial-opt.svg";
import xjtuAgentSecurityCover from "../assets/disciplines/xjtu-agent-security.svg";
import buptTrustworthySciCover from "../assets/disciplines/bupt-trustworthy-sci.svg";
import seuPrecisionHealthCover from "../assets/disciplines/seu-precision-health.webp";
import metabolomicsWorkbenchCover from "../assets/disciplines/metabolomics-workbench.svg";
import ai4netWorkbenchCover from "../assets/disciplines/ai4net-workbench.svg";
import buaaAi4NetCover from "../assets/disciplines/buaa-ai4net.svg";
import { m } from "../paraglide/messages.js";
import type { UniversityId } from "./UniversityBadge";
import { layeredPositions, type WorkflowDraftInput, type WorkflowTask } from "../workflow/model";

export type DisciplineCategory =
  | "all"
  | "embodied"
  | "compute_power"
  | "industrial_opt"
  | "agent_security"
  | "trustworthy_sci"
  | "precision_health";

export type CoBuildStatus = "key_cobuild" | "deep_collab" | "key_prep";

export type WorkflowShelfCategory = "all" | "literature" | "data" | "simulation";

export function disciplineCategoryLabel(category: DisciplineCategory): string {
  switch (category) {
    case "all":
      return m.disc_cat_all();
    case "embodied":
      return m.disc_cat_embodied();
    case "compute_power":
      return m.disc_cat_compute_power();
    case "industrial_opt":
      return m.disc_cat_industrial_opt();
    case "agent_security":
      return m.disc_cat_agent_security();
    case "trustworthy_sci":
      return m.disc_cat_trustworthy_sci();
    case "precision_health":
      return m.disc_cat_precision_health();
  }
}

export function coBuildStatusLabel(status: CoBuildStatus): string {
  switch (status) {
    case "key_cobuild":
      return m.disc_status_key();
    case "deep_collab":
      return m.disc_status_deep();
    case "key_prep":
      return m.disc_status_prep();
  }
}

export function workflowShelfCategoryLabel(category: WorkflowShelfCategory): string {
  switch (category) {
    case "all":
      return m.disc_wfcat_all();
    case "literature":
      return m.disc_wfcat_literature();
    case "data":
      return m.disc_wfcat_data();
    case "simulation":
      return m.disc_wfcat_sim();
  }
}

function normalizeDisciplineMatch(value: DisciplineCategory | string): DisciplineCategory | string {
  switch (value) {
    case "\u5168\u90e8": // i18n-legacy-cjk
      return "all";
    case "\u5177\u8eab\u667a\u80fd": // i18n-legacy-cjk
      return "embodied";
    case "\u7b97\u7535\u534f\u540c": // i18n-legacy-cjk
      return "compute_power";
    case "\u5de5\u4e1a\u4f18\u5316": // i18n-legacy-cjk
      return "industrial_opt";
    case "\u5b89\u5168\u5bf9\u6297": // i18n-legacy-cjk
      return "agent_security";
    case "\u53ef\u4fe1\u79d1\u7814": // i18n-legacy-cjk
      return "trustworthy_sci";
    case "\u7cbe\u51c6\u5065\u5eb7": // i18n-legacy-cjk
      return "precision_health";
    default:
      return value;
  }
}

function normalizeShelfCategoryMatch(value: WorkflowShelfCategory | string): WorkflowShelfCategory | string {
  switch (value) {
    case "\u5168\u90e8\u65b9\u6cd5": // i18n-legacy-cjk
      return "all";
    case "\u6587\u732e\u4e0e\u7efc\u8ff0": // i18n-legacy-cjk
      return "literature";
    case "\u6570\u636e\u5206\u6790": // i18n-legacy-cjk
      return "data";
    case "\u8ba1\u7b97\u4e0e\u4eff\u771f": // i18n-legacy-cjk
      return "simulation";
    default:
      return value;
  }
}

export interface DisciplineApp {
  id: string;
  title: string;
  subtitle: string;
  discipline: Exclude<DisciplineCategory, "all">;
  badge: string;
  capabilities: string[];
  cover: string;
  keywords: string[];
  appRoute: "/apps/metabolomics" | "/apps/ai4net";
  actionLabel: string;
}

export const DISCIPLINE_APPS: readonly DisciplineApp[] = [
  {
    id: "metabolomics-workbench",
    get title() { return m.disc_app_metab_title(); },
    get subtitle() { return m.disc_app_metab_sub(); },
    discipline: "precision_health",
    get badge() { return m.disc_app_metab_badge(); },
    get capabilities() {
      return [
        m.disc_app_metab_cap1(),
        m.disc_app_metab_cap2(),
        m.disc_app_metab_cap3(),
        m.disc_app_metab_cap4(),
      ];
    },
    cover: metabolomicsWorkbenchCover,
    keywords: ["metabolomics", "exposome", "LC-MS/MS", "MS-DIAL", "MetaboAnalystR", "KEGG", "precision health", "mzML", "\u4ee3\u8c22\u7ec4\u5b66", "\u73af\u5883\u66b4\u9732", "\u7cbe\u51c6\u5065\u5eb7", "\u6c61\u67d3\u7269"], // i18n-legacy-cjk
    appRoute: "/apps/metabolomics",
    get actionLabel() { return m.disc_app_metab_action(); },
  },
  {
    id: "ai4net-workbench",
    get title() { return m.disc_app_ai4net_title(); },
    get subtitle() { return m.disc_app_ai4net_sub(); },
    discipline: "compute_power",
    get badge() { return m.disc_app_ai4net_badge(); },
    get capabilities() {
      return [
        m.disc_app_ai4net_cap1(),
        m.disc_app_ai4net_cap2(),
        m.disc_app_ai4net_cap3(),
        m.disc_app_ai4net_cap4(),
      ];
    },
    cover: ai4netWorkbenchCover,
    keywords: ["AI4Network", "SimAI", "ns-3", "CCL", "RSICCL", "AllReduce", "AllGather", "DCQCN", "HPCC", "TIMELY", "ECMP", "RDMA", "RoCEv2", "BUAA", "\u667a\u7b97\u7f51\u7edc", "\u96c6\u5408\u901a\u4fe1", "\u62e5\u585e\u63a7\u5236", "\u8d1f\u8f7d\u5747\u8861", "\u5317\u822a"], // i18n-legacy-cjk
    appRoute: "/apps/ai4net",
    get actionLabel() { return m.disc_app_ai4net_action(); },
  },
];

export interface DisciplinePlatform {
  id: string;
  title: string;
  subtitle: string;
  discipline: Exclude<DisciplineCategory, "all">;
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
  appRoute?: "/apps/metabolomics" | "/apps/ai4net";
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
  "all",
  "embodied",
  "compute_power",
  "industrial_opt",
  "agent_security",
  "trustworthy_sci",
  "precision_health",
] as const;

export const UNIVERSITY_PARTNERS: readonly UniversityPartnerSummary[] = [
  {
    universityId: "seu",
    get universityName() { return m.disc_uni_seu(); },
    universityShort: "SEU",
    status: "key_cobuild",
    get directions() { return [m.disc_partner_seu_dir1()]; },
    get summary() { return m.disc_partner_seu_sum(); },
    get ecosystemRole() { return m.disc_partner_seu_role(); },
    get ecosystemProgress() { return m.disc_partner_seu_prog(); },
  },
  {
    universityId: "buaa",
    get universityName() { return m.disc_uni_buaa(); },
    universityShort: "BUAA",
    status: "key_cobuild",
    get directions() { return [m.disc_partner_buaa_dir1()]; },
    get summary() { return m.disc_partner_buaa_sum(); },
    get ecosystemRole() { return m.disc_partner_buaa_role(); },
    get ecosystemProgress() { return m.disc_partner_buaa_prog(); },
  },
  {
    universityId: "pku",
    get universityName() { return m.disc_uni_pku(); },
    universityShort: "PKU",
    status: "key_cobuild",
    get directions() { return [m.disc_partner_pku_dir1(), m.disc_partner_pku_dir2()]; },
    get summary() { return m.disc_partner_pku_sum(); },
    get ecosystemRole() { return m.disc_partner_pku_role(); },
    get ecosystemProgress() { return m.disc_partner_pku_prog(); },
  },
  {
    universityId: "xjtu",
    get universityName() { return m.disc_uni_xjtu(); },
    universityShort: "XJTU",
    status: "key_cobuild",
    get directions() { return [m.disc_partner_xjtu_dir1(), m.disc_partner_xjtu_dir2()]; },
    get summary() { return m.disc_partner_xjtu_sum(); },
    get ecosystemRole() { return m.disc_partner_xjtu_role(); },
    get ecosystemProgress() { return m.disc_partner_xjtu_prog(); },
  },
  {
    universityId: "bupt",
    get universityName() { return m.disc_uni_bupt(); },
    universityShort: "BUPT",
    status: "deep_collab",
    get directions() { return [m.disc_partner_bupt_dir1()]; },
    get summary() { return m.disc_partner_bupt_sum(); },
    get ecosystemRole() { return m.disc_partner_bupt_role(); },
    get ecosystemProgress() { return m.disc_partner_bupt_prog(); },
  },
];

export const DISCIPLINE_PLATFORMS: readonly DisciplinePlatform[] = [
  {
    id: "seu-precision-health",
    get title() { return m.disc_app_metab_title(); },
    get subtitle() { return m.disc_plat_seu_sub(); },
    discipline: "precision_health",
    universityId: "seu",
    get universityName() { return m.disc_uni_seu(); },
    universityShort: "SEU",
    status: "key_cobuild",
    get ecosystemRole() { return m.disc_partner_seu_role(); },
    get ecosystemProgress() { return m.disc_partner_seu_prog(); },
    get highlights() { return [m.disc_plat_seu_h1(), m.disc_plat_seu_h2()]; },
    cover: seuPrecisionHealthCover,
    keywords: [
      "SEU",
      "Southeast University",
      "precision health",
      "multi-omics",
      "metabolomics",
      "exposome",
      "LC-MS/MS",
      "MS-DIAL",
      "MetaboAnalystR",
      "KEGG",
      "mzML",
      "\u4e1c\u5357", // i18n-legacy-cjk
      "\u4e1c\u5357\u5927\u5b66", // i18n-legacy-cjk
      "\u7cbe\u51c6\u5065\u5eb7", // i18n-legacy-cjk
      "\u751f\u547d\u5065\u5eb7", // i18n-legacy-cjk
      "\u86cb\u767d\u8d28\u7ec4", // i18n-legacy-cjk
      "\u75be\u75c5\u65e9\u7b5b", // i18n-legacy-cjk
      "\u591a\u7ec4\u5b66", // i18n-legacy-cjk
      "\u4ee3\u8c22\u7ec4\u5b66", // i18n-legacy-cjk
      "\u73af\u5883\u66b4\u9732", // i18n-legacy-cjk
      "\u6c61\u67d3\u7269", // i18n-legacy-cjk
    ],
    url: undefined,
    appRoute: "/apps/metabolomics",
    get actionLabel() { return m.disc_app_metab_action(); },
  },
  {
    id: "buaa-ai4net",
    get title() { return m.disc_app_ai4net_title(); },
    get subtitle() { return m.disc_plat_buaa_sub(); },
    discipline: "compute_power",
    universityId: "buaa",
    get universityName() { return m.disc_uni_buaa(); },
    universityShort: "BUAA",
    status: "key_cobuild",
    get ecosystemRole() { return m.disc_partner_buaa_role(); },
    get ecosystemProgress() { return m.disc_partner_buaa_prog(); },
    get highlights() { return [m.disc_plat_buaa_h1(), m.disc_plat_buaa_h2()]; },
    cover: buaaAi4NetCover,
    keywords: [
      "BUAA",
      "Beihang University",
      "AI4Network",
      "SimAI",
      "ns-3",
      "RSICCL",
      "CCL",
      "AllReduce",
      "AllGather",
      "DCQCN",
      "HPCC",
      "TIMELY",
      "ECMP",
      "RDMA",
      "RoCEv2",
      "\u5317\u822a", // i18n-legacy-cjk
      "\u5317\u4eac\u822a\u7a7a\u822a\u5929\u5927\u5b66", // i18n-legacy-cjk
      "\u667a\u7b97\u7f51\u7edc", // i18n-legacy-cjk
      "\u96c6\u5408\u901a\u4fe1", // i18n-legacy-cjk
      "\u62e5\u585e\u63a7\u5236", // i18n-legacy-cjk
      "\u8d1f\u8f7d\u5747\u8861", // i18n-legacy-cjk
    ],
    url: undefined,
    appRoute: "/apps/ai4net",
    get actionLabel() { return m.disc_app_ai4net_action(); },
  },
  {
    id: "pku-embodied",
    get title() { return m.disc_plat_pku_emb_title(); },
    get subtitle() { return m.disc_plat_pku_emb_sub(); },
    discipline: "embodied",
    universityId: "pku",
    get universityName() { return m.disc_uni_pku(); },
    universityShort: "PKU",
    status: "key_cobuild",
    get ecosystemRole() { return m.disc_partner_pku_role(); },
    get ecosystemProgress() { return m.disc_partner_pku_prog(); },
    get highlights() { return [m.disc_plat_pku_emb_h1()]; },
    cover: pkuEmbodiedCover,
    keywords: ["PKU", "Peking University", "embodied AI", "3D simulation", "robotics", "angular momentum", "\u5317\u5927", "\u5317\u4eac\u5927\u5b66", "\u5177\u8eab\u667a\u80fd", "3D \u4eff\u771f", "\u865a\u62df\u4eff\u771f", "\u673a\u5668\u4eba", "\u89d2\u52a8\u91cf"], // i18n-legacy-cjk
    url: undefined,
  },
  {
    id: "pku-compute-power",
    get title() { return m.disc_plat_pku_cp_title(); },
    get subtitle() { return m.disc_plat_pku_cp_sub(); },
    discipline: "compute_power",
    universityId: "pku",
    get universityName() { return m.disc_uni_pku(); },
    universityShort: "PKU",
    status: "key_cobuild",
    get ecosystemRole() { return m.disc_partner_pku_role(); },
    get ecosystemProgress() { return m.disc_partner_pku_prog(); },
    get highlights() { return [m.disc_plat_pku_cp_h1()]; },
    cover: pkuComputePowerCover,
    keywords: ["PKU", "Peking University", "compute grid", "scheduling", "power load", "Agent", "\u5317\u5927", "\u5317\u4eac\u5927\u5b66", "\u7b97\u7535\u534f\u540c", "\u7b97\u529b\u8c03\u5ea6", "\u7535\u529b\u8d1f\u8377"], // i18n-legacy-cjk
    url: undefined,
  },
  {
    id: "xjtu-industrial-opt",
    get title() { return m.disc_plat_xjtu_ind_title(); },
    get subtitle() { return m.disc_plat_xjtu_ind_sub(); },
    discipline: "industrial_opt",
    universityId: "xjtu",
    get universityName() { return m.disc_uni_xjtu(); },
    universityShort: "XJTU",
    status: "key_cobuild",
    get ecosystemRole() { return m.disc_partner_xjtu_role(); },
    get ecosystemProgress() { return m.disc_partner_xjtu_prog(); },
    get highlights() { return [m.disc_plat_xjtu_ind_h1()]; },
    cover: xjtuIndustrialOptCover,
    keywords: ["XJTU", "Xi'an Jiaotong", "industrial optimization", "scheduling", "operations research", "\u897f\u4ea4\u5927", "\u897f\u5b89\u4ea4\u901a\u5927\u5b66", "\u5de5\u4e1a\u4f18\u5316", "\u6570\u5b66\u5efa\u6a21", "\u8ba2\u5355\u4f18\u5316", "\u751f\u4ea7\u6392\u7a0b", "\u8fd0\u7b79\u4f18\u5316"], // i18n-legacy-cjk
    url: undefined,
  },
  {
    id: "xjtu-agent-security",
    get title() { return m.disc_plat_xjtu_sec_title(); },
    get subtitle() { return m.disc_plat_xjtu_sec_sub(); },
    discipline: "agent_security",
    universityId: "xjtu",
    get universityName() { return m.disc_uni_xjtu(); },
    universityShort: "XJTU",
    status: "key_cobuild",
    get ecosystemRole() { return m.disc_partner_xjtu_role(); },
    get ecosystemProgress() { return m.disc_partner_xjtu_prog(); },
    get highlights() { return [m.disc_plat_xjtu_sec_h1()]; },
    cover: xjtuAgentSecurityCover,
    keywords: ["XJTU", "Xi'an Jiaotong", "security", "red team", "blue team", "guardrails", "Agent", "\u897f\u4ea4\u5927", "\u897f\u5b89\u4ea4\u901a\u5927\u5b66", "\u5b89\u5168\u5bf9\u6297", "\u7ea2\u84dd\u5bf9\u6297", "\u653b\u9632\u6f14\u7ec3", "\u5b89\u5168\u62a4\u680f"], // i18n-legacy-cjk
    url: undefined,
  },
  {
    id: "bupt-trustworthy-sci",
    get title() { return m.disc_plat_bupt_title(); },
    get subtitle() { return m.disc_plat_bupt_sub(); },
    discipline: "trustworthy_sci",
    universityId: "bupt",
    get universityName() { return m.disc_uni_bupt(); },
    universityShort: "BUPT",
    status: "deep_collab",
    get ecosystemRole() { return m.disc_partner_bupt_role(); },
    get ecosystemProgress() { return m.disc_partner_bupt_prog(); },
    get highlights() { return [m.disc_plat_bupt_h1(), m.disc_plat_bupt_h2()]; },
    cover: buptTrustworthySciCover,
    keywords: ["BUPT", "trustworthy science", "causal evidence", "figure forgery", "integrity", "citation audit", "\u5317\u90ae", "\u5317\u4eac\u90ae\u7535\u5927\u5b66", "\u53ef\u4fe1\u79d1\u7814", "\u56e0\u679c\u8bc1\u636e\u94fe", "\u56fe\u8868\u9632\u4f2a", "\u5b66\u672f\u8bda\u4fe1", "\u5f15\u7528\u5ba1\u8ba1"], // i18n-legacy-cjk
    url: undefined,
  },
];

export interface DisciplineFilterOptions {
  query?: string;
  discipline?: DisciplineCategory | string;
  universityId?: UniversityId | "all";
}

export function filterDisciplinePlatforms(
  platforms: readonly DisciplinePlatform[],
  { query = "", discipline = "all", universityId = "all" }: DisciplineFilterOptions = {},
): DisciplinePlatform[] {
  const normalizedQuery = query.trim().toLowerCase();
  const normalizedDiscipline = normalizeDisciplineMatch(discipline);
  return platforms.filter((item) => {
    const label = disciplineCategoryLabel(item.discipline);
    if (normalizedDiscipline !== "all" && item.discipline !== normalizedDiscipline && label !== discipline) return false;
    if (universityId !== "all" && item.universityId !== universityId) return false;
    if (!normalizedQuery) return true;
    const haystack = [
      item.title,
      item.subtitle,
      item.discipline,
      label,
      item.universityName,
      item.universityShort,
      item.status,
      coBuildStatusLabel(item.status),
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

export type WorkflowShelfTone = "emerald" | "blue" | "purple" | "sky" | "teal" | "amber";

export type WorkflowShelfIcon = "dna" | "sliders" | "book" | "bot" | "zap" | "shield";

export interface WorkflowShelfItem {
  id: string;
  title: string;
  description: string;
  category: Exclude<WorkflowShelfCategory, "all">;
  discipline: Exclude<DisciplineCategory, "all">;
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
  "all",
  "literature",
  "data",
  "simulation",
] as const;

export const WORKFLOW_ROLE_LABELS: Record<string, string> = {
  get "as-asset-auditor"() { return m.disc_role_asset_auditor(); },
  get "as-code-data-engineer"() { return m.disc_role_code_data_engineer(); },
  get "as-evidence-writer"() { return m.disc_role_evidence_writer(); },
  get "as-experiment-designer"() { return m.disc_role_experiment_designer(); },
  get "as-experiment-diagnostician"() { return m.disc_role_experiment_diagnostician(); },
  get "as-experiment-operator"() { return m.disc_role_experiment_operator(); },
  get "as-independent-reviewer"() { return m.disc_role_independent_reviewer(); },
  get "as-literature-researcher"() { return m.disc_role_literature_researcher(); },
  get "as-literature-strategist"() { return m.disc_role_literature_strategist(); },
  get "as-methodology-designer"() { return m.disc_role_methodology_designer(); },
  get "as-paper-evidence-analyst"() { return m.disc_role_paper_evidence_analyst(); },
  get "as-quality-citation-auditor"() { return m.disc_role_quality_citation_auditor(); },
  get "as-research-synthesizer"() { return m.disc_role_research_synthesizer(); },
  get "as-result-analyst"() { return m.disc_role_result_analyst(); },
};

export const WORKFLOW_SHELF_ITEMS: readonly WorkflowShelfItem[] = [
  {
    id: "seu-multiomics-analysis",
    get title() { return m.disc_wf_seu_title(); },
    get description() { return m.disc_wf_seu_desc(); },
    category: "data",
    discipline: "precision_health",
    universityId: "seu",
    get universityName() { return m.disc_uni_seu(); },
    universityShort: "SEU",
    tone: "emerald",
    icon: "dna",
    get steps(): readonly [string, string, string] { return [m.disc_wf_seu_s1(), m.disc_wf_seu_s2(), m.disc_wf_seu_s3()]; },
    get inputLabel() { return m.disc_wf_seu_in(); },
    get outputLabel() { return m.disc_wf_seu_out(); },
    keywords: ["SEU", "precision health", "multi-omics", "proteomics", "clustering", "biomarker", "\u4e1c\u5357", "\u4e1c\u5357\u5927\u5b66", "\u7cbe\u51c6\u5065\u5eb7", "\u591a\u7ec4\u5b66", "\u86cb\u767d\u8d28\u7ec4", "\u805a\u7c7b", "\u65e9\u7b5b"], // i18n-legacy-cjk
    get tasks(): WorkflowTask[] {
      return [
        {
          id: "omics-audit",
          role: "as-asset-auditor",
          brief: m.disc_wf_seu_t1(),
          dependsOn: [],
          outputs: ["audit/omics_assets.md"],
        },
        {
          id: "omics-design",
          role: "as-experiment-designer",
          brief: m.disc_wf_seu_t2(),
          dependsOn: ["omics-audit"],
          outputs: ["design/omics_protocol.md"],
          requiresApproval: true,
        },
        {
          id: "omics-pipeline",
          role: "as-code-data-engineer",
          brief: m.disc_wf_seu_t3(),
          dependsOn: ["omics-design"],
          outputs: ["pipeline/clustering.md"],
        },
        {
          id: "omics-analysis",
          role: "as-result-analyst",
          brief: m.disc_wf_seu_t4(),
          dependsOn: ["omics-pipeline"],
          outputs: ["analysis/biomarker_findings.md"],
        },
      ];
    },
  },
  {
    id: "xjtu-industrial-scheduling",
    get title() { return m.disc_wf_xjtu_ind_title(); },
    get description() { return m.disc_wf_xjtu_ind_desc(); },
    category: "data",
    discipline: "industrial_opt",
    universityId: "xjtu",
    get universityName() { return m.disc_uni_xjtu(); },
    universityShort: "XJTU",
    tone: "blue",
    icon: "sliders",
    get steps(): readonly [string, string, string] { return [m.disc_wf_xjtu_ind_s1(), m.disc_wf_xjtu_ind_s2(), m.disc_wf_xjtu_ind_s3()]; },
    get inputLabel() { return m.disc_wf_xjtu_ind_in(); },
    get outputLabel() { return m.disc_wf_xjtu_ind_out(); },
    keywords: ["XJTU", "industrial optimization", "scheduling", "MILP", "solver", "\u897f\u4ea4\u5927", "\u897f\u5b89\u4ea4\u901a\u5927\u5b66", "\u5de5\u4e1a\u4f18\u5316", "\u6392\u7a0b", "\u6570\u5b66\u5efa\u6a21", "\u6c42\u89e3"], // i18n-legacy-cjk
    get tasks(): WorkflowTask[] {
      return [
        {
          id: "sched-model",
          role: "as-methodology-designer",
          brief: m.disc_wf_xjtu_ind_t1(),
          dependsOn: [],
          outputs: ["model/formulation.md"],
        },
        {
          id: "sched-solver",
          role: "as-code-data-engineer",
          brief: m.disc_wf_xjtu_ind_t2(),
          dependsOn: ["sched-model"],
          outputs: ["solver/implementation.md"],
        },
        {
          id: "sched-bench",
          role: "as-experiment-operator",
          brief: m.disc_wf_xjtu_ind_t3(),
          dependsOn: ["sched-solver"],
          outputs: ["runs/benchmark_metrics.md"],
        },
        {
          id: "sched-compare",
          role: "as-result-analyst",
          brief: m.disc_wf_xjtu_ind_t4(),
          dependsOn: ["sched-bench"],
          outputs: ["analysis/scheduling_comparison.md"],
        },
      ];
    },
  },
  {
    id: "bupt-evidence-review",
    get title() { return m.disc_wf_bupt_title(); },
    get description() { return m.disc_wf_bupt_desc(); },
    category: "literature",
    discipline: "trustworthy_sci",
    universityId: "bupt",
    get universityName() { return m.disc_uni_bupt(); },
    universityShort: "BUPT",
    tone: "purple",
    icon: "book",
    get steps(): readonly [string, string, string] { return [m.disc_wf_bupt_s1(), m.disc_wf_bupt_s2(), m.disc_wf_bupt_s3()]; },
    get inputLabel() { return m.disc_wf_bupt_in(); },
    get outputLabel() { return m.disc_wf_bupt_out(); },
    keywords: ["BUPT", "trustworthy science", "literature review", "evidence", "citation audit", "\u5317\u90ae", "\u5317\u4eac\u90ae\u7535\u5927\u5b66", "\u53ef\u4fe1\u79d1\u7814", "\u6587\u732e\u7efc\u8ff0", "\u8bc1\u636e\u63d0\u53d6", "\u5f15\u7528\u5ba1\u8ba1"], // i18n-legacy-cjk
    get tasks(): WorkflowTask[] {
      return [
        {
          id: "lit-strategy",
          role: "as-literature-strategist",
          brief: m.disc_wf_bupt_t1(),
          dependsOn: [],
          outputs: ["strategy/search_plan.md"],
          requiresApproval: true,
        },
        {
          id: "lit-discovery",
          role: "as-literature-researcher",
          brief: m.disc_wf_bupt_t2(),
          dependsOn: ["lit-strategy"],
          outputs: ["discovery/shortlist.md"],
        },
        {
          id: "lit-evidence",
          role: "as-paper-evidence-analyst",
          brief: m.disc_wf_bupt_t3(),
          dependsOn: ["lit-discovery"],
          outputs: ["evidence/paper_cards.md"],
        },
        {
          id: "lit-synthesis",
          role: "as-research-synthesizer",
          brief: m.disc_wf_bupt_t4(),
          dependsOn: ["lit-evidence"],
          outputs: ["synthesis/evidence_review.md"],
        },
        {
          id: "lit-audit",
          role: "as-quality-citation-auditor",
          brief: m.disc_wf_bupt_t5(),
          dependsOn: ["lit-synthesis"],
          outputs: ["audit/citation_audit.md"],
          gateDownstream: true,
        },
      ];
    },
  },
  {
    id: "pku-grasp-evaluation",
    get title() { return m.disc_wf_pku_emb_title(); },
    get description() { return m.disc_wf_pku_emb_desc(); },
    category: "simulation",
    discipline: "embodied",
    universityId: "pku",
    get universityName() { return m.disc_uni_pku(); },
    universityShort: "PKU",
    tone: "sky",
    icon: "bot",
    get steps(): readonly [string, string, string] { return [m.disc_wf_pku_emb_s1(), m.disc_wf_pku_emb_s2(), m.disc_wf_pku_emb_s3()]; },
    get inputLabel() { return m.disc_wf_pku_emb_in(); },
    get outputLabel() { return m.disc_wf_pku_emb_out(); },
    keywords: ["PKU", "embodied AI", "grasping", "simulation", "3D", "robotics", "\u5317\u5927", "\u5317\u4eac\u5927\u5b66", "\u5177\u8eab\u667a\u80fd", "\u6293\u53d6", "\u4eff\u771f", "\u673a\u5668\u4eba"], // i18n-legacy-cjk
    get tasks(): WorkflowTask[] {
      return [
        {
          id: "grasp-design",
          role: "as-experiment-designer",
          brief: m.disc_wf_pku_emb_t1(),
          dependsOn: [],
          outputs: ["design/grasp_eval_plan.md"],
          requiresApproval: true,
        },
        {
          id: "grasp-harness",
          role: "as-code-data-engineer",
          brief: m.disc_wf_pku_emb_t2(),
          dependsOn: ["grasp-design"],
          outputs: ["harness/sim_runner.md"],
        },
        {
          id: "grasp-run",
          role: "as-experiment-operator",
          brief: m.disc_wf_pku_emb_t3(),
          dependsOn: ["grasp-harness"],
          outputs: ["runs/trajectory_logs.md"],
        },
        {
          id: "grasp-report",
          role: "as-result-analyst",
          brief: m.disc_wf_pku_emb_t4(),
          dependsOn: ["grasp-run"],
          outputs: ["analysis/grasp_report.md"],
        },
      ];
    },
  },
  {
    id: "pku-compute-power-sim",
    get title() { return m.disc_wf_pku_cp_title(); },
    get description() { return m.disc_wf_pku_cp_desc(); },
    category: "simulation",
    discipline: "compute_power",
    universityId: "pku",
    get universityName() { return m.disc_uni_pku(); },
    universityShort: "PKU",
    tone: "teal",
    icon: "zap",
    get steps(): readonly [string, string, string] { return [m.disc_wf_pku_cp_s1(), m.disc_wf_pku_cp_s2(), m.disc_wf_pku_cp_s3()]; },
    get inputLabel() { return m.disc_wf_pku_cp_in(); },
    get outputLabel() { return m.disc_wf_pku_cp_out(); },
    keywords: ["PKU", "compute grid", "scheduling", "power load", "simulation", "\u5317\u5927", "\u5317\u4eac\u5927\u5b66", "\u7b97\u7535\u534f\u540c", "\u7b97\u529b\u8c03\u5ea6", "\u7535\u529b\u8d1f\u8377", "\u4eff\u771f"], // i18n-legacy-cjk
    get tasks(): WorkflowTask[] {
      return [
        {
          id: "cp-audit",
          role: "as-asset-auditor",
          brief: m.disc_wf_pku_cp_t1(),
          dependsOn: [],
          outputs: ["audit/grid_compute_inputs.md"],
        },
        {
          id: "cp-method",
          role: "as-methodology-designer",
          brief: m.disc_wf_pku_cp_t2(),
          dependsOn: ["cp-audit"],
          outputs: ["method/dispatch_spec.md"],
        },
        {
          id: "cp-sim",
          role: "as-experiment-operator",
          brief: m.disc_wf_pku_cp_t3(),
          dependsOn: ["cp-method"],
          outputs: ["runs/sim_outputs.md"],
        },
        {
          id: "cp-report",
          role: "as-evidence-writer",
          brief: m.disc_wf_pku_cp_t4(),
          dependsOn: ["cp-sim"],
          outputs: ["report/compute_power_report.md"],
        },
      ];
    },
  },
  {
    id: "xjtu-agent-redteam",
    get title() { return m.disc_wf_xjtu_sec_title(); },
    get description() { return m.disc_wf_xjtu_sec_desc(); },
    category: "simulation",
    discipline: "agent_security",
    universityId: "xjtu",
    get universityName() { return m.disc_uni_xjtu(); },
    universityShort: "XJTU",
    tone: "amber",
    icon: "shield",
    get steps(): readonly [string, string, string] { return [m.disc_wf_xjtu_sec_s1(), m.disc_wf_xjtu_sec_s2(), m.disc_wf_xjtu_sec_s3()]; },
    get inputLabel() { return m.disc_wf_xjtu_sec_in(); },
    get outputLabel() { return m.disc_wf_xjtu_sec_out(); },
    keywords: ["XJTU", "security", "red team", "Agent", "guardrails", "\u897f\u4ea4\u5927", "\u897f\u5b89\u4ea4\u901a\u5927\u5b66", "\u5b89\u5168\u5bf9\u6297", "\u7ea2\u84dd\u5bf9\u6297", "\u5b89\u5168\u62a4\u680f"], // i18n-legacy-cjk
    get tasks(): WorkflowTask[] {
      return [
        {
          id: "sec-design",
          role: "as-experiment-designer",
          brief: m.disc_wf_xjtu_sec_t1(),
          dependsOn: [],
          outputs: ["design/redteam_cases.md"],
          requiresApproval: true,
        },
        {
          id: "sec-run",
          role: "as-experiment-operator",
          brief: m.disc_wf_xjtu_sec_t2(),
          dependsOn: ["sec-design"],
          outputs: ["runs/redteam_logs.md"],
        },
        {
          id: "sec-diag",
          role: "as-experiment-diagnostician",
          brief: m.disc_wf_xjtu_sec_t3(),
          dependsOn: ["sec-run"],
          outputs: ["diag/guardrail_gaps.md"],
        },
        {
          id: "sec-review",
          role: "as-independent-reviewer",
          brief: m.disc_wf_xjtu_sec_t4(),
          dependsOn: ["sec-diag"],
          outputs: ["review/security_assessment.md"],
          gateDownstream: true,
        },
      ];
    },
  },
];

export interface WorkflowShelfFilterOptions {
  query?: string;
  discipline?: DisciplineCategory | string;
  category?: WorkflowShelfCategory | string;
}

export function filterWorkflowShelf(
  items: readonly WorkflowShelfItem[],
  { query = "", discipline = "all", category = "all" }: WorkflowShelfFilterOptions = {},
): WorkflowShelfItem[] {
  const normalizedQuery = query.trim().toLowerCase();
  const normalizedDiscipline = normalizeDisciplineMatch(discipline);
  const normalizedCategory = normalizeShelfCategoryMatch(category);
  return items.filter((item) => {
    const discLabel = disciplineCategoryLabel(item.discipline);
    const catLabel = workflowShelfCategoryLabel(item.category);
    if (normalizedDiscipline !== "all" && item.discipline !== normalizedDiscipline && discLabel !== discipline) return false;
    if (normalizedCategory !== "all" && item.category !== normalizedCategory && catLabel !== category) return false;
    if (!normalizedQuery) return true;
    const haystack = [
      item.title,
      item.description,
      item.category,
      catLabel,
      item.discipline,
      discLabel,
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
