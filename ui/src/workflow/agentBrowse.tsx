import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Bot, Check, Search, X } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { Badge, Button, IconButton, Input } from "../components/ui";
import { useDialogFocus } from "../components/useDialogFocus";
import { agentAvatarSrc } from "./agentAvatar";
import { AGENT_SOURCE_FILTERS, agentDisplay, expertGroupRank, type AgentDisplay, type AgentSourceFilter } from "./agentDisplay";
import type { WorkflowAgent } from "./model";

export const AGENT_CARD_GRID = "grid gap-x-5 gap-y-2.5 sm:grid-cols-2 xl:grid-cols-3";

export function AgentAvatar({ agent, size }: { agent: Pick<WorkflowAgent, "id" | "icon">; size: "card" | "detail" }) {
  return <AvatarImage key={`${agent.id}:${agent.icon ?? ""}`} src={agentAvatarSrc(agent.id, agent.icon)} size={size} />;
}

function AvatarImage({ src, size }: { src: string | null; size: "card" | "detail" }) {
  const [failed, setFailed] = useState(false);
  const box = size === "detail" ? "size-16 rounded-2xl" : "size-10 rounded-lg";
  if (!src || failed) return <span aria-hidden="true" className={`flex shrink-0 items-center justify-center bg-primary/10 text-primary ${box}`}><Bot size={size === "detail" ? 28 : 22} /></span>;
  return <img src={src} alt="" className={`shrink-0 object-cover ${box}`} onError={() => setFailed(true)} />;
}

export function AgentCard({ agent, info, onClick, checked, added = false }: {
  agent: WorkflowAgent;
  info: AgentDisplay;
  onClick: () => void;
  checked?: boolean;
  added?: boolean;
}) {
  const summary = info.summary || m.wf_ab_no_desc();
  const selecting = checked !== undefined;
  return <button
    type="button"
    onClick={onClick}
    disabled={added}
    aria-pressed={selecting ? checked : undefined}
    aria-label={selecting ? m.wf_ab_select_aria({ name: agent.name }) : undefined}
    title={`${info.title}: ${summary}`}
    className={`capability-card flex min-w-0 items-center gap-3 rounded-lg p-2.5 text-start focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-text focus-visible:outline-offset-2 ${selecting && checked ? "bg-primary/5" : ""} ${added ? "cursor-default opacity-60" : ""}`}
  >
    <AgentAvatar agent={agent} size="card" />
    <span className="min-w-0 flex-1">
      <span className="flex min-w-0 items-baseline gap-1.5">
        <strong className="min-w-0 truncate text-sm font-normal text-text">{info.title}</strong>
        {info.nickname && <span className="shrink-0 text-sm text-subtext">{info.nickname}</span>}
      </span>
      <span className="mt-1 block truncate text-xs leading-relaxed text-subtext">{info.group ? `${info.group} · ` : ""}{summary}</span>
    </span>
    {selecting && (added
      ? <span className="flex shrink-0 items-center gap-1 text-xs text-subtext"><Check size={12} aria-hidden="true" />{m.wf_ab_added()}</span>
      : <span aria-hidden="true" className={`agent-toggle-check${checked ? " is-checked" : ""}`}><Check size={9} strokeWidth={2.75} /></span>)}
  </button>;
}

export function AgentSections({ agents, activeFilter = "all", render }: {
  agents: WorkflowAgent[];
  activeFilter?: string;
  render: (agent: WorkflowAgent) => ReactNode;
}) {
  const byGroup = (left: WorkflowAgent, right: WorkflowAgent) => expertGroupRank(agentDisplay(left).group) - expertGroupRank(agentDisplay(right).group);
  const builtin = agents.filter((agent) => agent.builtIn).sort(byGroup);
  const custom = agents.filter((agent) => !agent.builtIn);
  return <>
    {custom.length > 0 && <section aria-label={m.wf_ab_sec_custom_aria()} className="flex flex-col gap-2">
      <h3 className="mb-1 mt-0 text-xs font-normal text-subtext">{m.wf_ab_sec_custom_title({ count: custom.length })}</h3>
      <div className={AGENT_CARD_GRID}>{custom.map((agent) => render(agent))}</div>
    </section>}
    {builtin.length > 0 && <section aria-label={m.wf_ab_sec_builtin_aria()} className="flex flex-col gap-2">
      <h3 className="mb-1 mt-0 text-xs font-normal text-subtext">{m.wf_ab_sec_builtin_title({ label: activeFilter === "all" ? m.wf_ab_builtin_label() : activeFilter, count: builtin.length })}</h3>
      <div className={AGENT_CARD_GRID}>{builtin.map((agent) => render(agent))}</div>
    </section>}
  </>;
}

export function AgentSourceTabs({ value, counts, onChange }: {
  value: AgentSourceFilter;
  counts: Record<AgentSourceFilter, number>;
  onChange: (next: AgentSourceFilter) => void;
}) {
  return <div role="group" aria-label={m.wf_ab_filter_source_aria()} className="inline-flex flex-none items-center gap-0.5 rounded-full bg-surface p-0.5">
    {AGENT_SOURCE_FILTERS.map((option) => {
      const active = value === option.value;
      return <Button key={option.value} size="small" variant="ghost" className={`rounded-full ${active ? "bg-background text-text" : ""}`} aria-pressed={active} onClick={() => onChange(option.value)}>
        {option.label}
        <span className={`text-xs ${active ? "opacity-75" : "text-muted"}`}>{counts[option.value]}</span>
      </Button>;
    })}
  </div>;
}

export function agentSourceCounts(agents: WorkflowAgent[]): Record<AgentSourceFilter, number> {
  const builtin = agents.filter((agent) => agent.builtIn).length;
  return { all: agents.length, builtin, custom: agents.length - builtin };
}

export function AgentSearchField({ value, onChange, label }: { value: string; onChange: (next: string) => void; label: string }) {
  return <label className="relative min-w-0 flex-1 sm:max-w-xs">
    <Search size={14} aria-hidden="true" className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-subtext" />
    <Input value={value} onChange={(event) => onChange(event.target.value)} placeholder={m.wf_ab_search_placeholder()} aria-label={label} className="rounded-full border-border-variant ps-9" />
  </label>;
}

export function AgentGroupTabs({ options, value, onChange }: {
  options: { value: string; label: string }[];
  value: string;
  onChange: (next: string) => void;
}) {
  return <div className="flex flex-wrap items-center gap-2">
    <span className="text-xs text-subtext">{m.wf_ab_group_label()}</span>
    <div role="group" aria-label={m.wf_ab_filter_group_aria()} className="flex flex-wrap items-center gap-1">
      {options.map((option) => <Button key={option.value} size="small" variant="ghost" className={`rounded-full ${value === option.value ? "bg-background text-text" : ""}`} aria-pressed={value === option.value} onClick={() => onChange(option.value)}>{option.label}</Button>)}
    </div>
  </div>;
}

function SkillBadge({ skill }: { skill: { name: string; description: string } }) {
  const triggerRef = useRef<HTMLSpanElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);

  function show() {
    const trigger = triggerRef.current;
    const card = cardRef.current;
    if (!trigger || !card) return;
    if (!card.matches(":popover-open")) card.showPopover();
    const anchor = trigger.getBoundingClientRect();
    const bounds = card.getBoundingClientRect();
    const left = Math.max(8, Math.min(anchor.left - 8, window.innerWidth - bounds.width - 8));
    card.style.left = `${left}px`;
    card.style.top = anchor.top > bounds.height + 16 ? `${anchor.top - bounds.height - 8}px` : `${anchor.bottom + 8}px`;
  }

  function hide() {
    if (!triggerRef.current?.matches(":hover, :focus-visible")) cardRef.current?.hidePopover();
  }

  useEffect(() => {
    const dismiss = () => cardRef.current?.hidePopover();
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
    };
  }, []);

  return <span
    ref={triggerRef}
    tabIndex={0}
    role="img"
    aria-label={`${skill.name}: ${skill.description}`}
    className="inline-flex cursor-help rounded-full outline-none focus-visible:outline-2 focus-visible:outline-text focus-visible:outline-offset-2"
    onMouseEnter={show}
    onMouseLeave={hide}
    onFocus={(event) => {
      if (event.target.matches(":focus-visible")) show();
    }}
    onBlur={hide}
    onKeyDown={(event) => {
      if (event.key === "Escape" && cardRef.current?.matches(":popover-open")) {
        event.preventDefault();
        event.stopPropagation();
        cardRef.current.hidePopover();
      }
    }}
  >
    <Badge size="small">{skill.name}</Badge>
    <div
      ref={cardRef}
      role="tooltip"
      popover="manual"
      className="pointer-events-none fixed inset-auto z-100 m-0 w-80 whitespace-normal rounded-md border-0 bg-text px-3 py-2.5 font-sans text-sm font-normal leading-relaxed text-background shadow-control-subtle"
    >
      <strong className="mb-1 block font-mono text-xs font-normal opacity-80">{skill.name}</strong>
      {skill.description || m.wf_ab_no_skill_desc()}
    </div>
  </span>;
}

export function AgentDetail({ agent, onClose }: { agent: WorkflowAgent; onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus(dialogRef, onClose);
  const info = agentDisplay(agent);
  return <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} className="max-h-full w-140 max-w-full overflow-y-auto rounded-xl border border-border bg-background p-6 shadow-modal">
    <div className="flex items-start gap-4">
      <AgentAvatar agent={agent} size="detail" />
      <div className="min-w-0 flex-1">
        <h2 id={titleId} className="m-0 text-lg font-normal leading-6 text-text">{info.title}</h2>
        {info.nickname && <p className="mb-0 mt-1 text-sm text-subtext">{info.nickname}</p>}
      </div>
      <IconButton data-initial-focus aria-label={m.wf_ab_close()} onClick={onClose}><X size={16} /></IconButton>
    </div>
    <p className="mb-0 mt-4 text-sm leading-relaxed text-text">{info.brief || m.wf_ab_no_desc()}</p>
    <div className="mt-3 flex flex-wrap gap-1.5">
      {info.group && <Badge size="small">{info.group}</Badge>}
      <Badge size="small">{m.wf_ab_badge_builtin()}</Badge>
    </div>
    {(agent.toolPermissions || agent.skills) && <div className="mt-5 flex flex-col gap-5 border-t border-border pt-5">
      {agent.toolPermissions && <section className="flex flex-col gap-1.5 text-sm" aria-label={m.wf_ab_perm_title()}>
        <h3 className="m-0 text-sm font-normal">{m.wf_ab_perm_title()}</h3>
        <ul className="m-0 flex list-disc flex-col gap-2 ps-5 leading-relaxed text-text">{agent.toolPermissions.map((permission) => <li key={permission}>{permission}</li>)}</ul>
      </section>}
      {agent.skills && <section className="flex flex-col gap-1.5 text-sm" aria-label={m.wf_ab_skills_title({ count: agent.skills.length })}>
        <h3 className="m-0 text-sm font-normal">{m.wf_ab_skills_title({ count: agent.skills.length })}<span className="ms-2 text-xs font-normal text-subtext">{m.wf_ab_skills_hint()}</span></h3>
        <div className="flex flex-wrap gap-2">{agent.skills.map((skill) => <SkillBadge key={skill.name} skill={skill} />)}</div>
      </section>}
    </div>}
    <p className="mb-0 mt-5 text-xs leading-relaxed text-subtext">{m.wf_ab_readonly_note()}</p>
    <p className="mb-0 mt-2 font-mono text-xs text-muted">{agent.id}</p>
  </div>;
}
