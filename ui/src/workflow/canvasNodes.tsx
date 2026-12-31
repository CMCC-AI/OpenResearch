import type { CSSProperties, ReactNode } from "react";
import { Handle, NodeResizeControl, Position, type Node, type NodeProps } from "@xyflow/react";
import { Bot, FlaskConical, RefreshCw, ShieldCheck, Split, Trash2 } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { workflowStateNames, type WorkflowState } from "../research";
import { researchLeadAvatarSrc } from "./agentAvatar.ts";
import type { WorkflowIssueBadge } from "./model";
import type { SystemNode } from "./SystemNode";

export type AgentNodeData = {
  taskId: string;
  roleName: string;
  avatar?: string;
  brief: string;
  outputCount: number;
  dependencyCount: number;
  requiresApproval: boolean;
  gateDownstream: boolean;
  maxRework: number;
  state?: WorkflowState;
  errors?: WorkflowIssueBadge;
  onDelete?: () => void;
};
export type AgentNode = Node<AgentNodeData, "agent">;

const statePillTone: Record<WorkflowState, string> = {
  running: "bg-primary-subtle text-primary",
  completed: "bg-accent-green-subtle text-accent-green",
  blocked: "bg-accent-amber-subtle text-accent-amber",
  waiting: "bg-surface text-subtext",
  optional: "bg-surface text-subtext",
  stopped: "bg-surface text-subtext",
};
const stateRingTone: Partial<Record<WorkflowState, string>> = {
  running: "ring-2 ring-primary",
  blocked: "ring-2 ring-accent-amber",
};

function TaskNodeCard({ selected, icon, hue, typeLabel, title, taskId, onDelete, state, errors, children, footer }: {
  selected: boolean;
  icon: ReactNode;
  hue: string;
  typeLabel: string;
  title: string;
  taskId: string;
  onDelete?: () => void;
  state?: WorkflowState;
  errors?: WorkflowIssueBadge;
  children?: ReactNode;
  footer?: ReactNode;
}) {
  const pillTone = state ? statePillTone[state] : "";
  const ringTone = errors && !selected ? "ring-2 ring-accent-red" : state && !selected ? stateRingTone[state] : "";
  return <div
    className={`wf-node-card group relative w-64 rounded-lg border border-border bg-background shadow-sm transition-shadow hover:border-border-strong hover:shadow-control-subtle ${selected ? "border-primary ring-2 ring-primary/20" : ""} ${ringTone}`}
    style={{ "--wf-hue": hue } as CSSProperties}
  >
    <Handle type="target" position={Position.Top} className="wf-handle-hue" />
    {errors && <span
      className="absolute -start-1.5 -top-1.5 z-10 flex h-5 w-5 items-center justify-center rounded-full bg-accent-red text-xs font-medium leading-none tabular-nums text-white"
      aria-label={m.wf_cn_issues_aria({ count: errors.count })}
      title={errors.messages.join("\n")}
    >{errors.count}</span>}
    <div className="flex items-start gap-2.5 px-3 pb-2 pt-2.5">
      <span className="wf-node-icon wf-node-hue-tile flex h-7 w-7 shrink-0 items-center justify-center rounded-md" aria-hidden="true">{icon}</span>
      <div className="min-w-0 flex-1">
        <span className="wf-node-type block leading-4">{typeLabel}</span>
        <strong className="block truncate text-sm font-medium text-text">{title}</strong>
      </div>
      {state && pillTone && <span className={`mt-0.5 shrink-0 rounded px-1.5 py-0.5 text-xs ${pillTone}`}>{workflowStateNames[state]}</span>}
      {onDelete && <button type="button" className="nodrag absolute end-2 top-2 hidden h-6 w-6 items-center justify-center rounded-md border border-border bg-background text-subtext hover:border-accent-red hover:text-accent-red group-hover:flex" aria-label={m.wf_cn_delete_node_aria({ id: taskId })} title={m.wf_cn_delete_node()} onClick={onDelete}>
        <Trash2 size={12} />
      </button>}
    </div>
    {children}
    {footer && <div className="px-3 pb-2.5 text-xs text-subtext">{footer}</div>}
    <Handle type="source" position={Position.Bottom} className="wf-handle-hue" />
  </div>;
}

function TaskNodeMeta({ output, dependencyCount }: { output: ReactNode; dependencyCount: number }) {
  return <div className="flex min-w-0 items-center gap-1">
    <span className="min-w-0 truncate">{output}</span>
    <span className="shrink-0">{dependencyCount ? m.wf_cn_meta_deps({ count: dependencyCount }) : m.wf_cn_meta_no_deps()}</span>
  </div>;
}

export function AgentNodeCard({ data, selected }: NodeProps<AgentNode>) {
  const avatar = data.avatar;
  return <TaskNodeCard
    selected={selected}
    icon={avatar ? <img src={avatar} alt="" className="size-full rounded-md object-cover" /> : <Bot size={15} />}
    hue="var(--primary)"
    typeLabel={m.wf_cn_type_agent()}
    title={data.roleName}
    taskId={data.taskId}
    onDelete={data.onDelete}
    state={data.state}
    footer={<TaskNodeMeta output={<>{m.wf_cn_output_count({ count: data.outputCount })}</>} dependencyCount={data.dependencyCount} />}
  >
    {data.brief && <p className="mb-2 line-clamp-2 px-3 text-xs leading-4 text-subtext">{data.brief}</p>}
    {(data.requiresApproval || data.gateDownstream) && <div className="flex flex-wrap gap-1 px-3 pb-1.5">
      {data.requiresApproval && <span className="flex items-center gap-1 rounded bg-accent-amber-subtle px-1.5 py-0.5 text-xs text-accent-amber" title={m.wf_cn_approval_title()}><ShieldCheck size={11} aria-hidden="true" />{m.wf_cn_approval_badge()}</span>}
      {data.gateDownstream && <span className="flex items-center gap-1 rounded bg-primary-subtle px-1.5 py-0.5 text-xs text-primary" title={data.maxRework > 0 ? m.wf_cn_gate_title_rework({ max: data.maxRework }) : m.wf_cn_gate_title()}><Split size={11} aria-hidden="true" />{m.wf_cn_gate_badge()}{data.maxRework > 0 && <span className="flex items-center gap-0.5"><RefreshCw size={10} aria-hidden="true" />{m.wf_cn_rework_badge({ max: data.maxRework })}</span>}</span>}
    </div>}
  </TaskNodeCard>;
}

export type RouteNodeData = {
  taskId: string;
  brief: string;
  condition: string;
  agent?: boolean;
  state?: WorkflowState;
  errors?: WorkflowIssueBadge;
  onDelete?: () => void;
};
export type RouteNode = Node<RouteNodeData, "route">;

export function RouteNodeCard({ data, selected }: NodeProps<RouteNode>) {
  return <TaskNodeCard
    selected={selected}
    icon={<Split size={15} />}
    hue="var(--wf-node-route)"
    typeLabel={m.wf_cn_type_route()}
    title={data.brief || m.wf_label_route_fallback()}
    taskId={data.taskId}
    onDelete={data.onDelete}
    state={data.state}
    errors={data.errors}
  >
    {data.agent && <p className="wf-node-hue-text mb-1 px-3 text-xs leading-4">{m.wf_cn_route_agent_hint()}</p>}
    <p className="mb-2 line-clamp-3 px-3 text-xs leading-4 text-subtext">{data.condition}</p>
  </TaskNodeCard>;
}

export type FrameNodeData = {
  frameId: string;
  title: string;
  onChange?: (update: { title?: string; width?: number; height?: number }) => void;
  onDelete?: () => void;
};
export type FrameNode = Node<FrameNodeData, "frame">;

export function FrameNodeCard({ data, selected }: NodeProps<FrameNode>) {
  return <div className={`group relative h-full w-full rounded-xl border-2 border-dashed ${selected ? "border-subtext bg-surface/60" : "border-border bg-surface/40"}`}>
    {data.onChange && selected && <NodeResizeControl minWidth={160} minHeight={120} className="!border-none" />}
    <span className="pointer-events-none absolute -top-3 start-3 max-w-[calc(100%-1.5rem)] truncate rounded bg-background px-1.5 text-xs text-subtext">{data.title}</span>
    {data.onDelete && <button type="button" className={`nodrag absolute -top-3 end-3 h-6 w-6 items-center justify-center rounded-md border border-border bg-background text-subtext hover:border-accent-red hover:text-accent-red ${selected ? "flex" : "hidden group-hover:flex"}`} aria-label={m.wf_cn_del_frame_aria({ title: data.title })} title={m.wf_cn_del_frame()} onClick={data.onDelete}>
      <Trash2 size={12} />
    </button>}
  </div>;
}

export type HumanNodeData = {
  taskId: string;
  brief: string;
  output: string;
  dependencyCount: number;
  state?: WorkflowState;
  errors?: WorkflowIssueBadge;
  onDelete?: () => void;
};
export type HumanNode = Node<HumanNodeData, "human">;

export function HumanNodeCard({ data, selected }: NodeProps<HumanNode>) {
  return <TaskNodeCard
    selected={selected}
    icon={<img src={researchLeadAvatarSrc()} alt="" className="size-full rounded-md object-cover" />}
    hue="var(--accent-amber)"
    typeLabel={m.wf_cn_type_human()}
    title={data.brief || m.wf_label_human_fallback()}
    taskId={data.taskId}
    onDelete={data.onDelete}
    state={data.state}
    errors={data.errors}
    footer={<TaskNodeMeta output={<span className="font-mono">{data.output}</span>} dependencyCount={data.dependencyCount} />}
  >
    <p className="mb-2 line-clamp-2 px-3 text-xs leading-4 text-subtext">{m.wf_cn_human_hint()}</p>
  </TaskNodeCard>;
}

export type ExperimentNodeData = {
  taskId: string;
  brief: string;
  outputCount: number;
  dependencyCount: number;
  state?: WorkflowState;
  errors?: WorkflowIssueBadge;
  onDelete?: () => void;
};
export type ExperimentNode = Node<ExperimentNodeData, "experiment">;

export function ExperimentNodeCard({ data, selected }: NodeProps<ExperimentNode>) {
  return <TaskNodeCard
    selected={selected}
    icon={<FlaskConical size={15} />}
    hue="var(--accent-green)"
    typeLabel={m.wf_cn_type_exp()}
    title={data.brief || m.wf_label_exp_fallback()}
    taskId={data.taskId}
    onDelete={data.onDelete}
    state={data.state}
    errors={data.errors}
    footer={<TaskNodeMeta output={<>{m.wf_cn_output_count({ count: data.outputCount })}</>} dependencyCount={data.dependencyCount} />}
  >
    <p className="mb-2 line-clamp-2 px-3 text-xs leading-4 text-subtext">{m.wf_cn_exp_hint()}</p>
  </TaskNodeCard>;
}

export type WorkflowCanvasNode = AgentNode | SystemNode | RouteNode | FrameNode | HumanNode | ExperimentNode;
