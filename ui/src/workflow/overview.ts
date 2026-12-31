// 工作流侧栏紧凑总览的布局计算：纯函数，不依赖 React。
// 侧栏只有一列多宽，放不下编辑画布那种大卡片，所以这里单独排一版：节点保持可读大小，
// 按执行先后自上而下分层，同一层的节点居中并排。行与行之间的距离（也就是连线的长短）
// 按可用高度自动伸缩：放不下就先压到下限，再把整张图缩小到不低于 minScale，仍放不下就交给滚动。
// 跨行依赖不穿过中间的节点，每条依赖各自占用一条边道，并从上游连续画到目标箭头。
// 回边单独走最右侧的琥珀色通道，不与向前依赖共用边道。

import { m } from "../paraglide/messages.js";

export interface OverviewItem {
  id: string;
  /** 细条节点：比卡片矮，所在行与上下行贴得更近。 */
  pill?: boolean;
}

export interface OverviewLink {
  source: string;
  target: string;
  /** 连线上的文字（分流分支名）。 */
  label?: string;
}

export interface OverviewBox {
  id: string;
  row: number;
  x: number;
  y: number;
  width: number;
  height: number;
  pill: boolean;
}

/** 一条前向跨行依赖的独立边道。 */
export interface OverviewLane {
  id: string;
  source: string;
  target: string;
  top: number;
  bottom: number;
  x: number;
}

export interface OverviewLayout {
  /** 内容尺寸（布局像素，缩放前），含四周留白。 */
  width: number;
  height: number;
  /** 整体缩放：宽或高放不下时缩小，但不低于下限。 */
  scale: number;
  /** 缩放后的内容左上角在可用区域里的位置，放得下时居中。 */
  offsetX: number;
  offsetY: number;
  /** 行与行之间的距离。 */
  gap: number;
  rows: { y: number; height: number }[];
  boxes: OverviewBox[];
  /** channels[k] 是第 k 行上方的连线通道；最后一项在最后一行下方。 */
  channels: number[];
  /** 节点所在列区域的左右边界；边道在这两条线的外侧。 */
  columns: { left: number; right: number };
  lanes: OverviewLane[];
  /** 每条回边独占一条最右侧通道，避免回边与向前依赖汇成一条线。 */
  backLanes: { id: string; x: number }[];
  ranks: Map<string, number>;
}

export interface OverviewLabel {
  text: string;
  x: number;
  y: number;
  anchor: "start" | "middle" | "end";
}

export interface OverviewRoute {
  id: string;
  source: string;
  target: string;
  path: string;
  /** 指向同层或上层的回边：独立边道与颜色，箭头仍落在目标顶部。 */
  backward?: boolean;
  label?: OverviewLabel;
}

export const overviewMetrics = {
  pad: 12,
  card: { height: 40, minWidth: 104, maxWidth: 240 },
  pill: { width: 100, height: 24 },
  columnGap: 16,
  gap: { min: 20, rest: 44, max: 80 },
  pillGapWeight: 0.75,
  lane: { pitch: 6, margin: 8 },
  minScale: 0.85,
};

const LABEL_FONT = 11;
const LABEL_GAP = 5;
/** 带分支名的通道至少留这么高，文字才不会贴到上下两张卡片上。 */
const LABEL_CHANNEL = 28;
const JUNCTION_CHANNEL = 36;
const JUNCTION_PITCH = 8;
const PORT_SPREAD = 72;
const CORNER = 6;

type Point = { x: number; y: number };
type Side = "left" | "right";

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** 每个节点所在的行：比它最晚完成的上游再往下一行；成环时按声明顺序解开一个节点，剩余的反向依赖画成回边。 */
export function overviewRanks(items: OverviewItem[], links: OverviewLink[]): Map<string, number> {
  const known = new Set(items.map((item) => item.id));
  const parents = new Map<string, string[]>();
  for (const { source, target } of links) {
    if (!known.has(source) || !known.has(target)) continue;
    const list = parents.get(target);
    if (list) list.push(source);
    else parents.set(target, [source]);
  }
  const ranks = new Map<string, number>();
  const remaining = new Set(known);
  while (remaining.size) {
    let advanced = false;
    for (const id of known) {
      if (!remaining.has(id)) continue;
      const deps = parents.get(id) ?? [];
      if (deps.some((parent) => remaining.has(parent))) continue;
      ranks.set(id, Math.max(-1, ...deps.map((parent) => ranks.get(parent) ?? -1)) + 1);
      remaining.delete(id);
      advanced = true;
    }
    if (!advanced) {
      const id = [...known].find((candidate) => remaining.has(candidate))!;
      const resolved = (parents.get(id) ?? []).filter((parent) => !remaining.has(parent));
      ranks.set(id, Math.max(-1, ...resolved.map((parent) => ranks.get(parent) ?? -1)) + 1);
      remaining.delete(id);
    }
  }
  return ranks;
}

/** 省略已经由其他前向路径表达的重复依赖；回边和原始数据都保留。 */
export function overviewDisplayLinks(items: OverviewItem[], links: OverviewLink[]): OverviewLink[] {
  const ranks = overviewRanks(items, links);
  const forward = links.flatMap((link, index) => {
    const from = ranks.get(link.source);
    const to = ranks.get(link.target);
    return from !== undefined && to !== undefined && to > from ? [{ ...link, index, from, to }] : [];
  });
  const redundant = new Set<number>();
  for (const edge of forward) {
    const pending = [edge.source];
    const seen = new Set<string>();
    while (pending.length && !redundant.has(edge.index)) {
      const current = pending.shift()!;
      for (const candidate of forward) {
        if (candidate.index === edge.index || candidate.source !== current) continue;
        if (candidate.target === edge.target) {
          redundant.add(edge.index);
          break;
        }
        if (candidate.to > edge.to || seen.has(candidate.target)) continue;
        seen.add(candidate.target);
        pending.push(candidate.target);
      }
    }
  }
  return links.filter((_, index) => !redundant.has(index));
}

/**
 * 给每条跨行依赖分配独立边道。区间不重叠的依赖可以复用同一位置；
 * 优先从上游与目标偏向的那一侧绕，分不出偏向时用占用少的一侧，让两侧均衡。
 */
function placeLanes(ranks: Map<string, number>, members: string[][], links: OverviewLink[]): { id: string; source: string; target: string; top: number; bottom: number; side: Side; index: number }[] {
  // 节点在一行里的相对位置（0 最左，1 最右）；独占一行时没有偏向。
  const leanOf = (id: string): number | null => {
    const ids = members[ranks.get(id)!];
    return ids.length > 1 ? ids.indexOf(id) / (ids.length - 1) : null;
  };
  // 两条边道占用的行数区间有交集时不能共用位置，否则竖线会叠在一起。
  const overlaps = (a: { top: number; bottom: number }, b: { top: number; bottom: number }) => a.top < b.bottom && a.bottom > b.top;
  const used: { side: Side; index: number; top: number; bottom: number }[] = [];
  const placed: { id: string; source: string; target: string; top: number; bottom: number; side: Side; index: number }[] = [];
  for (const { source, target } of links) {
    const from = ranks.get(source);
    const to = ranks.get(target);
    // 紧邻的两行直接连；回边另有独立通道。
    if (from === undefined || to === undefined || to <= from || to - from === 1) continue;
    const span = { top: from, bottom: to };
    const leans = [source, target].map(leanOf).filter((lean): lean is number => lean !== null);
    const average = leans.length ? leans.reduce((sum, value) => sum + value, 0) / leans.length : null;
    const busy = (side: Side) => used.filter((entry) => entry.side === side && overlaps(span, entry)).length;
    const balanced = busy("left") <= busy("right") ? "left" : "right";
    const side: Side = average === null || Math.abs(average - 0.5) < 1e-6 ? balanced : average < 0.5 ? "left" : "right";
    let index = 0;
    while (used.some((entry) => entry.side === side && entry.index === index && overlaps(span, entry))) index += 1;
    used.push({ side, index, ...span });
    placed.push({ id: `${source}->${target}`, source, target, ...span, side, index });
  }
  return placed;
}

export function layoutOverview(items: OverviewItem[], links: OverviewLink[], viewport: { width: number; height: number }): OverviewLayout {
  const m = overviewMetrics;
  const ranks = overviewRanks(items, links);
  const pillOf = new Map(items.map((item) => [item.id, Boolean(item.pill)]));
  const members: string[][] = [];
  for (const item of items) {
    const rank = ranks.get(item.id)!;
    (members[rank] ??= []).push(item.id);
  }
  const heightOf = (id: string) => (pillOf.get(id) ? m.pill.height : m.card.height);
  const rowHeight = members.map((ids) => Math.max(0, ...ids.map(heightOf)));
  const pillRow = members.map((ids) => ids.every((id) => pillOf.get(id)));
  // 细条行只是行进中的确认点，和上下行贴得更近，不占整段连线。
  const weights = members.slice(1).map((_, index) => (pillRow[index] || pillRow[index + 1] ? m.pillGapWeight : 1));
  // 分支名和多路分汇合都需要额外通道高度，文字与错开的水平线才不会贴到节点。
  const labeled = members.slice(1).map((_, index) => links.some((link) => ranks.get(link.target) === index + 1 && link.label?.trim()));
  const junction = members.slice(1).map((_, index) => links.filter((link) => ranks.get(link.source) === index && ranks.get(link.target) === index + 1).length > 1);
  const channelOf = (index: number, gap: number) => Math.max(weights[index] * gap, labeled[index] ? LABEL_CHANNEL : 0, junction[index] ? JUNCTION_CHANNEL : 0);
  const gapHeight = (gap: number) => weights.reduce((sum, _, index) => sum + channelOf(index, gap), 0);
  const placed = placeLanes(ranks, members, links);
  const backward = links.filter((link) => {
    const from = ranks.get(link.source);
    const to = ranks.get(link.target);
    return from !== undefined && to !== undefined && to <= from;
  });
  // 每侧的边道数取最大编号加一：区间不重叠的依赖共用同一条边道。
  const laneWidth = (side: Side) => {
    const count = Math.max(0, ...placed.filter((lane) => lane.side === side).map((lane) => lane.index + 1));
    return count ? m.lane.margin + count * m.lane.pitch : 0;
  };
  const laneLeft = laneWidth("left");
  const forwardRight = laneWidth("right");
  const backWidth = backward.length ? m.lane.margin + backward.length * m.lane.pitch : 0;
  const laneRight = forwardRight + backWidth;
  const widest = Math.max(1, ...members.map((ids) => ids.length));
  const viewWidth = Math.max(0, viewport.width);
  const viewHeight = Math.max(0, viewport.height);
  // 让最宽一行在缩放下限以内放得下：按下限缩放时的可用宽度反推卡片宽度。
  const baseWidth = clamp((viewWidth / m.minScale - 2 * m.pad - laneLeft - laneRight - (widest - 1) * m.columnGap) / widest, m.card.minWidth, m.card.maxWidth);
  const spanWith = (ids: string[], card: number) => ids.reduce((sum, id) => sum + (pillOf.get(id) ? m.pill.width : card), 0) + (ids.length - 1) * m.columnGap;
  const columnsWidth = Math.max(0, ...members.map((ids) => spanWith(ids, baseWidth)));
  // 节点少的行把卡片放宽到占满这一行：单节点的行最宽，标题和说明能多露出几个字。
  const widths = members.map((ids) => {
    const cards = ids.filter((id) => !pillOf.get(id)).length;
    const card = cards ? Math.min(m.card.maxWidth, (columnsWidth - (ids.length - 1) * m.columnGap - (ids.length - cards) * m.pill.width) / cards) : 0;
    return ids.map((id) => (pillOf.get(id) ? m.pill.width : card));
  });
  const rowWidth = (index: number) => widths[index].reduce((sum, value) => sum + value, 0) + (members[index].length - 1) * m.columnGap;
  const width = 2 * m.pad + laneLeft + columnsWidth + laneRight;
  const nodesHeight = rowHeight.reduce((sum, value) => sum + value, 0) + 2 * m.pad;
  // 高度按"行距压到下限"时最紧凑的样子估，这样得出的缩放不会让行距低于下限。
  const tightest = nodesHeight + gapHeight(m.gap.min);
  const scale = clamp(Math.min(1, viewWidth / width, viewHeight / tightest), m.minScale, 1);
  // 解出行距：通道总高随行距单调上涨，二分找到正好装满可用高度的那一档；装不下就停在下限。
  let gap = m.gap.rest;
  if (weights.length) {
    const available = viewHeight / scale - nodesHeight;
    let low = m.gap.min;
    let high = m.gap.max;
    if (gapHeight(high) <= available) gap = high;
    else if (gapHeight(low) < available) {
      for (let step = 0; step < 40; step++) {
        gap = (low + high) / 2;
        if (gapHeight(gap) < available) low = gap;
        else high = gap;
      }
      gap = (low + high) / 2;
    } else gap = low;
  }

  const rows: OverviewLayout["rows"] = [];
  const boxes: OverviewBox[] = [];
  const channels = [m.pad / 2];
  let y = m.pad;
  members.forEach((ids, index) => {
    rows.push({ y, height: rowHeight[index] });
    let x = m.pad + laneLeft + (columnsWidth - rowWidth(index)) / 2;
    ids.forEach((id, position) => {
      boxes.push({ id, row: index, x, y, width: widths[index][position], height: heightOf(id), pill: Boolean(pillOf.get(id)) });
      x += widths[index][position] + m.columnGap;
    });
    y += rowHeight[index];
    if (index < members.length - 1) {
      const distance = channelOf(index, gap);
      channels.push(y + distance / 2);
      y += distance;
    }
  });
  const height = y + m.pad;
  channels.push(y + m.pad / 2);
  const lanes = placed.map((lane): OverviewLane => ({
    id: lane.id,
    source: lane.source,
    target: lane.target,
    top: lane.top,
    bottom: lane.bottom,
    x: lane.side === "left"
      ? m.pad + laneLeft - m.lane.margin / 2 - lane.index * m.lane.pitch
      : m.pad + laneLeft + columnsWidth + m.lane.margin / 2 + lane.index * m.lane.pitch,
  }));
  const backLanes = backward.map((link, index) => ({
    id: `${link.source}->${link.target}`,
    x: m.pad + laneLeft + columnsWidth + forwardRight + m.lane.margin / 2 + index * m.lane.pitch,
  }));
  return {
    width,
    height,
    scale,
    offsetX: Math.max(0, (viewWidth - width * scale) / 2),
    offsetY: Math.max(0, (viewHeight - height * scale) / 2),
    gap,
    rows,
    boxes,
    channels,
    columns: { left: m.pad + laneLeft, right: m.pad + laneLeft + columnsWidth },
    lanes,
    backLanes,
    ranks,
  };
}

/** 连线文字的宽度估算：全角字符按一个字宽，其余按 0.58 个字宽；含左右留白。 */
export function overviewLabelWidth(text: string, fontSize = LABEL_FONT): number {
  let width = 0;
  for (const char of text) width += /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/.test(char) ? fontSize : fontSize * 0.58;
  return Math.ceil(width + 8);
}

/** 把折线的拐角改成圆角；拐点两侧的线段很短时圆角随之变小，压得很紧的行距里不会鼓包。 */
function pathOf(points: Point[]): string {
  const n = (value: number) => Math.round(value * 2) / 2;
  let d = `M${n(points[0].x)},${n(points[0].y)}`;
  for (let index = 1; index < points.length; index++) {
    const previous = points[index - 1];
    const current = points[index];
    const next = points[index + 1];
    if (!next) {
      d += `L${n(current.x)},${n(current.y)}`;
      break;
    }
    const inX = current.x - previous.x;
    const inY = current.y - previous.y;
    const inLength = Math.hypot(inX, inY);
    const outX = next.x - current.x;
    const outY = next.y - current.y;
    const outLength = Math.hypot(outX, outY);
    // 共线或长度为零的线段不拐弯。
    if (!inLength || !outLength || Math.abs(inX * outY - inY * outX) < 1e-6) continue;
    const radius = Math.min(CORNER, inLength / 2, outLength / 2);
    d += `L${n(current.x - (inX / inLength) * radius)},${n(current.y - (inY / inLength) * radius)}Q${n(current.x)},${n(current.y)} ${n(current.x + (outX / outLength) * radius)},${n(current.y + (outY / outLength) * radius)}`;
  }
  return d;
}

/**
 * 连线文字的位置。横向线段够长时放在线段中间，否则贴在落向目标的那段竖线旁边，
 * 并让开文字背后的那段横线。
 */
function placeLabel(layout: OverviewLayout, text: string | undefined, span: { from: number; to: number } | null, y: number, drop: number): OverviewLabel | undefined {
  const trimmed = text?.trim();
  if (!trimmed) return undefined;
  const width = overviewLabelWidth(trimmed);
  if (span && Math.abs(span.to - span.from) >= width + 12) return { text: trimmed, x: (span.from + span.to) / 2, y, anchor: "middle" };
  const right: OverviewLabel = { text: trimmed, x: drop + LABEL_GAP, y, anchor: "start" };
  const left: OverviewLabel = { text: trimmed, x: drop - LABEL_GAP, y, anchor: "end" };
  // 先争取留在节点所在的列区域里，不压到两侧的边道线上；哪边空得多放哪边。
  const inside = (label: OverviewLabel) => (label.anchor === "start" ? label.x + width <= layout.columns.right : label.x - width >= layout.columns.left);
  const insideEdge = (label: OverviewLabel) => (label.anchor === "start" ? label.x + width <= layout.width - overviewMetrics.pad : label.x - width >= overviewMetrics.pad);
  const order = inside(right) ? [right, left] : inside(left) ? [left, right] : insideEdge(right) ? [right, left] : [left, right];
  return order[0];
}

/** 按布局把每条依赖画成连续路径；多路分汇合使用不同端口与通道，箭头互不重叠。 */
export function routeOverview(layout: OverviewLayout, links: OverviewLink[]): { edges: OverviewRoute[] } {
  const boxes = new Map(layout.boxes.map((box) => [box.id, box]));
  const lanes = new Map(layout.lanes.map((lane) => [lane.id, lane]));
  const backLanes = new Map(layout.backLanes.map((lane) => [lane.id, lane]));
  const channel = (row: number) => layout.channels[clamp(row, 0, layout.channels.length - 1)];
  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const link of links) {
    if (!boxes.has(link.source) || !boxes.has(link.target) || layout.ranks.get(link.target)! <= layout.ranks.get(link.source)!) continue;
    const id = `${link.source}->${link.target}`;
    outgoing.set(link.source, [...(outgoing.get(link.source) ?? []), id]);
    incoming.set(link.target, [...(incoming.get(link.target) ?? []), id]);
  }
  const portX = (box: OverviewBox, group: string[] | undefined, id: string) => {
    const centre = box.x + box.width / 2;
    if (!group || group.length < 2) return centre;
    const index = group.indexOf(id);
    const spread = Math.min(PORT_SPREAD, box.width * 0.6);
    return centre + (index - (group.length - 1) / 2) * spread / (group.length - 1);
  };
  const staggered = (y: number, group: string[] | undefined, id: string) => {
    if (!group || group.length < 2) return y;
    const pitch = Math.min(JUNCTION_PITCH, 16 / (group.length - 1));
    return y + (group.indexOf(id) - (group.length - 1) / 2) * pitch;
  };
  const edges: OverviewRoute[] = [];
  for (const link of links) {
    const source = boxes.get(link.source);
    const target = boxes.get(link.target);
    if (!source || !target) continue;
    const id = `${link.source}->${link.target}`;
    const centreStart = { x: source.x + source.width / 2, y: source.y + source.height };
    const centreEnd = { x: target.x + target.width / 2, y: target.y };
    const sourceRank = layout.ranks.get(link.source)!;
    const targetRank = layout.ranks.get(link.target)!;
    if (targetRank <= sourceRank) {
      const lane = backLanes.get(id)!;
      const below = channel(sourceRank + 1);
      const above = channel(targetRank);
      edges.push({
        id,
        source: link.source,
        target: link.target,
        backward: true,
        path: pathOf([centreStart, { x: centreStart.x, y: below }, { x: lane.x, y: below }, { x: lane.x, y: above }, { x: centreEnd.x, y: above }, centreEnd]),
        label: { text: link.label?.trim() || m.wf_overview_loop_back(), x: (centreStart.x + lane.x) / 2, y: below, anchor: "middle" },
      });
      continue;
    }
    const out = outgoing.get(link.source);
    const into = incoming.get(link.target);
    const start = { x: portX(source, out, id), y: centreStart.y };
    const end = { x: portX(target, into, id), y: centreEnd.y };
    const lane = targetRank - sourceRank === 1 ? undefined : lanes.get(id);
    if (!lane) {
      // 分叉按出口组错开，汇合按入口组错开；单线仍使用通道中央。
      const group = into && into.length > 1 ? into : out;
      const y = staggered(channel(targetRank), group, id);
      const straight = Math.abs(start.x - end.x) < 0.5;
      const shared = (out?.length ?? 0) > 1 || (into?.length ?? 0) > 1;
      edges.push({
        id,
        source: link.source,
        target: link.target,
        path: pathOf(straight ? [start, end] : [start, { x: start.x, y }, { x: end.x, y }, end]),
        label: placeLabel(layout, link.label, shared || straight ? null : { from: start.x, to: end.x }, y, end.x),
      });
      continue;
    }
    // 跨行依赖从上游一路画到目标，整条路径只用一个终点箭头。
    const below = staggered(channel(sourceRank + 1), out, id);
    const above = staggered(channel(targetRank), into, id);
    edges.push({
      id,
      source: link.source,
      target: link.target,
      path: pathOf([start, { x: start.x, y: below }, { x: lane.x, y: below }, { x: lane.x, y: above }, { x: end.x, y: above }, end]),
      label: placeLabel(layout, link.label, null, above, end.x),
    });
  }
  return { edges };
}
