import { useId, useMemo, useRef, useState, type ReactNode } from "react";
import { m } from "../paraglide/messages.js";
import { createPortal } from "react-dom";
import { ArrowRight, GitBranch, Users, Workflow, X } from "lucide-react";
import { Background, Controls, Handle, MarkerType, Position, ReactFlow, type Node, type NodeProps } from "@xyflow/react";
import { consultationCoverage, researchWorkflowMode, expertRoles, isTemplatePlanSummary, researchAttention, researchScopeControls, researchScopeSentence, researchDagLayout, researchModes, researchProgress, researchTaskStatus, researchWorkflow, workflowStateNames, type ResearchStudy, type ResearchTask, type WorkflowState } from "../research";
import { ResearchEvidence } from "./ResearchEvidence";
import { useDialogFocus } from "./useDialogFocus";
import { HumanSubmitForm, StateIcon, TaskDetails, workflowTone } from "./ResearchWorkflowParts";
import { Button, IconButton } from "./ui";

export { HumanSubmitForm, TaskDetails, workflowTone };

type TaskNode = Node<{ task: ResearchTask; state: WorkflowState; label: string; onSelect: (id: string) => void }, "researchTask">;
function ExpertTaskNode({ data, selected }: NodeProps<TaskNode>) {
  return <button type="button" aria-pressed={selected} onClick={() => data.onSelect(data.task.id)} className={`nodrag w-64 rounded-lg border p-3 text-start shadow-sm ${workflowTone[data.state]} ${selected ? "ring-2 ring-primary ring-offset-2 ring-offset-background" : ""}`}>
    <Handle type="target" position={Position.Left} />
    <div className="flex items-center gap-2"><StateIcon state={data.state} /><strong className="truncate text-sm">{expertRoles[data.task.role] ?? data.task.role}</strong></div>
    <p className="mt-1 truncate text-xs text-subtext">{data.task.id}</p>
    <p className="mt-2 line-clamp-2 text-xs text-text">{data.task.brief}</p>
    <p className="mt-2 text-xs font-medium">{data.label}</p>
    <Handle type="source" position={Position.Right} />
  </button>;
}
const nodeTypes = { researchTask: ExpertTaskNode };

export function ResearchWorkflowDialog({ study, runs, decisionCards, actions, onClose, onOpenSession, embedded = false }: {
  embedded?: boolean;
  study: ResearchStudy;
  runs: { id: string; status: string; cancelRequested?: boolean }[];
  decisionCards: ReactNode;
  actions: ReactNode;
  onClose: () => void;
  onOpenSession?: (sessionId: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useDialogFocus(ref, onClose);
  // 绑定了保存工作流的对话按「工作流模式」呈现：标题用工作流名，不展示团队预设的阶段概览。
  const workflowSource = study.plans.at(-1)?.workflowSource ?? null;
  const [layer, setLayer] = useState<"plan" | "execution">(() => (study.plans.length ? "execution" : "plan"));
  const [view, setView] = useState<"dag" | "list">("dag");
  const [selected, setSelected] = useState<string | null>(null);
  const tasks = study.plans.at(-1)?.tasks ?? [];
  const plan = study.plans.at(-1);
  // 通用计划模板对用户没有信息量；有结构化任务时用步骤、人数和控制点代替整段模板句。
  const templatePlan = isTemplatePlanSummary(plan?.summary) && tasks.length > 0;
  const planOutline = templatePlan ? researchScopeSentence(tasks) : "";
  const planControls = templatePlan ? researchScopeControls(tasks) : "";
  const progress = researchProgress(study);
  const coverage = consultationCoverage(study);
  const workflowMode = researchWorkflowMode(study);
  const stages = researchWorkflow(study);
  const selectedTask = tasks.find((task) => task.id === selected);
  const nodes = useMemo(() => researchDagLayout(tasks).map((position): TaskNode => {
    const task = tasks.find((task) => task.id === position.id)!;
    return { id: task.id, type: "researchTask", position: { x: position.x, y: position.y }, data: { task, ...researchTaskStatus(study, task), onSelect: setSelected }, selected: task.id === selected, ariaLabel: `${task.agent?.name ?? expertRoles[task.role] ?? task.role} · ${task.id} · ${researchTaskStatus(study, task).label}` };
  }), [study, tasks, selected]);
  const edges = useMemo(() => tasks.flatMap((task) => task.dependsOn.map((id) => ({
    id: `${id}->${task.id}`, source: id, target: task.id,
    animated: task.state === "running" && study.status !== "stopped",
    markerEnd: { type: MarkerType.ArrowClosed },
    style: { stroke: tasks.find((entry) => entry.id === id)?.state === "completed" ? "var(--primary)" : "var(--border)" },
  }))), [tasks, study.status]);
  const content = <div ref={embedded ? undefined : ref} role={embedded ? "region" : "dialog"} aria-modal={embedded ? undefined : true} aria-labelledby={titleId} tabIndex={-1} className={`flex min-h-0 w-full flex-col overflow-hidden bg-background text-text ${embedded ? "h-full" : "max-h-full max-w-6xl rounded-xl border border-border shadow-elevated"}`} onClick={(event) => event.stopPropagation()}>
      <header className="flex shrink-0 items-start justify-between gap-3 border-b border-border p-4">
        <div><div className="flex items-center gap-2">{workflowSource ? <Workflow size={20} className="text-primary" /> : <Users size={20} className="text-primary" />}<h2 id={titleId} className="font-semibold">{m.rwf_title({ name: workflowSource ? workflowSource.name : researchModes[workflowMode] })}</h2></div><p role="status" className="mt-1 text-sm text-subtext">{researchAttention(study)} · {m.rconv_steps_done({ done: progress.completed, total: progress.total })}{study.plans.length ? m.rconv_plan_ver_suffix({ version: study.plans.at(-1)?.version ?? 0 }) : ""}</p></div>
        <IconButton data-initial-focus aria-label={embedded ? (workflowSource ? m.rwf_back_wf() : m.rwf_back_team()) : m.rwf_close()} onClick={onClose}><X size={18} /></IconButton>
      </header>
      <div className="flex min-h-0 flex-col gap-5 overflow-y-auto p-4 sm:p-5">
        <p className="text-sm text-text">{study.objective}</p>
        <nav className="grid grid-cols-1 gap-2 sm:grid-cols-2" aria-label={workflowSource ? m.rwf_layers_aria_wf() : m.rwf_layers_aria_team()}>
          {([
            { id: "plan", title: m.rwf_layer_plan() },
            { id: "execution", title: m.rwf_layer_exec() },
          ] as { id: "plan" | "execution"; title: string }[]).map((item, index) => <button key={item.id} type="button" aria-pressed={layer === item.id} onClick={() => setLayer(item.id)} className={`rounded-lg border p-3 text-start focus-visible:outline-2 focus-visible:outline-primary ${layer === item.id ? "border-primary bg-primary-subtle" : "border-border bg-surface"}`}><strong className="text-sm">{index + 1} · {item.title}</strong></button>)}
        </nav>
        {layer === "plan" && <section aria-label={m.rwf_plan_aria()} className="flex flex-col gap-3">
          <h3 className="text-sm font-medium">{m.rwf_plan_heading()}{study.plans.length > 0 ? ` · v${study.plans.at(-1)?.version}` : m.rwf_plan_unregistered()}</h3>
          {!tasks.length ? <p className="rounded-lg border border-dashed border-border p-5 text-sm text-subtext">{m.rwf_plan_empty()}</p> : <>
            <p className="text-xs text-subtext">{m.rwf_plan_coverage({ roles: coverage.roles.length, tasks: coverage.total })}</p>
            <div className="rounded-lg border border-border bg-surface p-3"><h4 className="text-sm font-medium">{m.rwf_plan_basis()}</h4>{templatePlan ? <>
              <p className="mt-2 text-sm text-text">{planOutline}</p>
              {planControls && <p className="mt-1 text-xs text-subtext">{planControls}</p>}
            </> : <p className="mt-2 whitespace-pre-wrap text-sm text-subtext">{plan?.summary}</p>}</div>
            <ol className="grid gap-2 sm:grid-cols-2">{tasks.map((task) => <li key={task.id} className="rounded-lg border border-border p-3 text-sm"><strong>{task.agent?.name ?? expertRoles[task.role] ?? task.role}</strong><span className="ms-2 text-xs text-muted">{task.id}</span><p className="mt-2 whitespace-pre-wrap">{task.brief}</p><p className="mt-2 text-xs text-subtext">{m.rwf_deps_prefix({ deps: task.dependsOn.map((id) => { const parent = tasks.find((entry) => entry.id === id); return parent ? `${parent.agent?.name ?? expertRoles[parent.role] ?? parent.role} (${id})` : id; }).join(", ") || m.rwf_deps_none() })}</p><p className="mt-1 text-xs text-subtext">{m.rwf_outputs_prefix({ outputs: task.outputs.join(", ") })}</p></li>)}</ol>
            {coverage.unselected.length > 0 && <details className="rounded-lg border border-border p-3"><summary className="cursor-pointer text-xs text-subtext">{m.rwf_unselected_roles({ count: coverage.unselected.length })}</summary><p className="mt-2 text-xs leading-relaxed text-subtext">{coverage.unselected.map((role) => expertRoles[role] ?? role).join(", ")}</p></details>}
          </>}
          {decisionCards}
        </section>}
        {layer === "execution" && <>
        <section aria-label={m.rwf_exec_overview()} className="rounded-lg border border-border bg-surface p-3"><h3 className="text-sm font-medium">{m.rwf_exec_overview()}</h3><p className="mt-2 text-sm">{m.rwf_exec_ratio({ started: coverage.dispatched, total: coverage.total, done: coverage.completed })}</p></section>
        {study.mode === "team" && !workflowSource && <section aria-label={m.rwf_full_path()}>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-medium">{m.rwf_full_path()}</h3></div>
          <ol className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {stages.map((stage, index) => <li key={stage.id} className={`rounded-lg border p-3 ${workflowTone[stage.state]}`}>
              <div className="flex items-center gap-2"><span className="text-xs font-mono">{String(index + 1).padStart(2, "0")}</span><StateIcon state={stage.state} /><strong className="text-sm">{stage.title}</strong>{index < stages.length - 1 && <ArrowRight size={14} className="ml-auto shrink-0" aria-hidden="true" />}</div>
              <p className="mt-2 text-xs leading-relaxed text-subtext">{stage.description}</p>
              <div className="mt-2 flex flex-wrap gap-2 text-xs"><span>{stage.decisions.some((decision) => decision.status === "pending") ? m.rwf_waiting_your_confirm() : workflowStateNames[stage.state]}</span>{stage.gates.length > 0 && <span className="font-medium">{stage.gates.join(" / ")}</span>}{stage.tasks.length > 0 && <span>{m.rpanel_tasks_ratio({ done: stage.tasks.filter((task) => task.state === "completed").length, total: stage.tasks.length })}</span>}</div>
            </li>)}
          </ol>
        </section>}
        {decisionCards}
        <section aria-label={m.rwf_current_tasks_aria()}>
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div><h3 className="flex items-center gap-2 text-sm font-medium"><GitBranch size={16} />{m.rwf_current_tasks_heading()}</h3></div>
            <div className="flex gap-1" role="group" aria-label={m.rwf_view_mode_aria()}><Button size="small" aria-pressed={view === "dag"} onClick={() => setView("dag")}>{m.rwf_view_dag()}</Button><Button size="small" aria-pressed={view === "list"} onClick={() => setView("list")}>{m.rwf_view_list()}</Button></div>
          </div>
          <div className="mb-2 flex flex-wrap gap-3 text-xs text-subtext" aria-label={m.rwf_legend_aria()}>{(["completed", "running", "blocked", "waiting"] as const).map((state) => <span key={state} className={`flex items-center gap-1 rounded border px-2 py-1 ${workflowTone[state]}`}><StateIcon state={state} />{workflowStateNames[state]}</span>)}</div>
          {!tasks.length ? <div className="rounded-lg border border-dashed border-border bg-surface p-8 text-center"><Users size={24} className="mx-auto mb-2 text-primary" /><p className="text-sm">{m.rwf_lead_planning()}</p></div> : <>
            {view === "dag" ? <div className="h-96 overflow-hidden rounded-lg border border-border bg-surface [&_.react-flow__controls-button]:bg-background [&_.react-flow__controls-button]:text-text [&_.react-flow__controls-button]:border-border [&_.react-flow__controls-button_svg]:fill-current" aria-label={m.rwf_dag_aria()}>
              <ReactFlow key={`${study.id}-${study.plans.at(-1)?.version}`} nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView minZoom={0.3} maxZoom={1.5} nodesDraggable={false} nodesConnectable={false} onNodeClick={(_, node) => setSelected(node.id)} proOptions={{ hideAttribution: true }}><Background /><Controls showInteractive={false} /></ReactFlow>
            </div> : <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">{tasks.map((task) => {
              const status = researchTaskStatus(study, task);
              return <li key={task.id}><button type="button" aria-pressed={selected === task.id} onClick={() => setSelected(task.id)} className={`w-full rounded-lg border p-3 text-start ${workflowTone[status.state]} ${selected === task.id ? "ring-2 ring-primary" : ""}`}><strong className="text-sm">{task.agent?.name ?? expertRoles[task.role] ?? task.role}</strong><p className="mt-1 text-xs">{task.id} · {status.label}</p>{task.dependsOn.length > 0 && <p className="mt-1 text-xs text-subtext">{m.rwf_list_dep_prefix({ deps: task.dependsOn.map((id) => { const parent = tasks.find((entry) => entry.id === id); return parent ? parent.agent?.name ?? expertRoles[parent.role] ?? parent.role : id; }).join(", ") })}</p>}</button></li>;
            })}</ul>}
            {selectedTask ? <TaskDetails study={study} task={selectedTask} runs={runs} onOpenSession={onOpenSession ? (id) => { onClose(); onOpenSession(id); } : undefined} /> : null}
          </>}
        </section>
        <ResearchEvidence study={study} />
        </>}
        {layer === "execution" && plan?.summary && !templatePlan && <details className="text-sm"><summary className="cursor-pointer text-subtext">{m.rwf_view_plan_notes()}</summary><p className="mt-2 whitespace-pre-wrap">{plan.summary}</p></details>}
      </div>
      <footer className="flex shrink-0 flex-wrap items-center gap-2 border-t border-border p-3">{actions}</footer>
    </div>;
  return embedded ? content : createPortal(<div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3 sm:p-6" onClick={onClose}>{content}</div>, document.body);
}
