import { m } from "../paraglide/messages.js";
import { getLocale } from "../paraglide/runtime.js";
import type { WorkflowAgent } from "./model";

export interface AgentDisplay {
  title: string;
  nickname: string | null;
  group: string | null;
  summary: string;
  brief: string;
}

const NICKNAME = /^(.+?)\s+[-–—]\s+(.+)$/;
const IDENTITY_ZH = /^\u4f60\u662f[^\u3002]*\u3002/;
const IDENTITY_EN = /^You are [^.]*\.\s*/i;
const GROUP_ZH = /\u79d1\u7814\u4e13\u5bb6\u56e2(.+?\u4e13\u5bb6\u7ec4)\u7684/;
const GROUP_EN = /in the (.+? Group) of the AI for Science Research Team/i;
const DUTY_PREFIX_ZH = "\u8d1f\u8d23"; // i18n-legacy-cjk
const YOU_ARE_PREFIX_ZH = "\u4f60\u662f"; // i18n-legacy-cjk

type DisplaySource = Pick<WorkflowAgent, "name" | "description" | "builtIn">;

export function agentDisplay(agent: DisplaySource): AgentDisplay {
  const name = agent.name.trim();
  const description = agent.description.trim();
  const brief = description.replace(IDENTITY_ZH, "").replace(IDENTITY_EN, "").trim();
  if (!agent.builtIn) return { title: name, nickname: null, group: null, summary: description, brief };
  const named = NICKNAME.exec(name);
  const zhGroup = GROUP_ZH.exec(description)?.[1] ?? null;
  const enGroup = GROUP_EN.exec(description)?.[1] ?? null;
  if (enGroup || IDENTITY_EN.test(description)) {
    const sentences = description.split(/(?<=[.!?])\s+/).map((sentence) => sentence.trim()).filter(Boolean);
    const duty = sentences.find((sentence) => /^Responsible for\b/i.test(sentence));
    const summary = (duty ? duty.replace(/^Responsible for\s+/i, "") : sentences.find((sentence) => !/^You are\b/i.test(sentence)) ?? description)
      .replace(/\.$/, "")
      .trim();
    return {
      title: named ? named[1].trim() : name,
      nickname: named ? named[2].trim() : null,
      group: enGroup,
      summary,
      brief: brief || description,
    };
  }
  const sentences = description.split("\u3002").map((sentence) => sentence.trim()).filter(Boolean);
  const duty = sentences.find((sentence) => sentence.startsWith(DUTY_PREFIX_ZH));
  return {
    title: named ? named[1].trim() : name,
    nickname: named ? named[2].trim() : null,
    group: zhGroup,
    summary: (duty ? duty.slice(DUTY_PREFIX_ZH.length) : sentences.find((sentence) => !sentence.startsWith(YOU_ARE_PREFIX_ZH)) ?? description).trim(),
    brief: brief || description,
  };
}

const GROUP_ORDER: readonly (readonly string[])[] = [
  ["\u89c4\u5212", "planning"], // i18n-legacy-cjk
  ["\u6587\u732e", "literature"], // i18n-legacy-cjk
  ["\u65b9\u6cd5", "methodology", "method"], // i18n-legacy-cjk
  ["\u5b9e\u9a8c", "experiment"], // i18n-legacy-cjk
  ["\u5199\u4f5c", "writing"], // i18n-legacy-cjk
  ["\u5ba1\u67e5", "review"], // i18n-legacy-cjk
];

export function expertGroupRank(group: string | null): number {
  if (!group) return GROUP_ORDER.length;
  const lower = group.toLowerCase();
  const index = GROUP_ORDER.findIndex((prefixes) => prefixes.some((prefix) => group.startsWith(prefix) || lower.startsWith(prefix)));
  return index === -1 ? GROUP_ORDER.length : index;
}

export function agentGroups(agents: DisplaySource[]): string[] {
  const groups = new Set(agents.map((agent) => agentDisplay(agent).group).filter((group): group is string => group !== null));
  const locale = getLocale();
  return [...groups].sort((left, right) => expertGroupRank(left) - expertGroupRank(right) || left.localeCompare(right, locale));
}

export type AgentSourceFilter = "all" | "builtin" | "custom";

export const AGENT_SOURCE_FILTERS: { value: AgentSourceFilter; label: string }[] = [
  { value: "all", get label() { return m.wf_agent_filter_all(); } },
  { value: "builtin", get label() { return m.wf_agent_filter_builtin(); } },
  { value: "custom", get label() { return m.wf_agent_filter_custom(); } },
];

export function agentMatchesSource(agent: Pick<WorkflowAgent, "builtIn">, source: AgentSourceFilter): boolean {
  return source === "all" || agent.builtIn === (source === "builtin");
}

export function agentFilters(agents: WorkflowAgent[]): { value: string; label: string }[] {
  return [
    { value: "all", label: m.wf_agent_filter_all() },
    ...agentGroups(agents).map((group) => ({ value: group, label: group.replace(/\u4e13\u5bb6\u7ec4$/, "").replace(/\s+Group$/i, "") })),
  ];
}

export function agentMatchesFilter(agent: WorkflowAgent, filter: string): boolean {
  if (filter === "all") return true;
  return agent.builtIn && agentDisplay(agent).group === filter;
}

export function agentMatchesQuery(agent: WorkflowAgent, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const info = agentDisplay(agent);
  return [info.title, info.nickname ?? "", info.group ?? "", info.summary, agent.description].some((text) => text.toLowerCase().includes(needle));
}
