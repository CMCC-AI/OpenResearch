// 一键整理：按依赖把画布节点重新分层排齐。
//
// 方向固定自上而下——画布卡片的目标/来源端点都在上下边，横排会让 smoothstep 绕回去。
// 同层排序交给 ELK 的 layered 算法（侧栏总览 overviewElk.ts 已经在用同一份依赖），
// 行列位置在这里按真实卡片尺寸重排，规则参考同类产品：n8n 的 Tidy up 按依赖分层、
// 把位置对齐到网格、整组搬动分组框；Dify 的分支围绕父节点纵向展开；Activepieces 的
// 「流程沿 y、分支沿 x」也是这套竖排坐标。
// 整理只重算坐标，不连线、不改依赖，随时可以撤销。
import type { ElkExtendedEdge, ElkNode } from "elkjs/lib/elk.bundled.js";
import { approvalGateId, DELIVERY_GATE_ID, SCOPE_GATE_ID, type FlowPoint, type WorkflowFrame, type WorkflowSystemLink, type WorkflowTask } from "./model.ts";

export interface TidySize {
  width: number;
  height: number;
}

export interface TidyBox extends TidySize {
  id: string;
}

export interface TidyInput {
  tasks: Pick<WorkflowTask, "id" | "dependsOn" | "requiresApproval">[];
  /** 画布上手动拉出的系统连线；只参与排布，不写回。 */
  systemLinks?: WorkflowSystemLink[];
  /** 阶段分组框：没有成员关系，只按“整理前框住了哪些节点”推断归属。 */
  frames?: WorkflowFrame[];
  /** 节点实测尺寸（React Flow 量到的当前渲染尺寸）；量不到的按默认卡片尺寸补。 */
  sizes?: Record<string, TidySize>;
  /** 整理前的坐标：用来保留整张图原来的左上角，整理后不会整体跳到原点。 */
  positions?: Record<string, FlowPoint>;
}

export interface TidyResult {
  positions: Record<string, FlowPoint>;
  frames: WorkflowFrame[];
}

/** 卡片默认尺寸：真实高度随简报行数变化，量不到时按两行简报估。 */
const CARD_SIZE = { width: 256, height: 132 };
/** 系统环节（G1/G4/检查点）比任务卡片略高：多一行说明和一行状态。 */
const GATE_SIZE = { width: 256, height: 148 };
/** 层间距与同层间距：给 smoothstep 的折弯、箭头和分组框的边留出位置。 */
const LAYER_GAP = 88;
const PEER_GAP = 48;
const PADDING = 40;
/** 画布背景是 20px 点阵：坐标对齐后，手动拖动和看图都更容易对齐。 */
const GRID = 20;
/** 分组框包住节点后留的边：顶部多留一点给标题条。 */
const FRAME_PAD = { x: 24, top: 36, bottom: 24 };

type LayoutEdge = { source: string; target: string };

/** 交给 ELK 的节点：任务与它们的检查点。G1/G4 不进来，由 placeGate 单独放在首尾。 */
export function tidyLayoutNodes(tasks: TidyInput["tasks"], sizes: Record<string, TidySize> = {}): TidyBox[] {
  const nodes: TidyBox[] = [];
  for (const task of tasks) {
    nodes.push({ id: task.id, ...(sizes[task.id] ?? CARD_SIZE) });
    if (task.requiresApproval) nodes.push({ id: approvalGateId(task.id), ...(sizes[approvalGateId(task.id)] ?? GATE_SIZE) });
  }
  return nodes;
}

/**
 * 排布用的连线：任务依赖 + 手动连的系统线。
 *
 * G1/G4 的线故意不进 ELK：它们是没有后继（G4）或没有前驱（G1）的端点，
 * layered 会为了缩短这些边把同层节点推散（实测叶子会被推下一整层）。
 * 首尾两个固定环节由 placeGate 单独放到图的上边和下边。
 */
export function tidyLayoutEdges(tasks: TidyInput["tasks"], systemLinks: WorkflowSystemLink[] = []): LayoutEdge[] {
  const edges = new Map<string, LayoutEdge>();
  const add = (source: string, target: string) => {
    if (source === target || source === DELIVERY_GATE_ID || target === DELIVERY_GATE_ID || source === SCOPE_GATE_ID || target === SCOPE_GATE_ID) return;
    edges.set(`${source}->${target}`, { source, target });
  };
  for (const task of tasks) {
    for (const dependency of task.dependsOn) add(dependency, task.id);
    if (task.requiresApproval) add(task.id, approvalGateId(task.id));
  }
  for (const link of systemLinks) add(link.source, link.target);
  return [...edges.values()];
}

/**
 * 分组框跟着内容走：整理前框住哪些节点，整理后就按这些节点的新包围盒重新包边。
 * 空分组框原地不动——用户可能刚建好框还往里拖节点，不该被整理挪走。
 */
export function wrapFrames(frames: WorkflowFrame[], nodes: TidyBox[], before: Record<string, FlowPoint>, after: Record<string, FlowPoint>): WorkflowFrame[] {
  return frames.map((frame) => {
    const inside = nodes.filter((node) => {
      const position = before[node.id];
      if (!position) return false;
      const centerX = position.x + node.width / 2;
      const centerY = position.y + node.height / 2;
      return centerX >= frame.x && centerX <= frame.x + frame.width && centerY >= frame.y && centerY <= frame.y + frame.height;
    });
    if (!inside.length) return frame;
    const left = Math.min(...inside.map((node) => after[node.id].x));
    const top = Math.min(...inside.map((node) => after[node.id].y));
    const right = Math.max(...inside.map((node) => after[node.id].x + node.width));
    const bottom = Math.max(...inside.map((node) => after[node.id].y + node.height));
    return {
      ...frame,
      x: left - FRAME_PAD.x,
      y: top - FRAME_PAD.top,
      width: Math.max(160, right - left + FRAME_PAD.x * 2),
      height: Math.max(120, bottom - top + FRAME_PAD.top + FRAME_PAD.bottom),
    };
  });
}

/** elkjs 的 layout 返回值只带 children；单独写窄一点，避免为了迁就它的 any 类型放宽整份文件。 */
type ElkLayoutResult = { children?: ElkNode[] };
type ElkEngine = { layout: (graph: ElkNode) => Promise<ElkLayoutResult> };

let enginePromise: Promise<ElkEngine> | undefined;

/** 生成流程开始时就预载排布引擎：几秒后出稿时能立刻排版，画布不会先闪一版网格坐标。 */
export function preloadWorkflowLayout(): void {
  void elkEngine();
}

/** ELK 体积不小，按需加载一次，和侧栏总览一样只在真正整理时付这份成本。 */
function elkEngine() {
  return (enginePromise ??= import("elkjs/lib/elk.bundled.js").then(({ default: ELK }) => new ELK() as ElkEngine));
}

async function layoutInElk(nodes: TidyBox[], edges: LayoutEdge[]) {
  const graph: ElkNode = {
    id: "workflow-canvas",
    layoutOptions: {
      "org.eclipse.elk.algorithm": "org.eclipse.elk.layered",
      "org.eclipse.elk.direction": "DOWN",
      // 连线由 React Flow 自己画成 smoothstep；这里用正交路由只是为了按真实折弯留出层间空隙。
      "org.eclipse.elk.edgeRouting": "ORTHOGONAL",
      "org.eclipse.elk.padding": `[top=${PADDING},left=${PADDING},bottom=${PADDING},right=${PADDING}]`,
      "org.eclipse.elk.spacing.nodeNode": String(PEER_GAP),
      "org.eclipse.elk.spacing.edgeNode": "20",
      "org.eclipse.elk.spacing.edgeEdge": "12",
      "org.eclipse.elk.layered.spacing.nodeNodeBetweenLayers": String(LAYER_GAP),
      "org.eclipse.elk.layered.spacing.edgeNodeBetweenLayers": "24",
      "org.eclipse.elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
      "org.eclipse.elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
      "org.eclipse.elk.layered.cycleBreaking.strategy": "DEPTH_FIRST",
      // 同层顺序尽量沿用任务在草稿里的声明顺序：分流节点的几个去向按连线先后排开，不会左右乱跳。
      "org.eclipse.elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      "org.eclipse.elk.layered.mergeEdges": "false",
    },
    children: nodes.map((node) => ({ id: node.id, width: node.width, height: node.height })),
    edges: edges.map((edge) => ({ id: `${edge.source}->${edge.target}`, sources: [edge.source], targets: [edge.target] }) as ElkExtendedEdge),
  };
  const laidOut = await (await elkEngine()).layout(graph);
  return (laidOut.children ?? []).map((child) => ({
    id: child.id,
    x: child.x ?? 0,
    y: child.y ?? 0,
    width: child.width ?? 0,
    height: child.height ?? 0,
  }));
}


/**
 * 按依赖层把节点排成一行行。
 *
 * 层的判定用最长路径（和 graph.ts 的运行视图一致）：带人工确认的任务，下游从检查点之后
 * 再算一层，所以下游会落在检查点下面，而不是和检查点挤在同一行。
 * 行高取该层最高的一张卡片，层与层之间留 LAYER_GAP；同一行内部沿用 ELK 给的左右次序，
 * 再用统一的 PEER_GAP 把这一行重新居中——ELK 的 spacing 选项在这个版本里没生效，
 * 默认只留 20px，卡片会挤在一起。
 */
function placeRows(nodes: TidyBox[], tasks: TidyInput["tasks"], edges: LayoutEdge[], boxes: Map<string, { x: number }>): { x: Map<string, number>; y: Map<string, number> } {
  const checkpoint = new Map(tasks.filter((task) => task.requiresApproval).map((task) => [task.id, approvalGateId(task.id)]));
  const incoming = new Map<string, Set<string>>();
  for (const edge of edges) {
    // 任务指向自己检查点的那条边不能重定向：否则检查点的入边来源变成它自己，
    // 分层时它永远等不到自己，兜底逻辑会把整张图压平到第一层。
    const redirected = checkpoint.get(edge.source);
    const source = redirected !== undefined && redirected !== edge.target ? redirected : edge.source;
    if (!incoming.has(edge.target)) incoming.set(edge.target, new Set());
    incoming.get(edge.target)!.add(source);
  }
  const rank = new Map<string, number>();
  const pending = new Set(nodes.map((node) => node.id));
  while (pending.size) {
    let advanced = false;
    for (const id of pending) {
      const sources = [...(incoming.get(id) ?? [])].filter((source) => pending.has(source));
      if (sources.length) continue;
      rank.set(id, Math.max(-1, ...[...(incoming.get(id) ?? [])].map((source) => rank.get(source) ?? 0)) + 1);
      pending.delete(id);
      advanced = true;
    }
    // 成环的残留（连线阶段本应挡住）直接放到第一层，不让整理卡死。
    if (!advanced) { for (const id of pending) rank.set(id, 0); break; }
  }
  const rows = new Map<number, TidyBox[]>();
  for (const node of nodes) {
    const value = rank.get(node.id) ?? 0;
    if (!rows.has(value)) rows.set(value, []);
    rows.get(value)!.push(node);
  }
  const x = new Map<string, number>();
  const y = new Map<string, number>();
  let cursor = 0;
  for (const value of [...rows.keys()].sort((a, b) => a - b)) {
    const row = rows.get(value)!;
    for (const node of row) y.set(node.id, cursor);
    cursor += Math.max(...row.map((node) => node.height)) + LAYER_GAP;
    // 同一行按 ELK 的横向次序排开，再按统一间距重新居中到 ELK 原本那一行的中心。
    const sorted = [...row].sort((a, b) => (boxes.get(a.id)?.x ?? 0) - (boxes.get(b.id)?.x ?? 0));
    const span = sorted.reduce((sum, node) => sum + node.width, 0) + PEER_GAP * (sorted.length - 1);
    const firstLeft = boxes.get(sorted[0].id)?.x ?? 0;
    const lastBox = sorted.at(-1)!;
    const center = (firstLeft + (boxes.get(lastBox.id)?.x ?? firstLeft) + lastBox.width) / 2;
    let left = center - span / 2;
    for (const node of sorted) {
      x.set(node.id, left);
      left += node.width + PEER_GAP;
    }
  }
  return { x, y };
}

export async function tidyWorkflowLayout(input: TidyInput): Promise<TidyResult> {
  const before = input.positions ?? {};
  if (!input.tasks.length) return { positions: {}, frames: input.frames ?? [] };
  const sizes = input.sizes ?? {};
  const nodes = tidyLayoutNodes(input.tasks, sizes);
  const systemLinks = (input.systemLinks ?? []).filter((link) => link.source !== DELIVERY_GATE_ID && link.target !== DELIVERY_GATE_ID);
  const edges = tidyLayoutEdges(input.tasks, systemLinks);
  const boxes = await layoutInElk(nodes, edges);
  // 保留任务区原来的左上角：整理后 fitView 会重新取景，但节点不会整体跳到原点。
  // 锚点只按任务算，G1/G4 每次相对任务重新放，反复整理不会整体上下漂。
  const placed = input.tasks.filter((task) => before[task.id]);
  const anchorX = placed.length ? Math.min(...placed.map((task) => before[task.id].x)) : 0;
  const anchorY = placed.length ? Math.min(...placed.map((task) => before[task.id].y)) : 0;
  // 行列位置：ELK 负责同层排序（减少连线交叉），行高和间距按真实卡片尺寸重排。
  const rowPlacement = placeRows(nodes, input.tasks, edges, new Map(boxes.map((box) => [box.id, box])));
  const left = Math.min(...rowPlacement.x.values());
  const top = Math.min(...rowPlacement.y.values());
  const positions: Record<string, FlowPoint> = {};
  for (const box of boxes) {
    positions[box.id] = {
      x: snap((rowPlacement.x.get(box.id) ?? 0) - left + anchorX),
      y: snap((rowPlacement.y.get(box.id) ?? 0) - top + anchorY),
    };
  }
  const scopeSize = sizes[SCOPE_GATE_ID] ?? GATE_SIZE;
  const deliverySize = sizes[DELIVERY_GATE_ID] ?? GATE_SIZE;
  const scope = placeGate(scopeSize, positions, gateSources(input.tasks, systemLinks, SCOPE_GATE_ID), sizes, "above");
  const delivery = placeGate(deliverySize, positions, gateSources(input.tasks, systemLinks, DELIVERY_GATE_ID), sizes, "below");
  if (scope) positions[SCOPE_GATE_ID] = scope;
  if (delivery) positions[DELIVERY_GATE_ID] = delivery;
  const all: TidyBox[] = [...nodes];
  if (scope) all.push({ id: SCOPE_GATE_ID, ...scopeSize });
  if (delivery) all.push({ id: DELIVERY_GATE_ID, ...deliverySize });
  return { positions, frames: wrapFrames(input.frames ?? [], all, before, positions) };
}

/**
 * 首尾固定环节该对齐到哪些任务：手动线优先（G1 连出去的任务 / 连进 G4 的任务），
 * 没有手动线就按默认语义取起始任务和结尾任务。
 */
function gateSources(tasks: TidyInput["tasks"], systemLinks: WorkflowSystemLink[], gate: string): TidyInput["tasks"] {
  const linked = new Set(systemLinks.filter((link) => (gate === SCOPE_GATE_ID ? link.source : link.target) === gate).map((link) => (gate === SCOPE_GATE_ID ? link.target : link.source)));
  if (linked.size) return tasks.filter((task) => linked.has(task.id));
  const dependedOn = new Set(tasks.flatMap((task) => task.dependsOn));
  return gate === SCOPE_GATE_ID ? tasks.filter((task) => !task.dependsOn.length) : tasks.filter((task) => !dependedOn.has(task.id));
}

/**
 * G1/G4 放在整张图的上方/下方，横向居中在它的来源之间。
 * 首尾环节不参与分层，也就不会因为“往它收线”把同层任务推散。
 */
function placeGate(size: TidySize, positions: Record<string, FlowPoint>, sources: TidyInput["tasks"], sizes: Record<string, TidySize>, side: "above" | "below"): FlowPoint | null {
  const known = sources.map((task) => task.id).filter((taskId) => positions[taskId]);
  if (!known.length) return null;
  const points = known.map((taskId) => positions[taskId]);
  const centers = known.map((taskId, index) => points[index].x + (sizes[taskId] ?? CARD_SIZE).width / 2);
  const x = snap((Math.min(...centers) + Math.max(...centers)) / 2 - size.width / 2);
  if (side === "above") return { x, y: snap(Math.min(...points.map((point) => point.y)) - LAYER_GAP - size.height) };
  const bottoms = known.map((taskId, index) => points[index].y + (sizes[taskId] ?? CARD_SIZE).height);
  return { x, y: snap(Math.max(...bottoms) + LAYER_GAP) };
}

function snap(value: number): number {
  // `|| 0` 是为了把 -0 归一成 0：坐标是 -0 时取模会得到 -0，测试和调试看着都别扭。
  return Math.round(value / GRID) * GRID || 0;
}
