import { m } from "../paraglide/messages.js";
import experiment01 from "../assets/case-covers/experiment-01.webp";
import experiment02 from "../assets/case-covers/experiment-02.webp";
import experiment03 from "../assets/case-covers/experiment-03.webp";
import experiment04 from "../assets/case-covers/experiment-04.webp";
import experiment05 from "../assets/case-covers/experiment-05.webp";
import experiment06 from "../assets/case-covers/experiment-06.webp";
import experiment07 from "../assets/case-covers/experiment-07.webp";
import experiment08 from "../assets/case-covers/experiment-08.webp";
import experiment09 from "../assets/case-covers/experiment-09.webp";
import experiment10 from "../assets/case-covers/experiment-10.webp";

import review01 from "../assets/case-covers/review-01.webp";
import review02 from "../assets/case-covers/review-02.webp";
import review03 from "../assets/case-covers/review-03.webp";
import review04 from "../assets/case-covers/review-04.webp";
import review05 from "../assets/case-covers/review-05.webp";
import review06 from "../assets/case-covers/review-06.webp";
import review07 from "../assets/case-covers/review-07.webp";
import review08 from "../assets/case-covers/review-08.webp";
import review09 from "../assets/case-covers/review-09.webp";
import review10 from "../assets/case-covers/review-10.webp";

import reproduction01 from "../assets/case-covers/reproduction-01.webp";
import reproduction02 from "../assets/case-covers/reproduction-02.webp";
import reproduction03 from "../assets/case-covers/reproduction-03.webp";
import reproduction04 from "../assets/case-covers/reproduction-04.webp";
import reproduction05 from "../assets/case-covers/reproduction-05.webp";
import reproduction06 from "../assets/case-covers/reproduction-06.webp";
import reproduction07 from "../assets/case-covers/reproduction-07.webp";
import reproduction08 from "../assets/case-covers/reproduction-08.webp";
import reproduction09 from "../assets/case-covers/reproduction-09.webp";
import reproduction10 from "../assets/case-covers/reproduction-10.webp";

import analysis01 from "../assets/case-covers/analysis-01.webp";
import analysis02 from "../assets/case-covers/analysis-02.webp";
import analysis03 from "../assets/case-covers/analysis-03.webp";
import analysis04 from "../assets/case-covers/analysis-04.webp";
import analysis05 from "../assets/case-covers/analysis-05.webp";
import analysis06 from "../assets/case-covers/analysis-06.webp";
import analysis07 from "../assets/case-covers/analysis-07.webp";
import analysis08 from "../assets/case-covers/analysis-08.webp";
import analysis09 from "../assets/case-covers/analysis-09.webp";
import analysis10 from "../assets/case-covers/analysis-10.webp";

import ideation01 from "../assets/case-covers/ideation-01.webp";
import ideation02 from "../assets/case-covers/ideation-02.webp";
import ideation03 from "../assets/case-covers/ideation-03.webp";
import ideation04 from "../assets/case-covers/ideation-04.webp";
import ideation05 from "../assets/case-covers/ideation-05.webp";
import ideation06 from "../assets/case-covers/ideation-06.webp";
import ideation07 from "../assets/case-covers/ideation-07.webp";
import ideation08 from "../assets/case-covers/ideation-08.webp";
import ideation09 from "../assets/case-covers/ideation-09.webp";
import ideation10 from "../assets/case-covers/ideation-10.webp";

import computation01 from "../assets/case-covers/computation-01.webp";
import computation02 from "../assets/case-covers/computation-02.webp";
import computation03 from "../assets/case-covers/computation-03.webp";
import computation04 from "../assets/case-covers/computation-04.webp";
import computation05 from "../assets/case-covers/computation-05.webp";
import computation06 from "../assets/case-covers/computation-06.webp";
import computation07 from "../assets/case-covers/computation-07.webp";
import computation08 from "../assets/case-covers/computation-08.webp";
import computation09 from "../assets/case-covers/computation-09.webp";
import computation10 from "../assets/case-covers/computation-10.webp";

export type CaseCoverTagId =
  | "experiment"
  | "review"
  | "reproduction"
  | "analysis"
  | "ideation"
  | "computation";

export type CaseCoverStyle = "diagram" | "isometric";

export interface CaseCoverTag {
  id: CaseCoverTagId;
  label: string;
  categoryPreset: string;
}

export interface CaseCoverPreset {
  id: string;
  label: string;
  tag: CaseCoverTagId;
  style: CaseCoverStyle;
  src: string;
}

export const CASE_COVER_TAGS: CaseCoverTag[] = [
  { id: "experiment", get label() { return m.cover_tag_experiment(); }, get categoryPreset() { return m.cover_tag_experiment(); } },
  { id: "review", get label() { return m.cover_tag_review(); }, get categoryPreset() { return m.cover_tag_review(); } },
  { id: "reproduction", get label() { return m.cover_tag_reproduction(); }, get categoryPreset() { return m.cover_tag_reproduction(); } },
  { id: "analysis", get label() { return m.cover_tag_analysis(); }, get categoryPreset() { return m.cover_tag_analysis(); } },
  { id: "ideation", get label() { return m.cover_tag_ideation(); }, get categoryPreset() { return m.cover_tag_ideation(); } },
  { id: "computation", get label() { return m.cover_tag_computation(); }, get categoryPreset() { return m.cover_tag_computation(); } },
];

export const CASE_COVER_PRESETS: CaseCoverPreset[] = [
  // Research Practice / Experiments (10)
  { id: "preset:experiment", label: "Experiment Pipeline Board", tag: "experiment", style: "diagram", src: experiment01 },
  { id: "preset:experiment-2", label: "Multi-Variable Control", tag: "experiment", style: "diagram", src: experiment02 },
  { id: "preset:experiment-3", label: "Microfluidic Monitor", tag: "experiment", style: "diagram", src: experiment03 },
  { id: "preset:experiment-4", label: "Training & Ablation Board", tag: "experiment", style: "diagram", src: experiment04 },
  { id: "preset:experiment-5", label: "Spectral Characterization", tag: "experiment", style: "diagram", src: experiment05 },
  { id: "preset:experiment-6", label: "2.5D Lab Ledger", tag: "experiment", style: "isometric", src: experiment06 },
  { id: "preset:experiment-7", label: "2.5D Automated Microplate", tag: "experiment", style: "isometric", src: experiment07 },
  { id: "preset:experiment-8", label: "2.5D Multi-GPU Cluster", tag: "experiment", style: "isometric", src: experiment08 },
  { id: "preset:experiment-9", label: "2.5D Optical Test Bench", tag: "experiment", style: "isometric", src: experiment09 },
  { id: "preset:experiment-10", label: "2.5D Cross-Validation Deck", tag: "experiment", style: "isometric", src: experiment10 },

  // Literature Review (10)
  { id: "preset:review", label: "Timeline Survey Flow", tag: "review", style: "diagram", src: review01 },
  { id: "preset:review-2", label: "Method Comparison Matrix", tag: "review", style: "diagram", src: review02 },
  { id: "preset:review-3", label: "Citation Network Graph", tag: "review", style: "diagram", src: review03 },
  { id: "preset:review-4", label: "Systematic Screening Funnel", tag: "review", style: "diagram", src: review04 },
  { id: "preset:review-5", label: "Topic Co-occurrence Map", tag: "review", style: "diagram", src: review05 },
  { id: "preset:review-6", label: "2.5D Floating Paper Stack", tag: "review", style: "isometric", src: review06 },
  { id: "preset:review-7", label: "2.5D Knowledge Graph Tower", tag: "review", style: "isometric", src: review07 },
  { id: "preset:review-8", label: "2.5D Evidence Review Desk", tag: "review", style: "isometric", src: review08 },
  { id: "preset:review-9", label: "2.5D Field Evolution Steps", tag: "review", style: "isometric", src: review09 },
  { id: "preset:review-10", label: "2.5D Cross-Paper Desk", tag: "review", style: "isometric", src: review10 },

  // Reproduction (10)
  { id: "preset:reproduction", label: "2.5D Reproduction Ledger", tag: "reproduction", style: "isometric", src: reproduction01 },
  { id: "preset:reproduction-2", label: "Dual-Curve Alignment", tag: "reproduction", style: "diagram", src: reproduction02 },
  { id: "preset:reproduction-3", label: "Code-Data-Claim Loop", tag: "reproduction", style: "diagram", src: reproduction03 },
  { id: "preset:reproduction-4", label: "Multi-Seed Stability", tag: "reproduction", style: "diagram", src: reproduction04 },
  { id: "preset:reproduction-5", label: "Baseline Bar Comparison", tag: "reproduction", style: "diagram", src: reproduction05 },
  { id: "preset:reproduction-6", label: "2.5D Mirror Verification", tag: "reproduction", style: "isometric", src: reproduction06 },
  { id: "preset:reproduction-7", label: "2.5D Container Repro Stack", tag: "reproduction", style: "isometric", src: reproduction07 },
  { id: "preset:reproduction-8", label: "2.5D Ablation Matrix", tag: "reproduction", style: "isometric", src: reproduction08 },
  { id: "preset:reproduction-9", label: "2.5D Multi-Metric Radar", tag: "reproduction", style: "isometric", src: reproduction09 },
  { id: "preset:reproduction-10", label: "End-to-End Audit Archive", tag: "reproduction", style: "diagram", src: reproduction10 },

  // Data Analysis (10)
  { id: "preset:analysis", label: "Area & Bar Trend Combo", tag: "analysis", style: "diagram", src: analysis01 },
  { id: "preset:analysis-2", label: "Cluster Scatter Plot", tag: "analysis", style: "diagram", src: analysis02 },
  { id: "preset:analysis-3", label: "Correlation Heatmap", tag: "analysis", style: "diagram", src: analysis03 },
  { id: "preset:analysis-4", label: "Distribution & Violin Plot", tag: "analysis", style: "diagram", src: analysis04 },
  { id: "preset:analysis-5", label: "Multi-Dim Sankey Flow", tag: "analysis", style: "diagram", src: analysis05 },
  { id: "preset:analysis-6", label: "2.5D Data Insight Desk", tag: "analysis", style: "isometric", src: analysis06 },
  { id: "preset:analysis-7", label: "2.5D Forecast Confidence", tag: "analysis", style: "isometric", src: analysis07 },
  { id: "preset:analysis-8", label: "2.5D Embedding Projection", tag: "analysis", style: "isometric", src: analysis08 },
  { id: "preset:analysis-9", label: "2.5D Causal Graph Desk", tag: "analysis", style: "isometric", src: analysis09 },
  { id: "preset:analysis-10", label: "2.5D Multi-Omics Map", tag: "analysis", style: "isometric", src: analysis10 },

  // Ideation (10)
  { id: "preset:ideation", label: "Radial Ideation Web", tag: "ideation", style: "diagram", src: ideation01 },
  { id: "preset:ideation-2", label: "Hypothesis Branch Tree", tag: "ideation", style: "diagram", src: ideation02 },
  { id: "preset:ideation-3", label: "Research Gap Quadrant", tag: "ideation", style: "diagram", src: ideation03 },
  { id: "preset:ideation-4", label: "Cross-Domain Convergence", tag: "ideation", style: "diagram", src: ideation04 },
  { id: "preset:ideation-5", label: "Feasibility Bubble Matrix", tag: "ideation", style: "diagram", src: ideation05 },
  { id: "preset:ideation-6", label: "2.5D Idea Card Wall", tag: "ideation", style: "isometric", src: ideation06 },
  { id: "preset:ideation-7", label: "2.5D Problem Breakdown", tag: "ideation", style: "isometric", src: ideation07 },
  { id: "preset:ideation-8", label: "2.5D Option Compass", tag: "ideation", style: "isometric", src: ideation08 },
  { id: "preset:ideation-9", label: "2.5D Experiment Blueprint", tag: "ideation", style: "isometric", src: ideation09 },
  { id: "preset:ideation-10", label: "2.5D Concept Evolution", tag: "ideation", style: "isometric", src: ideation10 },

  // Simulation (10)
  { id: "preset:computation", label: "Matrix Solver & Waves", tag: "computation", style: "diagram", src: computation01 },
  { id: "preset:computation-2", label: "FEA Stress Mesh", tag: "computation", style: "diagram", src: computation02 },
  { id: "preset:computation-3", label: "CFD Streamline Field", tag: "computation", style: "diagram", src: computation03 },
  { id: "preset:computation-4", label: "Phase-Space Trajectory", tag: "computation", style: "diagram", src: computation04 },
  { id: "preset:computation-5", label: "Tensor & Neural Graph", tag: "computation", style: "diagram", src: computation05 },
  { id: "preset:computation-6", label: "2.5D Field Simulation", tag: "computation", style: "isometric", src: computation06 },
  { id: "preset:computation-7", label: "2.5D Multiphysics Stack", tag: "computation", style: "isometric", src: computation07 },
  { id: "preset:computation-8", label: "2.5D Molecular Lattice", tag: "computation", style: "isometric", src: computation08 },
  { id: "preset:computation-9", label: "2.5D Compute-Power Grid", tag: "computation", style: "isometric", src: computation09 },
  { id: "preset:computation-10", label: "2.5D HPC Solver Panel", tag: "computation", style: "isometric", src: computation10 },
];

const PRESET_MAP = new Map(CASE_COVER_PRESETS.map((preset) => [preset.id, preset.src]));
const PRESETS_BY_TAG = new Map<CaseCoverTagId, CaseCoverPreset[]>(
  CASE_COVER_TAGS.map((tag) => [tag.id, CASE_COVER_PRESETS.filter((preset) => preset.tag === tag.id)]),
);

function fnv1aHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function inferCaseCoverTag(item: { category?: string; title?: string }): CaseCoverTagId | null {
  const source = `${item.category ?? ""} ${item.title ?? ""}`;
  if (/\u7efc\u8ff0|\u6587\u732e|survey|review/i.test(source)) return "review";
  if (/\u6784\u601d|idea|\u5047\u8bbe|\u7075\u611f|\u63a2\u7d22|proposal|ideation/i.test(source)) return "ideation";
  if (/\u6570\u636e|\u7edf\u8ba1|\u9884\u6d4b|\u56de\u5f52|\u5b9e\u8bc1|\u5206\u6790|analysis|forecast/i.test(source)) return "analysis";
  if (/\u4eff\u771f|\u8ba1\u7b97|\u7b97\u6cd5|\u67b6\u6784|\u6a21\u578b|\u6570\u503c|simulation|compute/i.test(source)) return "computation";
  if (/\u590d\u73b0|reproduction/i.test(source)) return "reproduction";
  if (/\u5b9e\u9a8c|\u6d4b\u8bd5|\u5b9e\u8df5|benchmark|experiment/i.test(source)) return "experiment";
  return null;
}

export function pickAutoCaseCover(item: { id?: string; category?: string; title?: string }, index: number): string {
  const key = item.id?.trim() || item.title?.trim() || "";
  const seed = key ? fnv1aHash(key) : Math.abs(index);
  const tag = inferCaseCoverTag(item);
  const pool = (tag ? PRESETS_BY_TAG.get(tag) : undefined) ?? CASE_COVER_PRESETS;
  return pool[seed % pool.length].src;
}

export function resolveCaseCoverSrc(
  base: string,
  item: { id: string; cover?: string | null; category?: string; title?: string },
  index: number,
  admin = false,
): string {
  const cover = item.cover?.trim();
  if (cover && PRESET_MAP.has(cover)) {
    return PRESET_MAP.get(cover)!;
  }
  if (cover?.startsWith("asset:") && base) {
    const assetName = cover.slice("asset:".length);
    const trimmed = base.replace(/\/$/, "");
    const prefix = trimmed.endsWith("/api/platform-gateway") ? trimmed : `${trimmed}/api/platform`;
    return `${prefix}/${admin ? "admin/cases" : "cases"}/${encodeURIComponent(item.id)}/assets?name=${encodeURIComponent(assetName)}`;
  }
  return pickAutoCaseCover(item, index);
}
