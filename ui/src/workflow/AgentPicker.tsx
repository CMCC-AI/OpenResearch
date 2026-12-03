import { useMemo, useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "../components/ui";
import { AgentCard, AgentGroupTabs, AgentSearchField, AgentSections, AgentSourceTabs, agentSourceCounts } from "./agentBrowse";
import { agentDisplay, agentFilters, agentMatchesFilter, agentMatchesQuery, agentMatchesSource, type AgentSourceFilter } from "./agentDisplay";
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

/** 添加专家：与 Agents 页同一套浏览骨架——来源标签、搜索、专家组筛选、无边框专家卡片、分区标题，
 * 只是卡片点一下改为勾选，行尾圆形勾选表达选中。已加入当前工作流的专家标「已加入」并禁用。 */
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
  // 筛选的组里最后一个专家被删掉后，选项随之消失：这时回到「全部」，不留一个点不到的筛选。
  const activeFilter = filters.some((option) => option.value === filter) ? filter : "all";
  const sourceCounts = useMemo(() => agentSourceCounts(agents), [agents]);
  const visible = agents.filter((agent) => agentMatchesSource(agent, source)
    && agentMatchesFilter(agent, source === "builtin" ? activeFilter : "all")
    && agentMatchesQuery(agent, query));
  const selectable = visible.filter((agent) => !existing.has(agent.id));
  const allSelected = selectable.length > 0 && selectable.every((agent) => selected.has(agent.id));

  function toggle(id: string) {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAll() {
    setSelected((current) => toggleSelectAll(current, selectable.map((agent) => agent.id)));
  }

  return <section className="min-h-0 flex-1 overflow-y-auto p-5" aria-label="添加专家">
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5">
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="m-0 text-lg font-normal">添加专家</h2>
            <p className="mb-0 mt-1 text-sm leading-relaxed text-subtext">从 Agents 中选择现有专家，加入当前工作流的专家栏；不会在这里创建新 Agent。</p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button variant="ghost" onClick={onBack}>返回工作流</Button>
            <Button variant="primary" disabled={selected.size === 0} onClick={() => onAdd([...selected])}><Plus size={15} />{selected.size ? `添加 ${selected.size} 位专家` : "添加专家"}</Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <AgentSourceTabs value={source} counts={sourceCounts} onChange={setSource} />
          <AgentSearchField value={query} onChange={setQuery} label="搜索现有专家" />
        </div>
        {source === "builtin" && filters.length > 1 && <AgentGroupTabs options={filters} value={activeFilter} onChange={setFilter} />}
        {visible.length > 0 && <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-subtext">当前结果可添加 {selectable.length} 位{selected.size > 0 && ` · 已选 ${selected.size} 位`}</span>
          <Button size="small" variant="ghost" disabled={selectable.length === 0} aria-pressed={allSelected} onClick={toggleAll}>{allSelected ? "取消全选" : "全选"}</Button>
        </div>}
      </header>
      {visible.length === 0
        ? <p className="m-0 text-sm text-subtext">{source === "custom" ? "还没有自定义 Agent；先到 Agents 页新建，再回来加入工作流。" : "没有匹配的专家，换个关键词或切回「全部」。"}</p>
        : <AgentSections
          agents={visible}
          activeFilter={activeFilter}
          render={(agent) => {
            const added = existing.has(agent.id);
            return <AgentCard
              key={agent.id}
              agent={agent}
              info={agentDisplay(agent)}
              checked={added || selected.has(agent.id)}
              added={added}
              onClick={() => toggle(agent.id)}
            />;
          }}
        />}
    </div>
  </section>;
}
