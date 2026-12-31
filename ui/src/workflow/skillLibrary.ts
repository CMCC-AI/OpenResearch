import { m } from "../paraglide/messages.js";
import { getLocale } from "../paraglide/runtime.js";
import type { WorkflowLibrarySkill } from "./model";

interface BuiltinSkillLabel {
  title: string;
  summary: string;
}

const BUILTIN_LABELS: Record<string, BuiltinSkillLabel> = {
  "orx-research-team": { get title() { return m.wf_skill_rt_title(); }, get summary() { return m.wf_skill_rt_sum(); } },
  "orx-experiment-tree": { get title() { return m.wf_skill_et_title(); }, get summary() { return m.wf_skill_et_sum(); } },
  "orx-git": { get title() { return m.wf_skill_git_title(); }, get summary() { return m.wf_skill_git_sum(); } },
  "orx-agent-delegation": { get title() { return m.wf_skill_del_title(); }, get summary() { return m.wf_skill_del_sum(); } },
  "orx-compute": { get title() { return m.wf_skill_comp_title(); }, get summary() { return m.wf_skill_comp_sum(); } },
  "orx-instances": { get title() { return m.wf_skill_inst_title(); }, get summary() { return m.wf_skill_inst_sum(); } },
  "orx-logs": { get title() { return m.wf_skill_logs_title(); }, get summary() { return m.wf_skill_logs_sum(); } },
  "orx-results": { get title() { return m.wf_skill_res_title(); }, get summary() { return m.wf_skill_res_sum(); } },
  "orx-reports": { get title() { return m.wf_skill_rep_title(); }, get summary() { return m.wf_skill_rep_sum(); } },
  "orx-figures": { get title() { return m.wf_skill_fig_title(); }, get summary() { return m.wf_skill_fig_sum(); } },
  "orx-paper": { get title() { return m.wf_skill_pap_title(); }, get summary() { return m.wf_skill_pap_sum(); } },
  "orx-customize": { get title() { return m.wf_skill_cust_title(); }, get summary() { return m.wf_skill_cust_sum(); } },
  "orx-skill-creator": { get title() { return m.wf_skill_cre_title(); }, get summary() { return m.wf_skill_cre_sum(); } },
  "orx-lit-review": { get title() { return m.wf_skill_lit_title(); }, get summary() { return m.wf_skill_lit_sum(); } },
  "orx-feedback": { get title() { return m.wf_skill_fb_title(); }, get summary() { return m.wf_skill_fb_sum(); } },
};

export function builtinSkillLabel(name: string, description?: string | null): BuiltinSkillLabel {
  const label = BUILTIN_LABELS[name];
  if (label) return label;
  return { title: name, summary: description?.trim() || m.wf_skill_builtin_fallback() };
}

export type SkillSourceFilter = "all" | "mine" | "builtin";

export const SOURCE_FILTERS: { value: SkillSourceFilter; label: string }[] = [
  { value: "all", get label() { return m.wf_skill_src_all(); } },
  { value: "mine", get label() { return m.wf_skill_src_mine(); } },
  { value: "builtin", get label() { return m.wf_skill_src_builtin(); } },
];

export function skillTitle(skill: Pick<WorkflowLibrarySkill, "name" | "source" | "description">): string {
  return skill.source === "builtin" ? builtinSkillLabel(skill.name, skill.description).title : skill.name;
}

export function skillSummary(
  skill: Pick<WorkflowLibrarySkill, "name" | "source" | "description" | "origin">,
): string {
  if (skill.source === "builtin") return builtinSkillLabel(skill.name, skill.description).summary;
  const described = skill.description?.trim();
  if (described) return described;
  return skill.origin ? m.wf_skill_mirror_from({ origin: skill.origin }) : m.wf_skill_no_desc();
}

export function skillMatchesQuery(
  skill: Pick<WorkflowLibrarySkill, "name" | "source" | "description" | "origin">,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  return [skill.name, skillTitle(skill), skillSummary(skill)].some((value) =>
    value.toLowerCase().includes(needle),
  );
}

export function skillMatchesFilter(skill: WorkflowLibrarySkill, filter: SkillSourceFilter): boolean {
  if (filter === "all") return true;
  return filter === "mine" ? skill.source === "user" : skill.source === "builtin";
}

export type SkillUsage =
  | { kind: "builtin" }
  | { kind: "legacy" }
  | { kind: "bound"; projects: number; agents: number }
  | { kind: "on-demand" };

export function skillUsage(
  skill: Pick<WorkflowLibrarySkill, "source" | "legacyGlobal" | "boundProjects" | "boundAgents">,
): SkillUsage {
  if (skill.source === "builtin") return { kind: "builtin" };
  if (skill.legacyGlobal) return { kind: "legacy" };
  const projects = skill.boundProjects?.length ?? 0;
  const agents = skill.boundAgents?.length ?? 0;
  if (projects + agents > 0) return { kind: "bound", projects, agents };
  return { kind: "on-demand" };
}

export function skillScopeSummary(name: string, usage: SkillUsage): string {
  switch (usage.kind) {
    case "builtin":
      return m.wf_skill_scope_builtin();
    case "legacy":
      return m.wf_skill_scope_legacy();
    case "bound": {
      const parts: (string | null)[] = [
        usage.projects > 0 ? m.wf_skill_scope_proj({ count: usage.projects }) : null,
        usage.agents > 0 ? m.wf_skill_scope_agent({ count: usage.agents }) : null,
      ];
      const sep = getLocale() === "en" ? ", " : "\u3001";
      return m.wf_skill_scope_bound({ parts: parts.filter((part): part is string => part !== null).join(sep) });
    }
    default:
      return m.wf_skill_scope_unbound({ name });
  }
}
