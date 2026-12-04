import type { WorkflowAgent } from "./model";

/** 专家在 Agents 页与编排节点库里的展示字段：全部由现有名称和能力说明推出来，后端不加字段。
 *
 * 内置专家的名称形如「科研资产审计专家 - 阿简」：角色名加昵称；
 * 能力说明的第一句写明所属专家组（「你是 AI for Science 科研专家团规划专家组的科研资产审计专家。」），
 * 第二句以「负责」开头，是给用户看的一句话职责。自定义专家没有这套约定，名称和能力说明原样使用。 */

export interface AgentDisplay {
  /** 角色名或自定义 Agent 的名称。 */
  title: string;
  /** 内置专家的昵称，如「阿简」；自定义专家没有。 */
  nickname: string | null;
  /** 所属专家组，如「规划专家组」；自定义专家没有。 */
  group: string | null;
  /** 一句话职责。 */
  summary: string;
  /** 完整说明：能力说明去掉开头「你是…专家组的…专家。」这句给模型看的身份设定。 */
  brief: string;
}

const NICKNAME = /^(.+?)\s+[-–—]\s+(.+)$/;
const IDENTITY = /^你是[^。]*。/;

type DisplaySource = Pick<WorkflowAgent, "name" | "description" | "builtIn">;

export function agentDisplay(agent: DisplaySource): AgentDisplay {
  const name = agent.name.trim();
  const brief = agent.description.trim().replace(IDENTITY, "").trim();
  if (!agent.builtIn) return { title: name, nickname: null, group: null, summary: agent.description.trim(), brief };
  const named = NICKNAME.exec(name);
  const sentences = agent.description.split("。").map((sentence) => sentence.trim()).filter(Boolean);
  const duty = sentences.find((sentence) => sentence.startsWith("负责"));
  return {
    title: named ? named[1].trim() : name,
    nickname: named ? named[2].trim() : null,
    group: /科研专家团(.+?专家组)的/.exec(agent.description)?.[1] ?? null,
    summary: (duty ? duty.slice(2) : sentences.find((sentence) => !sentence.startsWith("你是")) ?? agent.description).trim(),
    brief: brief || agent.description.trim(),
  };
}

/** 专家组按研究流程排：先规划，再文献与方法，然后实验、写作，最后审查；没列到的新组排在后面。 */
const GROUP_ORDER = ["规划", "文献", "方法", "实验", "写作", "审查"];

/** 专家组在流程里的先后，用于排序；没有分组的排在最后。 */
export function expertGroupRank(group: string | null): number {
  if (!group) return GROUP_ORDER.length;
  const index = GROUP_ORDER.findIndex((prefix) => group.startsWith(prefix));
  return index === -1 ? GROUP_ORDER.length : index;
}

/** 当前专家列表里出现过的专家组，按流程顺序排。 */
export function agentGroups(agents: DisplaySource[]): string[] {
  const groups = new Set(agents.map((agent) => agentDisplay(agent).group).filter((group): group is string => group !== null));
  return [...groups].sort((left, right) => expertGroupRank(left) - expertGroupRank(right) || left.localeCompare(right, "zh-CN"));
}

/** 来源标签：内置专家随产品发布，自定义 Agent 由用户新建。
 *
 * 专家团有几十位内置专家，和自建的混在一屏里很难找；来源单独做成标签页，
 * 内置页里再按专家组细分，自定义页只放自己的，两边都不用翻别人的。 */
export type AgentSourceFilter = "all" | "builtin" | "custom";

export const AGENT_SOURCE_FILTERS: { value: AgentSourceFilter; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "builtin", label: "内置" },
  { value: "custom", label: "自定义" },
];

export function agentMatchesSource(agent: Pick<WorkflowAgent, "builtIn">, source: AgentSourceFilter): boolean {
  return source === "all" || agent.builtIn === (source === "builtin");
}

/** 专家组筛选项：只列内置专家的组；自定义 Agent 由来源标签分流。 */
export function agentFilters(agents: WorkflowAgent[]): { value: string; label: string }[] {
  return [
    { value: "all", label: "全部" },
    ...agentGroups(agents).map((group) => ({ value: group, label: group.replace(/专家组$/, "") })),
  ];
}

export function agentMatchesFilter(agent: WorkflowAgent, filter: string): boolean {
  if (filter === "all") return true;
  return agent.builtIn && agentDisplay(agent).group === filter;
}

/** 搜索按名称、昵称、专家组和能力说明匹配，不区分大小写。 */
export function agentMatchesQuery(agent: WorkflowAgent, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const info = agentDisplay(agent);
  return [info.title, info.nickname ?? "", info.group ?? "", info.summary, agent.description].some((text) => text.toLowerCase().includes(needle));
}
