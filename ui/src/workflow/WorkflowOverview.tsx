// 工作流侧栏的紧凑总览：把当前工作流画成一列自上而下的节点，连线长度随可用高度伸缩。
// 编辑画布负责编排；这里只回答"有哪些节点、大概做什么、走到哪一步"。
import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { Bot, Diamond, Flag, FlaskConical, PackageCheck, Play, ShieldCheck, UserRound } from "lucide-react";
import { m } from "../paraglide/messages.js";
import type { WorkflowState } from "../research";
import { layoutOverview, overviewDisplayLinks, routeOverview, type OverviewItem, type OverviewLink, type OverviewRoute } from "./overview";
import { layoutOverviewElk, type OverviewElkResult } from "./overviewElk";
import "./WorkflowOverview.css";

export interface WorkflowOverviewNode extends OverviewItem {
  kind: "agent" | "route" | "human" | "experiment" | "approval" | "output" | "start" | "end";
  title: string;
  /** 第二行的一句话说明。 */
  hint?: string;
  state: WorkflowState;
  /** 悬停与读屏用的完整说明；不填时用标题加说明。 */
  detail?: string;
}

export interface WorkflowOverviewEdge extends OverviewLink {
  /** 已经走完或正在走的线加粗着色。 */
  active?: boolean;
  /** 目标正在执行时显示流动动画。 */
  animated?: boolean;
  /** 不是首选分支的连线，文字用次要颜色。 */
  muted?: boolean;
}

export interface WorkflowOverviewHandle {
  /** 把视图滚到当前执行中或待处理的节点；指定 id 时滚到该节点（总览↔对话互跳用）。 */
  locate: (target?: string) => void;
}

const ICON = { agent: Bot, route: Diamond, human: UserRound, experiment: FlaskConical, approval: ShieldCheck, output: PackageCheck, start: Play, end: Flag } as const;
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
const STROKE = { active: "stroke-primary", quiet: "stroke-border", back: "stroke-accent-amber" } as const;
const FILL = { active: "fill-primary", quiet: "fill-border", back: "fill-accent-amber" } as const;
const FOCUS = "focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-text focus-visible:outline-offset-2";

type Tone = keyof typeof STROKE;

function Wire({ path, tone, animated, marker }: { path: string; tone: Tone; animated: boolean; marker?: string }) {
  return <path d={path} className={`${STROKE[tone]} ${animated ? "workflow-overview-flow" : ""}`} strokeWidth={tone === "quiet" ? 1.5 : 2} markerEnd={marker} />;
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

  const displayEdges = useMemo(() => overviewDisplayLinks(nodes, edges), [nodes, edges]);
  // 浏览器只展示 ELK 的最终布局；同步旧布局仅用于静态渲染和加载失败时的回退。
  const [computed, setComputed] = useState<OverviewElkResult | null>(() => {
    if (typeof window !== "undefined") return null;
    const layout = layoutOverview(nodes, displayEdges, { width: 0, height: 0 });
    return { layout, routes: routeOverview(layout, displayEdges) };
  });
  useEffect(() => {
    let cancelled = false;
    if (!size.width || !size.height) return () => { cancelled = true; };
    void layoutOverviewElk(nodes, displayEdges, size).then((result) => {
      if (!cancelled) setComputed(result);
    }).catch((error: unknown) => {
      if (cancelled) return;
      console.error("Failed to compute workflow overview ELK layout", error);
      const layout = layoutOverview(nodes, displayEdges, size);
      setComputed({ layout, routes: routeOverview(layout, displayEdges) });
    });
    return () => { cancelled = true; };
  }, [nodes, displayEdges, size]);
  const layout = computed?.layout;
  const routes = computed?.routes;
  const byId = useMemo(() => new Map(edges.map((edge) => [`${edge.source}->${edge.target}`, edge])), [edges]);
  const markerId = useId().replace(/[^a-zA-Z0-9]/g, "");

  // 布局是异步算的：外部定位常早于 ELK 完成，先把请求挂起，布局就绪后补滚一次。
  const pendingLocate = useRef<string | null>(null);
  function locate(target?: string) {
    const element = scrollRef.current;
    if (!element || !layout) {
      pendingLocate.current = target ?? "";
      return;
    }
    const box = target ? layout.boxes.find((candidate) => candidate.id === target) : layout.boxes.find((candidate) => currentIds.includes(candidate.id));
    if (!box) return;
    pendingLocate.current = null;
    element.scrollTo({
      left: layout.offsetX + (box.x + box.width / 2) * layout.scale - element.clientWidth / 2,
      top: layout.offsetY + (box.y + box.height / 2) * layout.scale - element.clientHeight / 2,
      behavior: "smooth",
    });
  }
  useEffect(() => {
    if (!layout || pendingLocate.current === null) return;
    const target = pendingLocate.current;
    pendingLocate.current = null;
    locate(target === "" ? undefined : target);
  });
  useImperativeHandle(ref, () => ({ locate }));

  return <div ref={scrollRef} role="group" aria-label={m.wf_ov_aria()} aria-busy={!layout} className="h-full w-full min-w-0 overflow-auto overscroll-contain bg-surface">
    <div className="relative" style={{ width: Math.max(size.width, (layout?.width ?? 0) * (layout?.scale ?? 1)), height: Math.max(size.height, (layout?.height ?? 0) * (layout?.scale ?? 1)) }}>
      {layout && routes && <div className="absolute" style={{ left: layout.offsetX, top: layout.offsetY, width: layout.width, height: layout.height, transform: `scale(${layout.scale})`, transformOrigin: "top left" }}>
        <svg className="absolute inset-0 overflow-visible" width={layout.width} height={layout.height} aria-hidden="true">
          <defs>
            {(Object.keys(FILL) as Tone[]).map((tone) => <marker key={tone} id={`${markerId}-${tone}`} viewBox="0 0 8 8" refX={7} refY={4} markerWidth={8} markerHeight={8} markerUnits="userSpaceOnUse" orient="auto"><path d="M0,0.8L7.4,4L0,7.2Z" className={FILL[tone]} /></marker>)}
          </defs>
          <g fill="none" strokeLinecap="round" strokeLinejoin="round">
            {routes.edges.map((edge: OverviewRoute) => {
              const link = byId.get(edge.id);
              const tone: Tone = edge.backward ? "back" : link?.active ? "active" : "quiet";
              return <Wire key={edge.id} path={edge.path} tone={tone} animated={Boolean(link?.animated)} marker={`url(#${markerId}-${tone})`} />;
            })}
          </g>
          {routes.edges.flatMap((edge) => {
            if (!edge.label) return [];
            const label = edge.label;
            return <text key={`${edge.id}-label`} x={label.x} y={label.y} textAnchor={label.anchor} dominantBaseline="central" className={edge.backward ? "fill-accent-amber" : byId.get(edge.id)?.muted ? "fill-subtext" : "fill-text"} stroke="var(--surface)" strokeWidth={3} strokeLinejoin="round" style={{ fontSize: 11, paintOrder: "stroke" }}>{label.text}</text>;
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
      </div>}
    </div>
  </div>;
}
