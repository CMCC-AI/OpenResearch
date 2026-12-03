import { useMemo, useState } from "react";
import { ArrowLeft, Bot, Check, Plus, Search } from "lucide-react";
import { Button, Input } from "../components/ui";
import { agentAvatarSrc } from "./agentAvatar";
import { AGENT_SOURCE_FILTERS, agentDisplay, agentFilters, agentMatchesFilter, agentMatchesQuery, agentMatchesSource, expertGroupRank, type AgentSourceFilter } from "./agentDisplay";
import type { WorkflowAgent } from "./model";

/** 全选/取消全选只作用于当前可见项；其他筛选条件下已勾选的专家保持原样。 */
export function toggleSelectAll(selected: Set<string>, selectableIds: string[]): Set<string> {
  const next = new Set(selected);
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => next.has(id));
  for (const id of selectableIds) {
    if (allSelected) next.delete(id);
    else next.add(id);
  }
  return next;
}

export function AgentPicker({ agents, existingAgentIds, onAdd, onBack }: {
  agents: WorkflowAgent[];
  existingAgentIds: string[];
  onAdd: (agentIds: string[]) => void;
  onBack: () => void;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  // 与 Agents 页同一套来源标签：几十位内置专家里找自己新建的那位，不用翻页。
  const [source, setSource] = useState<AgentSourceFilter>("all");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const existing = useMemo(() => new Set(existingAgentIds), [existingAgentIds]);
  const filters = useMemo(() => agentFilters(agents), [agents]);
  const activeFilter = filters.some((option) => option.value === filter) ? filter : "all";
  const sourceCounts = useMemo(() => {
    const builtin = agents.filter((agent) => agent.builtIn).length;
    return { all: agents.length, builtin, custom: agents.length - builtin } as Record<AgentSourceFilter, number>;
  }, [agents]);
  const visible = agents
    .filter((agent) => agentMatchesSource(agent, source)
      && agentMatchesFilter(agent, source === "builtin" ? activeFilter : "all")
      && agentMatchesQuery(agent, query))
    .sort((left, right) => expertGroupRank(agentDisplay(left).group) - expertGroupRank(agentDisplay(right).group));
  const selectable = visible.filter((agent) => !existing.has(agent.id));
  const allSelected = selectable.length > 0 && selectable.every((agent) => selected.has(agent.id));

  function toggle(id: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function toggleAll() {
    setSelected((current) => toggleSelectAll(current, selectable.map((agent) => agent.id)));
  }

  return <section className="min-h-0 flex-1 overflow-y-auto p-5" aria-label="添加专家">
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5">
      <header className="flex flex-col gap-3">
        <Button variant="ghost" className="self-start" onClick={onBack}><ArrowLeft size={14} />返回工作流</Button>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="m-0 text-lg font-normal">添加专家</h2>
            <p className="mb-0 mt-1 text-sm leading-relaxed text-subtext">从 Agents 中选择现有专家，加入当前工作流的专家栏；不会在这里创建新 Agent。</p>
          </div>
          <Button variant="primary" disabled={selected.size === 0} onClick={() => onAdd([...selected])}><Plus size={15} />{selected.size ? `添加 ${selected.size} 位专家` : "添加专家"}</Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div role="group" aria-label="按来源筛选" className="inline-flex flex-none items-center gap-1 rounded-lg border border-border bg-surface p-0.5">
            {AGENT_SOURCE_FILTERS.map((option) => {
              const active = source === option.value;
              return <Button key={option.value} size="small" variant={active ? "primary" : "ghost"} active={active} aria-pressed={active} onClick={() => setSource(option.value)}>
                {option.label}
                <span className={`text-xs ${active ? "opacity-75" : "text-muted"}`}>{sourceCounts[option.value]}</span>
              </Button>;
            })}
          </div>
          <label className="relative min-w-0 flex-1 sm:max-w-xs">
            <Search size={14} aria-hidden="true" className="pointer-events-none absolute start-2.5 top-1/2 -translate-y-1/2 text-subtext" />
            <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索名称、昵称或职责" aria-label="搜索现有专家" className="ps-8" />
          </label>
        </div>
        {source === "builtin" && filters.length > 1 && <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-subtext">专家组</span>
          <div role="group" aria-label="按专家组筛选" className="flex flex-wrap items-center gap-1">
            {filters.map((option) => <Button key={option.value} size="small" variant="ghost" active={activeFilter === option.value} aria-pressed={activeFilter === option.value} onClick={() => setFilter(option.value)}>{option.label}</Button>)}
          </div>
        </div>}
        {visible.length > 0 && <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-subtext">当前结果可添加 {selectable.length} 位{selected.size > 0 && ` · 已选 ${selected.size} 位`}</span>
          <Button size="small" variant="ghost" disabled={selectable.length === 0} aria-pressed={allSelected} onClick={toggleAll}>{allSelected ? "取消全选" : "全选"}</Button>
        </div>}
      </header>
      {visible.length === 0 ? <p className="m-0 text-sm text-subtext">{source === "custom" ? "还没有自定义 Agent；先到 Agents 页新建，再回来加入工作流。" : "没有匹配的专家，换个关键词或切回「全部」。"}</p> : <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {visible.map((agent) => {
          const info = agentDisplay(agent);
          const avatar = agentAvatarSrc(agent.id, agent.icon);
          const added = existing.has(agent.id);
          const checked = added || selected.has(agent.id);
          return <label key={agent.id} className={`flex min-w-0 items-start gap-3 rounded-lg border p-3 text-sm transition-colors ${checked ? "border-primary bg-primary/5" : "border-border bg-background hover:border-subtext"} ${added ? "cursor-default opacity-65" : "cursor-pointer"}`}>
            <input type="checkbox" className="mt-1" checked={checked} disabled={added} aria-label={`选择专家 ${agent.name}`} onChange={(event) => toggle(agent.id, event.target.checked)} />
            {avatar ? <img src={avatar} alt="" className="size-10 shrink-0 rounded-full object-cover" /> : <Bot size={20} className="mt-1 shrink-0 text-subtext" aria-hidden="true" />}
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 items-baseline gap-1.5">
                <strong className="min-w-0 truncate font-normal text-text">{info.title}</strong>
                {info.nickname && <span className="shrink-0 text-xs text-subtext">{info.nickname}</span>}
              </span>
              <span className="mt-1 line-clamp-2 block text-xs leading-5 text-subtext">{info.summary || "按你的设定完成科研任务"}</span>
              <span className="mt-2 flex items-center gap-1 text-xs text-subtext">{added ? <><Check size={12} className="text-primary" />已加入</> : (info.group ?? "自定义")}</span>
            </span>
          </label>;
        })}
      </div>}
    </div>
  </section>;
}
