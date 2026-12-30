import { useMemo, useState } from "react";
import { Plus } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { Button } from "../components/ui";
import { AgentCard, AgentGroupTabs, AgentSearchField, AgentSections, AgentSourceTabs, agentSourceCounts } from "./agentBrowse";
import { agentDisplay, agentFilters, agentMatchesFilter, agentMatchesQuery, agentMatchesSource, type AgentSourceFilter } from "./agentDisplay";
import type { WorkflowAgent } from "./model";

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
  const [source, setSource] = useState<AgentSourceFilter>("all");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const existing = useMemo(() => new Set(existingAgentIds), [existingAgentIds]);
  const filters = useMemo(() => agentFilters(agents), [agents]);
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

  return <section className="min-h-0 flex-1 overflow-y-auto p-5" aria-label={m.wf_ap_title()}>
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-5">
      <header className="flex flex-col gap-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="m-0 text-lg font-normal">{m.wf_ap_title()}</h2>
            <p className="mb-0 mt-1 text-sm leading-relaxed text-subtext">{m.wf_ap_desc()}</p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <Button variant="ghost" onClick={onBack}>{m.wf_ap_back()}</Button>
            <Button variant="primary" disabled={selected.size === 0} onClick={() => onAdd([...selected])}><Plus size={15} />{selected.size ? m.wf_ap_add_count({ count: selected.size }) : m.wf_ap_title()}</Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <AgentSourceTabs value={source} counts={sourceCounts} onChange={setSource} />
          <AgentSearchField value={query} onChange={setQuery} label={m.wf_ap_search_aria()} />
        </div>
        {source === "builtin" && filters.length > 1 && <AgentGroupTabs options={filters} value={activeFilter} onChange={setFilter} />}
        {visible.length > 0 && <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-subtext">{m.wf_ap_available_count({ count: selectable.length })}{selected.size > 0 && m.wf_ap_selected_suffix({ count: selected.size })}</span>
          <Button size="small" variant="ghost" disabled={selectable.length === 0} aria-pressed={allSelected} onClick={toggleAll}>{allSelected ? m.wf_ap_clear_all() : m.wf_ap_select_all()}</Button>
        </div>}
      </header>
      {visible.length === 0
        ? <p className="m-0 text-sm text-subtext">{source === "custom" ? m.wf_ap_empty_custom() : m.wf_ap_empty_match()}</p>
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
