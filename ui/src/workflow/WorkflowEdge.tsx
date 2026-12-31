import { useEffect, useState } from "react";
import { BaseEdge, EdgeLabelRenderer, getBezierPath, type Edge, type EdgeProps } from "@xyflow/react";
import { FlaskConical, Plus, Split, UserRound } from "lucide-react";
import { m } from "../paraglide/messages.js";
import type { WorkflowIssueBadge } from "./model";

export type WorkflowInsertKind = "experiment" | "human" | "route" | "agent";

export type WorkflowEdgeData = {
  /** 画布层跟踪的悬停态：EdgeLabelRenderer 渲染在边分组之外，CSS 的 :hover 够不到中点按钮。 */
  hovered?: boolean;
  /** 只有任务间依赖线支持中点插入；系统手动线两端语义固定，不提供。 */
  insertable?: boolean;
  insertAgents?: { id: string; title: string }[];
  /** 设计校验红标：整线变红，中点上方常显角标报数，悬浮列出原因。 */
  errors?: WorkflowIssueBadge;
  onInsert?: (edgeId: string, kind: WorkflowInsertKind, agentId: string | undefined, position: { x: number; y: number }) => void;
};

const INSERT_KINDS = [
  { kind: "experiment", get label() { return m.wf_label_exp_fallback(); }, Icon: FlaskConical },
  { kind: "human", get label() { return m.wf_label_human_fallback(); }, Icon: UserRound },
  { kind: "route", get label() { return m.wf_label_route_fallback(); }, Icon: Split },
] as const;

// 工作流连线（n8n/Dify 工具风）：圆头贝塞尔曲线、不画箭头，线头收进目标节点圆点下方；
// 悬停/选中变主题蓝（配色在 app.css 的 workflow-edge-* 类），选中时叠加沿线滚动的圆点，
// 可插入的线在中点浮出「+」，直接在两个任务之间串入新节点。
export function WorkflowEdge({ id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, interactionWidth, selected, data, style }: EdgeProps<Edge<WorkflowEdgeData>>) {
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition });
  const [menuOpen, setMenuOpen] = useState(false);
  // 指针从连线移向按钮时画布会先报「离开连线」：本地留 250ms 余量，配合按钮自身的悬停，
  // 避免按钮在点击前一闪而过。
  const [hoverTools, setHoverTools] = useState(false);
  useEffect(() => {
    if (data?.hovered) {
      setHoverTools(true);
      return;
    }
    const timer = setTimeout(() => setHoverTools(false), 250);
    return () => clearTimeout(timer);
  }, [data?.hovered]);
  // 点菜单外或按 Esc 收起插入菜单。
  useEffect(() => {
    if (!menuOpen) return;
    const close = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-edge-insert]")) return;
      setMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const insert = (kind: WorkflowInsertKind, agentId?: string) => {
    // 节点卡片约 280×140，把中心对到线中点。
    data?.onInsert?.(id, kind, agentId, { x: labelX - 140, y: labelY - 70 });
    setMenuOpen(false);
  };
  const showTools = !!data?.insertable && (hoverTools || menuOpen);

  return <>
    <BaseEdge id={id} path={path} interactionWidth={interactionWidth} className={`workflow-edge-path${data?.errors ? " workflow-edge-path-error" : ""}`} style={style} />
    {selected && <circle className="workflow-edge-dot" r={3.5} aria-hidden="true"><animateMotion dur="1.6s" repeatCount="indefinite" path={path} /></circle>}
    {data?.errors && <EdgeLabelRenderer>
      {/* 红色角标常显在中点上方，和悬停才出现的「+」错开；悬浮按行列出全部原因。 */}
      <div className="nodrag nopan absolute z-40 pointer-events-auto" style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY - 14}px)` }}>
        <span
          className="flex h-4 w-4 cursor-help items-center justify-center rounded-full bg-accent-red text-xs font-medium leading-none tabular-nums text-white"
          aria-label={m.wf_edge_issues_aria({ count: data.errors.count })}
          title={data.errors.messages.join("\n")}
        >{data.errors.count}</span>
      </div>
    </EdgeLabelRenderer>}
    {showTools && <EdgeLabelRenderer>
      <div data-edge-insert className="nodrag nopan absolute z-50 pointer-events-auto" onMouseEnter={() => setHoverTools(true)} onMouseLeave={() => setHoverTools(false)} style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}>
        <button type="button" aria-label={m.wf_edge_insert_aria()} title={m.wf_edge_insert_aria()} className="workflow-edge-add flex size-5 items-center justify-center rounded-full border border-border bg-background text-subtext shadow-control-subtle hover:border-primary hover:text-primary" onClick={(event) => { event.stopPropagation(); setMenuOpen((open) => !open); }}>
          <Plus size={12} />
        </button>
        {menuOpen && <div role="menu" aria-label={m.wf_edge_insert_menu()} className="absolute left-1/2 top-full z-20 mt-1 max-h-56 w-44 -translate-x-1/2 overflow-y-auto rounded-md border border-border bg-background p-1 text-sm shadow-control-subtle">
          {INSERT_KINDS.map(({ kind, label, Icon }) => <button key={kind} type="button" role="menuitem" className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-start text-text hover:bg-surface" onClick={() => insert(kind)}><Icon size={14} className="text-subtext" />{label}</button>)}
          {!!data?.insertAgents?.length && <>
            <div className="mx-1 my-1 border-t border-border" />
            {data.insertAgents.map((agent) => <button key={agent.id} type="button" role="menuitem" className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-start text-text hover:bg-surface" onClick={() => insert("agent", agent.id)}><span className="size-1.5 shrink-0 rounded-full bg-primary" /><span className="min-w-0 truncate">{agent.title}</span></button>)}
          </>}
        </div>}
      </div>
    </EdgeLabelRenderer>}
  </>;
}
