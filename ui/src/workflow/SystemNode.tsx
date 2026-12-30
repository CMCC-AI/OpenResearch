import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { FileInput, Flag, PackageCheck, Play, ShieldCheck } from "lucide-react";
import { m } from "../paraglide/messages.js";
import type { SystemNodeData } from "./graph";

export type SystemNode = Node<SystemNodeData, "system">;

const ICONS = { input: FileInput, output: PackageCheck, start: Play, end: Flag, approval: ShieldCheck } as const;

export function SystemNodeCard({ data, selected }: NodeProps<SystemNode>) {
  const Icon = ICONS[data.kind] ?? ShieldCheck;
  const stateTone = data.state === "completed" ? "text-accent-green" : data.state === "blocked" ? "text-accent-amber" : "text-subtext";
  const kindTone = data.kind === "start" || data.kind === "input" ? "wf-system-start" : data.kind === "end" || data.kind === "output" ? "wf-system-end" : "wf-system-check";
  // 逻辑起点只出不进、逻辑终点只进不出；检查点与旧输入节点按原方向。
  const sourceOnly = data.kind === "input" || data.kind === "start";
  const targetOnly = data.kind === "output" || data.kind === "end";
  return <div className={`wf-node-card wf-system group relative w-64 rounded-lg border bg-background p-3 shadow-sm ${selected ? "border-primary ring-2 ring-primary/20" : "border-border"}`}>
    {!sourceOnly && <Handle type="target" position={Position.Top} isConnectable={data.connect === "in" || data.connect === "both"} />}
    <div className="flex items-start gap-2.5">
      <span className={`wf-node-icon flex h-7 w-7 shrink-0 items-center justify-center rounded-md ${kindTone} ${data.state ? stateTone : ""}`}><Icon size={15} aria-hidden="true" /></span>
      <div className="min-w-0"><strong className="block text-sm font-medium text-text">{data.title}</strong><span className="text-xs text-subtext">{data.taskId ? m.wf_sn_checkpoint() : data.kind === "start" || data.kind === "end" ? m.wf_sn_logic() : m.wf_sn_system()}</span></div>
    </div>
    <p className="mb-2 mt-2 text-xs leading-4 text-subtext">{data.description}</p>
    <span className={`text-xs ${stateTone}`}>{data.label}</span>
    {!targetOnly && <Handle type="source" position={Position.Bottom} isConnectable={data.connect === "out" || data.connect === "both"} />}
  </div>;
}
