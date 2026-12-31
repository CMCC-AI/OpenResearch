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
import { m } from "../paraglide/messages.js";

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
    get label() { return m.meta_cat_all(); },
    chips: [
      {
        id: "plan-full",
        get label() { return m.meta_chip_plan_full_label(); },
        get description() { return m.meta_chip_plan_full_desc(); },
        get prompt() { return m.meta_chip_plan_full_prompt(); },
        icon: Activity,
      },
      {
        id: "sample-draft",
        get label() { return m.meta_chip_sample_draft_label(); },
        get description() { return m.meta_chip_sample_draft_desc(); },
        get prompt() { return m.meta_chip_sample_draft_prompt(); },
        icon: ShieldAlert,
      },
      {
        id: "qc-diff",
        get label() { return m.meta_chip_qc_diff_label(); },
        get description() { return m.meta_chip_qc_diff_desc(); },
        get prompt() { return m.meta_chip_qc_diff_prompt(); },
        icon: BarChart3,
      },
      {
        id: "env-screening",
        get label() { return m.meta_chip_env_screening_label(); },
        get description() { return m.meta_chip_env_screening_desc(); },
        get prompt() { return m.meta_chip_env_screening_prompt(); },
        icon: Search,
      },
      {
        id: "report",
        get label() { return m.meta_chip_report_label(); },
        get description() { return m.meta_chip_report_desc(); },
        get prompt() { return m.meta_chip_report_prompt(); },
        icon: FileText,
      },
    ],
  },
  {
    id: "preprocess",
    get label() { return m.meta_cat_preprocess(); },
    chips: [
      {
        id: "scan-inputs",
        get label() { return m.meta_chip_scan_inputs_label(); },
        get description() { return m.meta_chip_scan_inputs_desc(); },
        get prompt() { return m.meta_chip_scan_inputs_prompt(); },
        icon: HardDrive,
      },
      {
        id: "msconvert",
        get label() { return m.meta_chip_msconvert_label(); },
        get description() { return m.meta_chip_msconvert_desc(); },
        get prompt() { return m.meta_chip_msconvert_prompt(); },
        icon: Cpu,
      },
      {
        id: "msdial",
        get label() { return m.meta_chip_msdial_label(); },
        get description() { return m.meta_chip_msdial_desc(); },
        get prompt() { return m.meta_chip_msdial_prompt(); },
        icon: FlaskConical,
      },
      {
        id: "area-export",
        get label() { return m.meta_chip_area_export_label(); },
        get description() { return m.meta_chip_area_export_desc(); },
        get prompt() { return m.meta_chip_area_export_prompt(); },
        icon: FileSpreadsheet,
      },
    ],
  },
  {
    id: "stats",
    get label() { return m.meta_cat_stats(); },
    chips: [
      {
        id: "draft-meta",
        get label() { return m.meta_chip_draft_meta_label(); },
        get description() { return m.meta_chip_draft_meta_desc(); },
        get prompt() { return m.meta_chip_draft_meta_prompt(); },
        icon: ShieldAlert,
      },
      {
        id: "m05-qc",
        get label() { return m.meta_chip_m05_qc_label(); },
        get description() { return m.meta_chip_m05_qc_desc(); },
        get prompt() { return m.meta_chip_m05_qc_prompt(); },
        icon: CheckCircle2,
      },
      {
        id: "m06-diff",
        get label() { return m.meta_chip_m06_diff_label(); },
        get description() { return m.meta_chip_m06_diff_desc(); },
        get prompt() { return m.meta_chip_m06_diff_prompt(); },
        icon: BarChart3,
      },
      {
        id: "meta-summary",
        get label() { return m.meta_chip_meta_summary_label(); },
        get description() { return m.meta_chip_meta_summary_desc(); },
        get prompt() { return m.meta_chip_meta_summary_prompt(); },
        icon: Layers,
      },
    ],
  },
  {
    id: "env",
    get label() { return m.meta_cat_env(); },
    chips: [
      {
        id: "gnps",
        get label() { return m.meta_chip_gnps_label(); },
        get description() { return m.meta_chip_gnps_desc(); },
        get prompt() { return m.meta_chip_gnps_prompt(); },
        icon: Search,
      },
      {
        id: "kegg",
        get label() { return m.meta_chip_kegg_label(); },
        get description() { return m.meta_chip_kegg_desc(); },
        get prompt() { return m.meta_chip_kegg_prompt(); },
        icon: Database,
      },
      {
        id: "pubmed-ctd",
        get label() { return m.meta_chip_pubmed_ctd_label(); },
        get description() { return m.meta_chip_pubmed_ctd_desc(); },
        get prompt() { return m.meta_chip_pubmed_ctd_prompt(); },
        icon: BookOpen,
      },
      {
        id: "extract",
        get label() { return m.meta_chip_extract_label(); },
        get description() { return m.meta_chip_extract_desc(); },
        get prompt() { return m.meta_chip_extract_prompt(); },
        icon: FileText,
      },
    ],
  },
  {
    id: "pathway",
    get label() { return m.meta_cat_pathway(); },
    chips: [
      {
        id: "metaboanalyst",
        get label() { return m.meta_chip_metaboanalyst_label(); },
        get description() { return m.meta_chip_metaboanalyst_desc(); },
        get prompt() { return m.meta_chip_metaboanalyst_prompt(); },
        icon: Activity,
      },
      {
        id: "evidence-bind",
        get label() { return m.meta_chip_evidence_bind_label(); },
        get description() { return m.meta_chip_evidence_bind_desc(); },
        get prompt() { return m.meta_chip_evidence_bind_prompt(); },
        icon: Layers,
      },
      {
        id: "mechanism",
        get label() { return m.meta_chip_mechanism_label(); },
        get description() { return m.meta_chip_mechanism_desc(); },
        get prompt() { return m.meta_chip_mechanism_prompt(); },
        icon: Bot,
      },
      {
        id: "final-report",
        get label() { return m.meta_chip_final_report_label(); },
        get description() { return m.meta_chip_final_report_desc(); },
        get prompt() { return m.meta_chip_final_report_prompt(); },
        icon: Download,
      },
    ],
  },
];

export const METABOLOMICS_STARTERS = [
  {
    get label() { return m.meta_starter_plan_label(); },
    get prompt() { return m.meta_starter_plan_prompt(); },
  },
  {
    get label() { return m.meta_starter_draft_label(); },
    get prompt() { return m.meta_starter_draft_prompt(); },
  },
  {
    get label() { return m.meta_starter_qc_label(); },
    get prompt() { return m.meta_starter_qc_prompt(); },
  },
];
