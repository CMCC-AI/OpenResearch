// 工作流侧栏的紧凑总览：把当前工作流画成一列自上而下的节点，连线长度随可用高度伸缩。
// 编辑画布负责编排；这里只回答"有哪些节点、大概做什么、走到哪一步"。
import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { Bot, FlaskConical, PackageCheck, ShieldCheck, Split, UserRound } from "lucide-react";
import type { WorkflowState } from "../research";
import { layoutOverview, routeOverview, type OverviewItem, type OverviewLink, type OverviewRoute, type OverviewTrunk } from "./overview";
import "./WorkflowOverview.css";

export interface WorkflowOverviewNode extends OverviewItem {
  kind: "agent" | "route" | "human" | "experiment" | "approval" | "output";
  title: string;
  /** 第二行的一句话说明。 */
  hint?: string;
  state: WorkflowState;
  /** 悬停与读屏用的完整说明；不填时用标题加说明。 */
  detail?: string;
}

export interface WorkflowOverviewEdge extends OverviewLink {
  /** 系统约束线：不对应任务依赖。 */
  dashed?: boolean;
  /** 已经走完或正在走的线加粗着色。 */
  active?: boolean;
  /** 目标正在执行时虚线流动。 */
  animated?: boolean;
  /** 不是首选分支的连线，文字用次要颜色。 */
  muted?: boolean;
}

export interface WorkflowOverviewHandle {
  /** 把视图滚到当前执行中或待处理的节点。 */
  locate: () => void;
}

const ICON = { agent: Bot, route: Split, human: UserRound, experiment: FlaskConical, approval: ShieldCheck, output: PackageCheck } as const;
const ICON_TONE = { agent: "text-primary", route: "text-primary", human: "text-accent-amber", experiment: "text-accent-green" } as const;
// 状态只占一个小圆点的面积，节点本体保持中性。
const DOT: Record<WorkflowState, string> = {
  completed: "bg-accent-green",
  running: "bg-primary",
  blocked: "bg-accent-amber",
  waiting: "bg-subtext",
  optional: "bg-muted",
  stopped: "bg-subtext",
};
const STROKE = { active: "stroke-primary", quiet: "stroke-border" } as const;
const FILL = { active: "fill-primary", quiet: "fill-border" } as const;
const FOCUS = "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-text focus-visible:outline-offset-2";

type Tone = keyof typeof STROKE;

function Wire({ path, tone, dashed, animated, marker }: { path: string; tone: Tone; dashed: boolean; animated: boolean; marker?: string }) {
  return <path d={path} className={`${STROKE[tone]} ${animated ? "workflow-overview-flow" : ""}`} strokeWidth={tone === "active" ? 2 : 1.5} strokeDasharray={dashed && !animated ? "5 4" : undefined} markerEnd={marker} />;
}

export function WorkflowOverview({ nodes, edges, selected, currentIds, onSelect, freezeHeight = false, ref }: {
  nodes: WorkflowOverviewNode[];
  edges: WorkflowOverviewEdge[];
  selected: string | null;
  currentIds: string[];
  onSelect: (id: string) => void;
  /** 详情区展开会挤矮画布：期间沿用展开前的高度，节点不会在点击的瞬间跳动。 */
  freezeHeight?: boolean;
  ref?: Ref<WorkflowOverviewHandle>;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const frozenHeight = useRef(0);
  const measure = () => {
    const element = scrollRef.current;
    if (!element) return;
    const height = element.clientHeight;
    frozenHeight.current = freezeHeight ? frozenHeight.current || height : height;
    setSize({ width: element.clientWidth, height: frozenHeight.current });
  };
  // 首次挂载先量一次再绘制，避免按零尺寸排一帧。
  useLayoutEffect(measure, []);
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [freezeHeight]);

  const layout = useMemo(() => layoutOverview(nodes, edges, size), [nodes, edges, size]);
  const routes = useMemo(() => routeOverview(layout, edges), [layout, edges]);
  const byId = useMemo(() => new Map(edges.map((edge) => [`${edge.source}->${edge.target}`, edge])), [edges]);
  // 一条边道竖线由它的各个依赖共同决定样子：任一条在走就按在走画，全部是约束线才画虚线。
  const trunkEdges = useMemo(() => {
    const grouped = new Map<string, WorkflowOverviewEdge[]>();
    const sources = new Set(layout.lanes.map((lane) => lane.source));
    for (const edge of edges) {
      if (!sources.has(edge.source)) continue;
      const group = grouped.get(edge.source);
      if (group) group.push(edge);
      else grouped.set(edge.source, [edge]);
    }
    return grouped;
  }, [edges, layout.lanes]);
  const markerId = useId().replace(/[^a-zA-Z0-9]/g, "");

  function locate() {
    const element = scrollRef.current;
    const box = layout.boxes.find((candidate) => currentIds.includes(candidate.id));
    if (!element || !box) return;
    element.scrollTo({
      left: layout.offsetX + (box.x + box.width / 2) * layout.scale - element.clientWidth / 2,
      top: layout.offsetY + (box.y + box.height / 2) * layout.scale - element.clientHeight / 2,
      behavior: "smooth",
    });
  }
  useImperativeHandle(ref, () => ({ locate }));

  return <div ref={scrollRef} role="group" aria-label="工作流总览" className="h-full w-full min-w-0 overflow-auto overscroll-contain bg-surface">
    <div className="relative" style={{ width: Math.max(size.width, layout.width * layout.scale), height: Math.max(size.height, layout.height * layout.scale) }}>
      <div className="absolute" style={{ left: layout.offsetX, top: layout.offsetY, width: layout.width, height: layout.height, transform: `scale(${layout.scale})`, transformOrigin: "top left" }}>
        <svg className="absolute inset-0 overflow-visible" width={layout.width} height={layout.height} aria-hidden="true">
          <defs>
            {(Object.keys(FILL) as Tone[]).map((tone) => <marker key={tone} id={`${markerId}-${tone}`} viewBox="0 0 8 8" refX={7} refY={4} markerWidth={8} markerHeight={8} markerUnits="userSpaceOnUse" orient="auto"><path d="M0,0.8L7.4,4L0,7.2Z" className={FILL[tone]} /></marker>)}
          </defs>
          <g fill="none" strokeLinecap="round" strokeLinejoin="round">
            {routes.trunks.map((trunk: OverviewTrunk) => {
              const group = trunkEdges.get(trunk.source) ?? [];
              const tone: Tone = group.some((edge) => edge.active) ? "active" : "quiet";
              // 干线不参与流动动画：它通到最深的目标口为止，最深那段常常没有在走的目标，
              // 虚线流过去就停在半空，看着像没画完。流动只放在终于目标的那几段上。
              return <Wire key={trunk.source} path={trunk.path} tone={tone} dashed={group.length > 0 && group.every((edge) => edge.dashed)} animated={false} />;
            })}
            {routes.edges.map((edge: OverviewRoute) => {
              const link = byId.get(edge.id);
              const tone: Tone = link?.active ? "active" : "quiet";
              return <Wire key={edge.id} path={edge.path} tone={tone} dashed={Boolean(link?.dashed)} animated={Boolean(link?.animated)} marker={`url(#${markerId}-${tone})`} />;
            })}
          </g>
          {routes.edges.flatMap((edge) => {
            if (!edge.label) return [];
            const label = edge.label;
            return <text key={`${edge.id}-label`} x={label.x} y={label.y} textAnchor={label.anchor} dominantBaseline="central" className={byId.get(edge.id)?.muted ? "fill-subtext" : "fill-text"} stroke="var(--surface)" strokeWidth={3} strokeLinejoin="round" style={{ fontSize: 11, paintOrder: "stroke" }}>{label.text}</text>;
          })}
        </svg>
        {nodes.map((node) => {
          const box = layout.boxes.find((candidate) => candidate.id === node.id);
          if (!box) return null;
          const isSelected = selected === node.id;
          const Icon = ICON[node.kind];
          const iconTone = node.kind in ICON_TONE ? ICON_TONE[node.kind as keyof typeof ICON_TONE]
            : node.state === "completed" ? "text-accent-green" : node.state === "blocked" ? "text-accent-amber" : "text-subtext";
          const border = isSelected ? "border-primary ring-2 ring-primary ring-offset-2 ring-offset-surface"
            : node.state === "running" ? "border-primary ring-2 ring-primary/20"
            : node.state === "blocked" ? "border-accent-amber"
            : "border-border hover:border-border-hover-strong";
          const described = node.detail ?? [node.title, node.hint].filter(Boolean).join(" · ");
          const skipped = node.state === "optional";
          const dot = <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${DOT[node.state]} ${node.state === "running" ? "animate-pulse" : ""}`} />;
          const place = { left: box.x, top: box.y, width: box.width, height: box.height };
          if (box.pill) return <button key={node.id} type="button" data-overview-node={node.id} aria-pressed={isSelected} aria-label={described} title={described} onClick={() => onSelect(node.id)} className={`absolute flex items-center gap-1 rounded-full border bg-background px-2.5 text-xs text-text ${border} ${skipped ? "opacity-60" : ""} ${FOCUS}`} style={place}><Icon size={12} className={`shrink-0 ${iconTone}`} aria-hidden="true" /><span className={`truncate ${skipped ? "line-through" : ""}`}>{node.title}</span>{dot}</button>;
          return <button key={node.id} type="button" data-overview-node={node.id} aria-pressed={isSelected} aria-label={described} title={described} onClick={() => onSelect(node.id)} className={`absolute flex flex-col justify-center rounded-md border bg-background px-2 text-start text-text ${border} ${skipped ? "opacity-60" : ""} ${FOCUS}`} style={place}>
            <span className="flex w-full min-w-0 items-center gap-1.5"><Icon size={13} className={`shrink-0 ${iconTone}`} aria-hidden="true" /><strong className={`min-w-0 flex-1 truncate text-xs font-medium leading-4 ${skipped ? "line-through" : ""}`}>{node.title}</strong>{dot}</span>
            {node.hint && <span className="block w-full truncate pl-5 text-xs leading-4 text-subtext">{node.hint}</span>}
          </button>;
        })}
      </div>
    </div>
  </div>;
}
