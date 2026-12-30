import { m } from "../paraglide/messages.js";
import { currentDecisions, researchDeliveryConfirmed, type ResearchStudy, type WorkflowState } from "../research.ts";
import { approvalGateId, DELIVERY_GATE_ID, SCOPE_GATE_ID, type FlowPoint, type WorkflowSystemLink, type WorkflowTask } from "./model.ts";

// 冒号不属于合法任务 ID；展示节点沿用 positions 保存，不进入 tasks 或批准范围。
export const systemNodeIds = { input: ":system:input", scope: SCOPE_GATE_ID, delivery: DELIVERY_GATE_ID, output: ":system:output" };
export const approvalNodeId = approvalGateId;

export interface SystemNodeData extends Record<string, unknown> {
  kind: "input" | "approval" | "output" | "start" | "end";
  title: string;
  description: string;
  gate?: string;
  taskId?: string;
  label: string;
  state?: WorkflowState;
  /** 手动连线的方向：固定在画布上的 G1 只能连出去，G4 只能连进来；任务检查点自动接进链路，不带手动连接手柄。 */
  connect?: "out" | "in" | "both";
}

export interface WorkflowGraphEdge {
  id: string;
  source: string;
  target: string;
  // 只有原有任务依赖可编辑，展示端点和实际依赖分开记录。
  dependency?: { source: string; target: string };
  /** 研究负责人手动连出的系统环节连线（G1/检查点 → 任务、任务 → G4/检查点）：可删可改接，只表达画布上的先后。 */
  systemLink?: WorkflowSystemLink;
}

/** 首尾两个逻辑节点的说明集中在这里：画布渲染共用这份说明，避免两处文案漂移。
 *  它们是纯展示的研究开始/研究结束标记，帮助理解编排，不参与执行，也没有任何确认功能。 */
function fixedChainCatalog(): { id: string; data: SystemNodeData }[] {
  return [
    { id: systemNodeIds.scope, data: { kind: "start", title: m.wf_sys_start_title(), description: m.wf_sys_start_desc(), label: m.wf_sys_start_label() } },
    { id: systemNodeIds.delivery, data: { kind: "end", title: m.wf_sys_end_title(), description: m.wf_sys_end_desc(), label: m.wf_sys_end_label() } },
    { id: systemNodeIds.output, data: { kind: "output", title: m.wf_sys_output_title(), description: m.wf_sys_output_desc(), label: m.wf_sys_output_label() } },
  ];
}

export interface WorkflowGraphOptions {
  /** 固定链路渲染策略：G1、G4 在编辑画布与运行视图都固定渲染（首尾各一，不可删除）。
   *  "always"（默认，运行视图）额外渲染研究交付；G1/G4 只作首尾标记，不带自动连线——
   *  起点任务没有入线、终点任务没有出线，先后顺序已由任务间依赖线表达；
   *  "never"（编辑画布）G1/G4 不带自动连线，只画研究负责人手动连出的线，研究交付只在运行视图出现。
   *  两种模式下，开过确认的任务都自动接上 任务→检查点→下游 的线，检查点不悬空。 */
  fixedChain?: "always" | "never";
  /** 编辑画布上系统环节的手动连线；只在 fixedChain:"never" 时生效，运行视图始终画完整链路。 */
  systemLinks?: WorkflowSystemLink[];
}

export function buildWorkflowGraph(tasks: WorkflowTask[], positions: Record<string, FlowPoint>, options: WorkflowGraphOptions = {}) {
  const taskPositions = tasks.map((task, index) => positions[task.id] ?? { x: (index % 3) * 320, y: Math.floor(index / 3) * 380 });
  const minX = Math.min(0, ...taskPositions.map((p) => p.x));
  const minY = Math.min(0, ...taskPositions.map((p) => p.y));
  const maxY = Math.max(0, ...taskPositions.map((p) => p.y));
  const occupied = taskPositions.map((p) => ({ ...p, height: 180 }));
  const systemNodes: { id: string; position: FlowPoint; data: SystemNodeData }[] = [];
  function add(id: string, fallback: FlowPoint, data: SystemNodeData) {
    let position = positions[id];
    if (!position) {
      position = { ...fallback };
      while (occupied.some((p) => Math.abs(p.x - position!.x) < 280 && position!.y < p.y + p.height + 20 && position!.y + 140 > p.y - 20)) position.y += 180;
    }
    occupied.push({ ...position, height: 140 });
    systemNodes.push({ id, position, data });
  }
  const chainAlways = (options.fixedChain ?? "always") === "always";
  // 研究交付是运行时生成的结果出口，编辑画布不放置它；旧草稿里的坐标继续留给运行视图定位。
  const outputRendered = chainAlways;
  const fixedData = new Map(fixedChainCatalog().map((node) => [node.id, node.data]));
  // 旧 :system:input 坐标可继续读取保存；运行输入来自当前聊天，不再生成可见输入节点。
  // G1/G4 固定在画布首尾：编辑画布与运行视图都渲染，缺坐标时按任务包围盒给出默认位置。
  add(systemNodeIds.scope, { x: minX, y: minY - 180 }, fixedData.get(systemNodeIds.scope)!);
  for (const [index, task] of tasks.entries()) {
    if (task.requiresApproval) add(approvalNodeId(task.id), { x: taskPositions[index].x, y: taskPositions[index].y + 200 }, {
      kind: "approval", title: m.wf_sys_approval_title(), description: m.wf_sys_approval_desc({ taskId: task.id }), gate: `G5:${task.id}`, taskId: task.id, label: m.wf_sys_approval_label(),
    });
  }
  add(systemNodeIds.delivery, { x: minX, y: maxY + 400 }, fixedData.get(systemNodeIds.delivery)!);
  // 研究交付只挂在运行视图的研究结束下方，沿用草稿里保存的坐标。
  if (outputRendered) add(systemNodeIds.output, { x: minX, y: (systemNodes.at(-1)?.position.y ?? maxY + 400) + 180 }, fixedData.get(systemNodeIds.output)!);

  const edges: WorkflowGraphEdge[] = [];
  function edge(source: string, target: string, dependency?: WorkflowGraphEdge["dependency"], systemLink?: WorkflowSystemLink) {
    edges.push({
      id: dependency ? `${dependency.source}->${dependency.target}` : `:system:${source}->${target}`,
      source,
      target,
      dependency,
      systemLink,
    });
  }
  const byId = new Map(tasks.map((task) => [task.id, task]));
  // G1/G4 只作首尾标记，不画扇出扇入线：没有入线的任务就是起点、没有出线的任务就是终点，
  // 连线只保留有真实语义的两种——任务间依赖（顺序）和检查点（人工确认后放行）。
  for (const task of tasks) {
    for (const source of task.dependsOn) {
      // 开过确认的任务，出线画在它的检查点上（运行视图与编辑画布一致）：
      // 检查点串在链路里，不是孤岛；编辑画布里这条线的 dependency 仍记真实任务依赖。
      const via = byId.get(source)?.requiresApproval ? approvalNodeId(source) : source;
      edge(via, task.id, { source, target: task.id });
    }
    if (task.requiresApproval) edge(task.id, approvalNodeId(task.id));
  }
  if (outputRendered) edge(systemNodeIds.delivery, systemNodeIds.output);
  // 手动连线两端都在画布上才画：任务被删后，残留的记录不凭空画出线来；固定环节始终算在。
  // 检查点已自动接进链路、不再接受手动连线，旧草稿里残留的检查点手动线不再渲染。
  if (!chainAlways) {
    const onCanvas = (id: string) => byId.has(id) || id === systemNodeIds.scope || id === systemNodeIds.delivery;
    for (const link of options.systemLinks ?? []) {
      if (onCanvas(link.source) && onCanvas(link.target)) edge(link.source, link.target, undefined, link);
    }
  }
  return { systemNodes, edges, taskPositions };
}

/** 运行视图只读现有决定；草稿绝不显示“已批准”。 */
export function systemNodeForStudy(data: SystemNodeData, study: ResearchStudy): SystemNodeData {
  const tasks = study.plans.at(-1)?.tasks ?? [];
  const task = data.taskId ? tasks.find((item) => item.id === data.taskId) : undefined;
  const decisions = currentDecisions(study);
  const decision = [...decisions].reverse().find((item) => item.gate === data.gate && (!task || taskScopeMatches(item.scope, task.id, task.summary, task.artifacts)));
  let state: WorkflowState = "waiting";
  let label = data.kind === "input" ? m.wf_sys_state_from_study() : data.kind === "output" ? m.wf_sys_state_await_delivery() : m.wf_sys_state_await_item();
  if (data.kind === "input") state = "completed";
  // 逻辑起点：研究已登记即为已开跑；它是展示标记，不代表任何人工确认。
  if (data.kind === "start") { state = "completed"; label = m.wf_sys_state_started(); }
  if (decision) {
    state = decision.status === "approved" ? "completed" : "blocked";
    label = decision.status === "approved" ? m.wf_sys_state_approved() : decision.status === "rejected" ? m.wf_sys_state_rejected() : m.wf_sys_state_await_you();
  }
  if (task && task.state !== "completed") { state = "waiting"; label = m.wf_sys_state_await_task(); }
  if (data.kind === "end" || data.kind === "output") {
    const delivered = researchDeliveryConfirmed(study);
    if (delivered) {
      state = "completed";
      label = data.kind === "output" ? m.wf_sys_state_delivered_out() : m.wf_sys_state_delivered_end();
    } else if (data.kind === "end") {
      state = "waiting";
      label = m.wf_sys_state_await_all();
    }
    if (study.evidenceReviewRequired || study.deliveryError) { state = "blocked"; label = study.evidenceReviewRequired ? m.wf_sys_state_review_changed() : m.wf_sys_state_delivery_blocked(); }
  }
  if (study.status === "stopped" && state !== "completed") { state = "stopped"; label = m.wf_sys_state_stopped(); }
  return { ...data, state, label };
}

function taskScopeMatches(scope: string, id: string, summary: string | null, artifacts: { path: string; sha256: string; bytes: number }[]): boolean {
  try {
    const parsed = JSON.parse(scope);
    return parsed.taskId === id && parsed.summary === summary && Array.isArray(parsed.artifacts) && parsed.artifacts.length === artifacts.length
      && parsed.artifacts.every((item: { path: string; sha256: string; bytes: number }, index: number) => item.path === artifacts[index].path && item.sha256 === artifacts[index].sha256 && item.bytes === artifacts[index].bytes);
  } catch { return false; }
}
