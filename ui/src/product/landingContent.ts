import { m } from "../paraglide/messages.js";

export interface LandingStage {
  id: string;
  label: string;
  en: string;
  subtitle: string;
  title: string;
  description: string;
  color: string;
  tags: string[];
  outcome: string;
  detail: string;
}

export interface LandingMechanism {
  label: string;
  subtitle: string;
  icon: string;
}

export interface LandingInsightTopic {
  id: string;
  label: string;
  share: number;
  humanBaseline: number;
  note: string;
}

export interface LandingTrinityItem {
  name: string;
  en: string;
  headline: string;
  text: string;
  tags: string[];
  icon: string;
}

export interface LandingContent {
  stages: LandingStage[];
  mechanisms: LandingMechanism[];
  anthropicInsights: {
    topics: LandingInsightTopic[];
    footnote: string;
  };
  trinity: LandingTrinityItem[];
  prompts: [string, string][];
}

const splitTags = (raw: string) => raw.split("|").map((s) => s.trim()).filter(Boolean);

export function getLandingContent(): LandingContent {
  return {
    stages: [
      {
        id: "discover",
        label: m.lp_stage_discover_label(),
        en: "DISCOVER",
        subtitle: m.lp_stage_discover_subtitle(),
        title: m.lp_stage_discover_title(),
        description: m.lp_stage_discover_desc(),
        color: "blue",
        tags: splitTags(m.lp_stage_discover_tags()),
        outcome: m.lp_stage_discover_outcome(),
        detail: m.lp_stage_discover_detail(),
      },
      {
        id: "define",
        label: m.lp_stage_define_label(),
        en: "DEFINE",
        subtitle: m.lp_stage_define_subtitle(),
        title: m.lp_stage_define_title(),
        description: m.lp_stage_define_desc(),
        color: "mint",
        tags: splitTags(m.lp_stage_define_tags()),
        outcome: m.lp_stage_define_outcome(),
        detail: m.lp_stage_define_detail(),
      },
      {
        id: "design",
        label: m.lp_stage_design_label(),
        en: "DESIGN",
        subtitle: m.lp_stage_design_subtitle(),
        title: m.lp_stage_design_title(),
        description: m.lp_stage_design_desc(),
        color: "lavender",
        tags: splitTags(m.lp_stage_design_tags()),
        outcome: m.lp_stage_design_outcome(),
        detail: m.lp_stage_design_detail(),
      },
      {
        id: "experiment",
        label: m.lp_stage_experiment_label(),
        en: "EXPERIMENT",
        subtitle: m.lp_stage_experiment_subtitle(),
        title: m.lp_stage_experiment_title(),
        description: m.lp_stage_experiment_desc(),
        color: "peach",
        tags: splitTags(m.lp_stage_experiment_tags()),
        outcome: m.lp_stage_experiment_outcome(),
        detail: m.lp_stage_experiment_detail(),
      },
      {
        id: "express",
        label: m.lp_stage_express_label(),
        en: "EXPRESS",
        subtitle: m.lp_stage_express_subtitle(),
        title: m.lp_stage_express_title(),
        description: m.lp_stage_express_desc(),
        color: "ice",
        tags: splitTags(m.lp_stage_express_tags()),
        outcome: m.lp_stage_express_outcome(),
        detail: m.lp_stage_express_detail(),
      },
    ],
    mechanisms: [
      { label: m.lp_mech_harness_label(), subtitle: m.lp_mech_harness_sub(), icon: "branch" },
      { label: m.lp_mech_rsi_label(), subtitle: m.lp_mech_rsi_sub(), icon: "cycle" },
      { label: m.lp_mech_collab_label(), subtitle: m.lp_mech_collab_sub(), icon: "users" },
      { label: m.lp_mech_trust_label(), subtitle: m.lp_mech_trust_sub(), icon: "shield" },
    ],
    anthropicInsights: {
      topics: [
        { id: "analysis", label: m.lp_insight_analysis_label(), share: 33.7, humanBaseline: 27.6, note: m.lp_insight_analysis_note() },
        { id: "writing", label: m.lp_insight_writing_label(), share: 32.0, humanBaseline: 16.0, note: m.lp_insight_writing_note() },
        { id: "gathering", label: m.lp_insight_gathering_label(), share: 11.5, humanBaseline: 28.6, note: m.lp_insight_gathering_note() },
        { id: "ideation", label: m.lp_insight_ideation_label(), share: 4.2, humanBaseline: 7.1, note: m.lp_insight_ideation_note() },
      ],
      footnote: m.lp_insight_footnote(),
    },
    trinity: [
      {
        name: m.lp_trinity_research_name(),
        en: "RESEARCH",
        headline: m.lp_trinity_research_headline(),
        text: m.lp_trinity_research_text(),
        tags: splitTags(m.lp_trinity_research_tags()),
        icon: "tools",
      },
      {
        name: m.lp_trinity_compute_name(),
        en: "COMPUTE",
        headline: m.lp_trinity_compute_headline(),
        text: m.lp_trinity_compute_text(),
        tags: splitTags(m.lp_trinity_compute_tags()),
        icon: "compute",
      },
      {
        name: m.lp_trinity_data_name(),
        en: "DATA",
        headline: m.lp_trinity_data_headline(),
        text: m.lp_trinity_data_text(),
        tags: splitTags(m.lp_trinity_data_tags()),
        icon: "data",
      },
    ],
    prompts: [
      [m.lp_prompt_0_title(), m.lp_prompt_0_body()],
      [m.lp_prompt_1_title(), m.lp_prompt_1_body()],
      [m.lp_prompt_2_title(), m.lp_prompt_2_body()],
      [m.lp_prompt_3_title(), m.lp_prompt_3_body()],
      [m.lp_prompt_4_title(), m.lp_prompt_4_body()],
      [m.lp_prompt_5_title(), m.lp_prompt_5_body()],
      [m.lp_prompt_6_title(), m.lp_prompt_6_body()],
      [m.lp_prompt_7_title(), m.lp_prompt_7_body()],
      [m.lp_prompt_8_title(), m.lp_prompt_8_body()],
      [m.lp_prompt_9_title(), m.lp_prompt_9_body()],
      [m.lp_prompt_10_title(), m.lp_prompt_10_body()],
      [m.lp_prompt_11_title(), m.lp_prompt_11_body()],
      [m.lp_prompt_12_title(), m.lp_prompt_12_body()],
      [m.lp_prompt_13_title(), m.lp_prompt_13_body()],
      [m.lp_prompt_14_title(), m.lp_prompt_14_body()],
      [m.lp_prompt_15_title(), m.lp_prompt_15_body()],
      [m.lp_prompt_16_title(), m.lp_prompt_16_body()],
      [m.lp_prompt_17_title(), m.lp_prompt_17_body()],
      [m.lp_prompt_18_title(), m.lp_prompt_18_body()],
      [m.lp_prompt_19_title(), m.lp_prompt_19_body()],
      [m.lp_prompt_20_title(), m.lp_prompt_20_body()],
      [m.lp_prompt_21_title(), m.lp_prompt_21_body()],
      [m.lp_prompt_22_title(), m.lp_prompt_22_body()],
      [m.lp_prompt_23_title(), m.lp_prompt_23_body()],
    ],
  };
}
