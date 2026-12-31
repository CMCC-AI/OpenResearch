import { fmtTokens } from "../api";
import { m } from "../paraglide/messages.js";
import { appHref } from "../appBasePath";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Background, Controls, Handle, MarkerType, Position, ReactFlow, useNodesState, useReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import { CircleDot, X } from "lucide-react";
import { currentDecisions, expertRoles, isLogicalGate, researchAttention, researchProgress, researchTeamGraph, researchDuration, type ResearchMetrics, type ResearchStudy, type ResearchTask, type WorkflowState } from "../research";
import { ResearchEvidence } from "./ResearchEvidence";
import { TaskDetails, workflowTone } from "./ResearchWorkflowParts";
import { useClock } from "../useClock";
import { Button, IconButton } from "./ui";
import { useDialogFocus } from "./useDialogFocus";
import { reconcileFlowNodes } from "../flowNodes";
import { buildWorkflowGraph, systemNodeForStudy } from "../workflow/graph";
import { SystemNodeCard, type SystemNode } from "../workflow/SystemNode";
import "./ResearchTeamDag.css";

type ExpertNode = Node<{ role: string; roleName: string; state: WorkflowState; label: string; onSelect: (id: string) => void }, "expert">;
function ExpertPill({ id, data, selected }: NodeProps<ExpertNode>) {
  return <button type="button" aria-pressed={selected} onClick={() => data.onSelect(id)} title={`${data.roleName} · ${data.label}`} className={`nodrag flex h-12 w-56 items-center gap-2 rounded-full border px-2 text-start shadow-sm ${workflowTone[data.state]} ${data.state === "running" ? "ring-2 ring-primary" : ""} ${selected ? "ring-2 ring-primary ring-offset-2 ring-offset-background" : ""}`}>
    <Handle id="up" type="target" position={Position.Top} className="opacity-0" />
    <Handle id="side-target" type="target" position={Position.Left} className="opacity-0" />
    <Handle id="side-source" type="source" position={Position.Right} className="opacity-0" />
    <img src={appHref(`/research-experts/${data.role}.png`)} alt="" className="h-9 w-9 shrink-0 rounded-full border border-border bg-background object-cover" />
    <span className="min-w-0 flex-1"><strong className="block truncate text-xs text-text">{data.roleName}</strong><span className="mt-0.5 block truncate text-xs">{data.label}</span></span>
    {data.state === "running" && <CircleDot size={15} className="shrink-0 text-primary" />}
    <Handle id="down" type="source" position={Position.Bottom} className="opacity-0" />
  </button>;
}
type TeamNode = ExpertNode | SystemNode;
const nodeTypes = { expert: ExpertPill, system: SystemNodeCard };
export function LocateCurrent({ ids }: { ids: string[] }) {
  const flow = useReactFlow();
  return <Button size="small" className="research-team-locate" disabled={!ids.length} onClick={() => void flow.fitView({ nodes: ids.map((id) => ({ id })), padding: 0.6, maxZoom: 1, duration: 300 })}><img src={appHref("/research-team/locate.svg")} alt="" width={16} height={16} />{m.rtd_locate()}</Button>;
}

function ExpertGraph({ nodes: incoming, edges, currentIds, onSelect }: { nodes: TeamNode[]; edges: Edge[]; currentIds: string[]; onSelect: (id: string) => void }) {
  const [nodes, setNodes, onNodesChange] = useNodesState(incoming);
  useEffect(() => {
    setNodes((current) => reconcileFlowNodes(current, incoming));
  }, [incoming, setNodes]);
  return <ReactFlow nodes={nodes} edges={edges} onNodesChange={onNodesChange} nodeTypes={nodeTypes} fitView fitViewOptions={{ padding: 0.08, minZoom: 0.25, maxZoom: 1 }} minZoom={0.25} maxZoom={1.5} nodesDraggable={false} nodesConnectable={false} deleteKeyCode={null} onNodeClick={(_, node) => onSelect(node.id)} proOptions={{ hideAttribution: true }}><Background /><Controls showInteractive={false} /><div className="absolute right-3 top-3 z-10"><LocateCurrent ids={currentIds} /></div></ReactFlow>;
}

export function ResearchTeamDagDialog({ study, runs, metrics, onClose, confirmationContent, onOpenSession, embedded = false }: {
  embedded?: boolean;
  metrics?: ResearchMetrics | null;
  study: ResearchStudy | null;
  runs: { id: string; status: string; cancelRequested?: boolean }[];
  onClose: () => void;
  confirmationContent: ReactNode;
  onOpenSession?: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus(ref, onClose);
  const [view, setView] = useState<"overview" | "tasks" | "confirmation" | "evidence">("overview");
  const actual = view === "tasks";
  const [selected, setSelected] = useState<string | null>(null);
  const now = useClock(1000, Boolean(metrics?.running && metrics.activeDurationMs != null));
  const metricClock = useRef({ value: metrics, receivedAt: Date.now() });
  if (metricClock.current.value !== metrics) metricClock.current = { value: metrics, receivedAt: Date.now() };
  const graph = useMemo(() => researchTeamGraph(study, actual), [study, actual]);
  const tasks = study?.plans.at(-1)?.tasks ?? [];
  const systemGraph = useMemo(() => actual && study && (study.plans.at(-1)?.workflow ?? study.mode) === "literature"
    ? buildWorkflowGraph(study.plans.at(-1)?.tasks ?? [], Object.fromEntries(graph.nodes.map((node) => [node.id, { x: node.x, y: node.y }]))) : null, [actual, study, graph]);
  const systemNodes = useMemo<SystemNode[]>(() => systemGraph && study ? systemGraph.systemNodes.map((node) => ({ ...node, type: "system", data: systemNodeForStudy(node.data, study), selected: selected === node.id, ariaLabel: node.data.title })) : [], [systemGraph, study, selected]);
  const expertCurrentIds = [...graph.nodes.filter((node) => node.state === "running" || node.state === "blocked").map((node) => node.id), ...systemNodes.filter((node) => node.data.state === "blocked").map((node) => node.id)];
  const expertNodes = useMemo<TeamNode[]>(() => [...graph.nodes.map((node): ExpertNode => {
    const roleName = node.tasks[0]?.agent?.name ?? expertRoles[node.role] ?? node.role;
    return { id: node.id, type: "expert", position: { x: node.x, y: node.y }, selected: selected === node.id, ariaLabel: `${roleName} · ${node.id} · ${node.label}`, data: { role: node.role, roleName, state: node.state, label: actual ? `${node.id} · ${node.label}` : node.label, onSelect: setSelected } };
  }), ...systemNodes], [graph, selected, actual, systemNodes]);
  const expertEdges = (systemGraph?.edges ?? graph.edges).map((edge) => {
    const source = graph.nodes.find((node) => node.id === edge.source);
    const target = graph.nodes.find((node) => node.id === edge.target);
    const active = target?.state === "running" || target?.state === "blocked" || source?.state === "completed" && target?.state === "completed";
    const side = source && target && source.y === target.y;
    return { ...edge, sourceHandle: source ? side ? "side-source" : "down" : undefined, targetHandle: target ? side ? "side-target" : "up" : undefined, id: `${edge.source}->${edge.target}`, type: "smoothstep", animated: target?.state === "running", markerEnd: { type: MarkerType.ArrowClosed }, style: { stroke: active ? "var(--primary)" : "var(--border)", strokeWidth: active ? 2 : 1.5, strokeDasharray: actual && source && target ? undefined : "5 4" } };
  });
  const progress = study ? researchProgress(study) : { completed: 0, total: 0 };
  const selection = graph.nodes.find((node) => node.id === selected);
  const systemSelection = systemNodes.find((node) => node.id === selected);
  const pending = study ? currentDecisions(study).filter((decision) => decision.status === "pending" && !isLogicalGate(decision.gate)) : [];
  const artifacts = new Set(tasks.flatMap((task) => task.artifacts.map((artifact) => artifact.path))).size;
  const content = <div ref={embedded ? undefined : ref} role={embedded ? "region" : "dialog"} aria-modal={embedded ? undefined : true} aria-labelledby={titleId} tabIndex={-1} className={`research-team flex h-full min-h-0 w-full flex-col overflow-x-hidden overflow-y-auto bg-background text-text ${embedded ? "" : "max-h-full max-w-6xl rounded-xl border border-border shadow-elevated"}`} onClick={(event) => event.stopPropagation()}>
      <header className="research-team-header flex shrink-0 flex-wrap items-center gap-x-6 gap-y-3 border-b border-border">
        <div className="min-w-0"><h2 id={titleId} className="flex items-center gap-2 text-base font-normal"><span className="research-team-icon flex shrink-0 items-center justify-center"><img src={appHref("/research-team/team.svg")} alt="" width={22} height={22} /></span>{m.app_tab_research()} · {({ overview: m.rtd_view_overview(), tasks: m.rtd_view_tasks(), evidence: m.rtd_view_evidence(), confirmation: m.rtd_view_confirmation() })[view]}</h2><p role="status" className="research-team-attention text-xs">{study ? researchAttention(study) : m.rtd_not_started()}</p></div>
        <dl className="research-team-stats grid min-w-0 flex-1 gap-2">{[
          { label: m.rtd_stat_duration(), value: !study ? m.rtd_dur_zero() : !metrics ? m.rtd_unavailable() : metrics.activeDurationMs == null ? m.rtd_unrecorded() : researchDuration(metrics, metrics.measuredAt + Math.max(0, now - metricClock.current.receivedAt)), description: !study ? m.rtd_not_started() : !metrics ? m.rtd_dur_err_desc() : metrics.activeDurationMs == null ? m.rtd_dur_missing_desc() : metrics.activeDurationComplete === false ? m.rtd_dur_partial_desc() : m.rtd_dur_full_desc(), tone: "duration" },
          { label: m.rtd_stat_tokens(), value: !study ? "0" : !metrics ? m.rtd_unavailable() : metrics.tokenCount == null ? m.rtd_unreported() : `${metrics.tokenCountComplete ? "" : "≥"}${fmtTokens(metrics.tokenCount)}`, description: !study ? m.rtd_not_started() : !metrics ? m.rtd_dur_err_desc() : metrics.tokenCount == null ? m.rtd_tok_missing_desc() : metrics.tokenCountComplete ? m.rtd_tok_full_desc() : m.rtd_tok_partial_desc(), tone: "tokens" },
          { label: m.rtd_stat_artifacts(), value: m.rtd_stat_artifacts_val({ count: artifacts }), tone: "artifacts" },
          { label: m.rtd_stat_experts(), value: `${new Set(tasks.map((task) => task.role)).size}${tasks.some((task) => task.agent) ? "" : "/20"}`, tone: "experts" },
        ].map((stat) => <div key={stat.label} data-tone={stat.tone} title={stat.description} className="research-team-stat min-w-0 rounded-xl"><dt className="text-xs text-subtext">{stat.label}</dt><dd className="mt-1 truncate text-sm font-semibold tabular-nums">{stat.value}</dd></div>)}</dl>
        {!embedded && <IconButton data-initial-focus className="self-start" aria-label={m.rtd_close()} onClick={onClose}><X size={18} /></IconButton>}
      </header>
      <div className="research-team-toolbar flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-border">
        <div className="flex flex-wrap gap-1" role="group" aria-label={m.rtd_tabs_aria()}>{[
          { label: m.rtd_tab_overview(), active: view === "overview", select: () => setView("overview") },
          { label: m.rtd_view_tasks(), active: actual, select: () => setView("tasks") },
          { label: m.rtd_view_evidence(), active: view === "evidence", select: () => setView("evidence") },
        ].map((tab) => <Button key={tab.label} variant="ghost" size="small" className="research-team-tab" active={tab.active} aria-pressed={tab.active} onClick={() => { tab.select(); setSelected(null); }}>{tab.label}</Button>)}<Button size="small" variant="ghost" className="research-team-tab" active={view === "confirmation"} aria-pressed={view === "confirmation"} onClick={() => { setView("confirmation"); setSelected(null); }}>{m.rtd_view_confirmation()}{pending.length > 0 && <span className="ms-1 text-accent-amber">{pending.length}</span>}</Button></div>
      </div>
      {view === "evidence" ? <section aria-label={m.rtd_evidence_aria()} className="flex shrink-0 flex-col gap-3 border-y border-border p-4">{study?.claims.length ? <ResearchEvidence key={study.id} study={study} /> : <p className="text-sm text-subtext">{m.rtd_no_claims()}</p>}</section> : view === "confirmation" ? <section aria-label={m.rtd_view_confirmation()} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto border-y border-border p-4">{confirmationContent}</section> : <>
      <div className="research-team-canvas relative min-h-32 flex-1 border-y border-border" aria-label={m.rtd_canvas_aria()}>
        {actual && !tasks.length ? <p className="p-8 text-center text-sm text-subtext">{m.rtd_no_plan()}</p> : <ExpertGraph key={`${study?.id ?? "preview"}-${study?.plans.at(-1)?.version ?? 0}-${actual}`} nodes={expertNodes} edges={expertEdges} currentIds={expertCurrentIds} onSelect={setSelected} />}
      </div>
      <div className="research-team-progress flex shrink-0 flex-wrap items-center gap-3">
        <div className="flex flex-1 items-center gap-2"><span className="shrink-0 text-sm text-text"><span className="text-primary">{progress.completed}</span>/{progress.total} {m.rtd_accepted_ratio()}</span><div className="research-team-progress-track h-2 min-w-12 flex-1 overflow-hidden rounded-full" role="progressbar" aria-label={m.rtd_progress_aria()} aria-valuemin={0} aria-valuemax={progress.total || 1} aria-valuenow={progress.completed}><div className="h-full rounded-full bg-primary" style={{ width: `${progress.total ? progress.completed / progress.total * 100 : 0}%` }} /></div></div>
        <div className="flex flex-wrap gap-3 text-xs text-subtext" aria-label={m.rtd_legend_aria()}>{[{ label: m.rtd_leg_running(), state: "running" }, { label: m.rtd_leg_completed(), state: "completed" }, { label: m.rtd_leg_optional(), state: "optional" }, { label: m.rtd_leg_blocked(), state: "blocked" }, { label: m.rtd_leg_waiting(), state: "waiting" }].map((item) => <span key={item.state} className="flex items-center gap-1.5"><span data-state={item.state} className="research-team-legend-dot size-2 shrink-0 rounded-full" />{item.label}</span>)}</div>
      </div>
      <section hidden={!selected} className="max-h-60 shrink-0 overflow-y-auto border-t border-border p-3" aria-label={m.rtd_details_aria()}>
        {systemSelection ? <div className="flex flex-col items-start gap-2 text-sm"><strong>{systemSelection.data.title} · {systemSelection.data.label}</strong><p className="m-0 text-subtext">{systemSelection.data.kind === "input" ? study?.objective : systemSelection.data.description}</p>{systemSelection.data.gate && <Button size="small" onClick={() => setView("confirmation")}>{m.rtd_view_confirmations()}</Button>}</div> : !selection ? null : !selection.tasks.length ? <p className="text-sm text-subtext">{expertRoles[selection.role]} · {selection.label}</p> : selection.tasks.map((task: ResearchTask) => study && <TaskDetails key={task.id} study={study} task={task} runs={runs} onOpenSession={onOpenSession ? (id) => { onClose(); onOpenSession(id); } : undefined} />)}
      </section>
      </>}
    </div>;
  return embedded ? content : createPortal(<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 sm:p-5" onClick={onClose}>{content}</div>, document.body);
}
