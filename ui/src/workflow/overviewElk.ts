import { m as msg } from "../paraglide/messages.js";
import type { ElkEdgeSection, ElkExtendedEdge, ElkNode, ElkPoint } from "elkjs/lib/elk.bundled.js";
import { overviewDisplayLinks, overviewLabelWidth, overviewMetrics, overviewRanks, type OverviewItem, type OverviewLabel, type OverviewLayout, type OverviewLink, type OverviewRoute } from "./overview.ts";

export interface OverviewElkResult {
  layout: OverviewLayout;
  routes: { edges: OverviewRoute[] };
}

const LAYER_GAP = 48;
const LABEL_HEIGHT = 14;

async function createElk() {
  const { default: ELK } = await import("elkjs/lib/elk.bundled.js");
  return new ELK();
}

let elkPromise: ReturnType<typeof createElk> | undefined;

function elk() {
  return (elkPromise ??= createElk());
}

function splinePath(section: ElkEdgeSection): string {
  const points = [section.startPoint, ...(section.bendPoints ?? []), section.endPoint];
  let path = `M${pointText(points[0])}`;
  for (let index = 1; index < points.length; index += 3) {
    const remaining = points.length - index;
    if (remaining === 1) {
      path += `L${pointText(points[index])}`;
    } else if (remaining === 2) {
      path += `Q${pointText(points[index])} ${pointText(points[index + 1])}`;
    } else {
      path += `C${pointText(points[index])} ${pointText(points[index + 1])} ${pointText(points[index + 2])}`;
    }
  }
  return path;
}

function fallbackPath(source: ElkNode, target: ElkNode): string {
  return `M${source.x! + source.width! / 2},${source.y! + source.height!}L${target.x! + target.width! / 2},${target.y!}`;
}

function labelOf(edge: ElkExtendedEdge, fallback: string | undefined): OverviewLabel | undefined {
  const text = edge.labels?.[0]?.text ?? fallback;
  if (!text) return undefined;
  const label = edge.labels?.[0];
  if (label?.x !== undefined && label.y !== undefined) return { text, x: label.x + label.width! / 2, y: label.y + label.height! / 2, anchor: "middle" };
  const section = edge.sections?.[0];
  return section ? { text, x: (section.startPoint.x + section.endPoint.x) / 2, y: (section.startPoint.y + section.endPoint.y) / 2, anchor: "middle" } : undefined;
}

function pointText(point: ElkPoint): string {
  return `${Math.round(point.x * 100) / 100},${Math.round(point.y * 100) / 100}`;
}

export async function layoutOverviewElk(sourceItems: OverviewItem[], sourceLinks: OverviewLink[], viewport: { width: number; height: number }): Promise<OverviewElkResult> {
  const items = sourceItems;
  const links = overviewDisplayLinks(items, sourceLinks).filter((link) => items.some((item) => item.id === link.source) && items.some((item) => item.id === link.target));
  const ranks = overviewRanks(items, links);
  const widest = Math.max(1, ...Array.from(new Set(ranks.values())).map((rank) => [...ranks.values()].filter((value) => value === rank).length));
  const m = overviewMetrics;
  const cardWidth = Math.min(m.card.maxWidth, Math.max(m.card.minWidth, (Math.max(0, viewport.width) / m.minScale - 2 * m.pad - (widest - 1) * m.columnGap) / widest));
  const graph: ElkNode = {
    id: "workflow-overview",
    layoutOptions: {
      "org.eclipse.elk.algorithm": "org.eclipse.elk.layered",
      "org.eclipse.elk.direction": "DOWN",
      "org.eclipse.elk.edgeRouting": "SPLINES",
      "org.eclipse.elk.padding": `[top=${m.pad},left=${m.pad},bottom=${m.pad},right=${m.pad}]`,
      "org.eclipse.elk.spacing.nodeNode": String(m.columnGap),
      "org.eclipse.elk.spacing.edgeEdge": "12",
      "org.eclipse.elk.spacing.edgeNode": "12",
      "org.eclipse.elk.spacing.edgeLabel": "4",
      "org.eclipse.elk.layered.spacing.nodeNodeBetweenLayers": String(LAYER_GAP),
      "org.eclipse.elk.layered.mergeEdges": "false",
      "org.eclipse.elk.layered.mergeHierarchyEdges": "false",
      "org.eclipse.elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
    },
    children: items.map((item) => ({
      id: item.id,
      width: item.pill ? m.pill.width : cardWidth,
      height: item.pill ? m.pill.height : m.card.height,
    })),
    edges: links.map((link) => {
      const id = `${link.source}->${link.target}`;
      const backward = ranks.get(link.target)! <= ranks.get(link.source)!;
      const text = link.label?.trim() || (backward ? msg.wf_overview_loop_back() : "");
      return {
        id,
        sources: [link.source],
        targets: [link.target],
        layoutOptions: text ? { "org.eclipse.elk.edgeLabels.placement": "CENTER" } : undefined,
        labels: text ? [{ text, width: overviewLabelWidth(text), height: LABEL_HEIGHT }] : undefined,
      };
    }),
  };
  const laidOut = await (await elk()).layout(graph);
  const children = laidOut.children ?? [];
  const boxes = children.map((node) => ({
    id: node.id,
    row: ranks.get(node.id) ?? 0,
    x: node.x ?? 0,
    y: node.y ?? 0,
    width: node.width ?? cardWidth,
    height: node.height ?? m.card.height,
    pill: Boolean(items.find((item) => item.id === node.id)?.pill),
  }));
  const rowYs = [...new Set(boxes.map((box) => box.y))].sort((a, b) => a - b);
  const rows = rowYs.map((y) => ({ y, height: Math.max(...boxes.filter((box) => box.y === y).map((box) => box.height)) }));
  const width = laidOut.width ?? Math.max(...boxes.map((box) => box.x + box.width)) + m.pad;
  const height = laidOut.height ?? Math.max(...boxes.map((box) => box.y + box.height)) + m.pad;
  const viewWidth = Math.max(0, viewport.width);
  const viewHeight = Math.max(0, viewport.height);
  const scale = Math.min(1, viewWidth / width, viewHeight / height);
  const normalizedScale = Math.max(m.minScale, scale);
  const layout: OverviewLayout = {
    width,
    height,
    scale: normalizedScale,
    offsetX: Math.max(0, (viewWidth - width * normalizedScale) / 2),
    offsetY: Math.max(0, (viewHeight - height * normalizedScale) / 2),
    gap: LAYER_GAP,
    rows,
    boxes,
    channels: [],
    columns: boxes.length ? { left: Math.min(...boxes.map((box) => box.x)), right: Math.max(...boxes.map((box) => box.x + box.width)) } : { left: 0, right: 0 },
    lanes: [],
    backLanes: [],
    ranks,
  };
  const childById = new Map(children.map((node) => [node.id, node]));
  const edges = (laidOut.edges ?? []).map((edge) => {
    const [source, target] = [edge.sources[0], edge.targets[0]];
    const sourceNode = childById.get(source)!;
    const targetNode = childById.get(target)!;
    const link = links.find((candidate) => candidate.source === source && candidate.target === target);
    const backward = ranks.get(target)! <= ranks.get(source)!;
    return {
      id: edge.id!,
      source,
      target,
      backward: backward || undefined,
      path: edge.sections?.length
        ? edge.sections.map(splinePath).join("")
        : fallbackPath(sourceNode, targetNode),
      label: labelOf(edge, link?.label?.trim() || (backward ? msg.wf_overview_loop_back() : undefined)),
    } satisfies OverviewRoute;
  });
  return { layout, routes: { edges } };
}
