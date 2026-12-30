import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { Background, Controls, ReactFlow, type Connection, type Edge, type EdgeChange, type NodeChange, type ReactFlowInstance } from "@xyflow/react";
import { Bot, Check, FileText, FlaskConical, Frame, GitBranch, Info, LayoutGrid, Plus, ShieldCheck, Sparkles, Split, Trash2, UserRound, Users } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { Button, Spinner, Tooltip } from "../components/ui";
import { SwitchIndicator } from "../components/ui/Switch";
import { polishRouteCriteria } from "../api";
import { useLocale } from "../locale";
import { addAgentTask, addExperimentTask, addHumanTask, addRouteTask, addWorkflowFrame, connectWorkflowTasks, isAgentRoute, isApprovalGateId, reconnectWorkflowTasks, removeWorkflowFrame, removeWorkflowTask, updateWorkflowFrame, upstreamTaskOutputs, workflowExpertIds, APPROVAL_GATE_PREFIX, MAX_REWORK, type FlowPoint, type FlowViewport, type WorkflowAgent, type WorkflowDraftInput, type WorkflowDraftIssue, type WorkflowFrame, type WorkflowIssueBadge, type WorkflowTask } from "./model";
import { tidyWorkflowLayout } from "./tidy";
import { approvalNodeId, buildWorkflowGraph, systemNodeIds } from "./graph";
import type { SystemNode } from "./SystemNode";
import { AGENT_MIME, EXPERIMENT_MIME, FRAME_MIME, HUMAN_MIME, ROUTE_MIME, routeConditionText } from "./canvasText";
import { agentAvatarSrc } from "./agentAvatar";
import { agentDisplay } from "./agentDisplay";
import type { AgentNode, ExperimentNode, FrameNode, HumanNode, RouteNode, WorkflowCanvasNode } from "./canvasNodes";
import { workflowNodeTypes } from "./canvasNodeTypes";
import { EmptyHint, FormSection } from "./formParts";
import { WorkflowEdge, type WorkflowInsertKind } from "./WorkflowEdge";

const FRAME_PREFIX = "frame:";
const nodeTypes = workflowNodeTypes;
const edgeTypes = { workflow: WorkflowEdge };


// 面板里的字段说明不铺开：标签保持一句话，细节挂到问号上，hover 或键盘聚焦时展开。
function FieldLabel({ children, hint }: { children: ReactNode; hint: string }) {
  return <span className="flex items-center gap-1">{children}<Tooltip content={hint}><Info size={13} className="text-subtext" aria-hidden="true" /></Tooltip></span>;
}

// 属性面板头部与画布节点卡同一套解剖：类型色图标块 + 类型小字 + 标题，选中的节点在两处长得一样；
// 删除是低频操作，弱化成右上角小图标，悬停才显红。标题与副文案由调用方以 children 传入，方便测试与读屏直接读到。
function InspectorHeader({ icon, hue, onDelete, deleteLabel, children }: {
  icon: ReactNode;
  /** 类型专属色 CSS 变量，如 var(--primary)；类型小字与图标块共用画布节点卡的 --wf-hue 通道。 */
  hue: string;
  onDelete?: () => void;
  deleteLabel?: string;
  children: ReactNode;
}) {
  return <div className="flex items-start gap-2.5" style={{ "--wf-hue": hue } as CSSProperties}>
    <span className="wf-node-icon wf-node-hue-tile flex h-7 w-7 shrink-0 items-center justify-center rounded-md" aria-hidden="true">{icon}</span>
    <div className="min-w-0 flex-1">{children}</div>
    {onDelete && deleteLabel && <button
      type="button"
      aria-label={deleteLabel}
      title={deleteLabel}
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-subtext transition-colors hover:bg-danger-hover hover:text-accent-red focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-text focus-visible:outline-offset-2"
      onClick={onDelete}
    ><Trash2 size={14} /></button>}
  </div>;
}

// 上游产物勾选行：沿用 Agents 抽屉的「无边框列表行 + 行尾圆形勾选」——文件图标点题，
// 路径单行截断，选中只由行尾勾选表达；整行都是点击目标。
function OutputCheckRow({ output, checked, onToggle }: { output: string; checked: boolean; onToggle: (checked: boolean) => void }) {
  return <label className={`agent-toggle-row capability-card${checked ? " is-checked" : ""}`} title={output}>
    <input type="checkbox" className="peer sr-only" checked={checked} onChange={(event) => onToggle(event.target.checked)} />
    <FileText size={14} aria-hidden="true" className="shrink-0 text-subtext" />
    <span className="min-w-0 flex-1 truncate font-mono text-xs text-text">{output}</span>
    <span aria-hidden="true" className="agent-toggle-check"><Check size={9} strokeWidth={2.75} /></span>
  </label>;
}

// 画布默认无校验问题：共享同一空数组引用，避免 useMemo 依赖抖动。
const NO_ISSUES: WorkflowDraftIssue[] = [];

// 校验问题按任务/连线归堆：同键多条问题累加计数，原因逐条留作悬浮文案。
function accumulateIssue(map: Map<string, WorkflowIssueBadge>, key: string, message: string) {
  const entry = map.get(key);
  if (entry) {
    entry.count += 1;
    entry.messages.push(message);
  } else {
    map.set(key, { count: 1, messages: [message] });
  }
}

export function WorkflowCanvas({ draft, agents, onChange, preview = false, issues = NO_ISSUES, focusNode = null, onAddAgents, onRemoveAgent }: {
  draft: WorkflowDraftInput;
  agents: WorkflowAgent[];
  onChange: (draft: WorkflowDraftInput) => void;
  /** 生成中的只读预览：禁止拖拽/连线/删除，也不写回草稿。 */
  preview?: boolean;
  /** 设计校验问题：能定位到任务/连线的，在画布上红标出来。 */
  issues?: WorkflowDraftIssue[];
  /** 弹窗「定位」请求：选中问题节点并取景；token 变化让同一节点可重复定位。 */
  focusNode?: { id: string; token: number } | null;
  onAddAgents?: () => void;
  onRemoveAgent?: (agent: WorkflowAgent) => void;
}) {
  const [selected, setSelected] = useState<string | null>(null);
  // 连线选中态由受控组件自己保存：点选实线后按 Delete，React Flow 才知道要删哪些依赖线。
  const [selectedEdges, setSelectedEdges] = useState<Set<string>>(() => new Set());
  // 悬停中的连线：中点「+」插入按钮渲染在边分组之外，:hover 够不到，由画布层跟踪后随 data 下发。
  const [hoveredEdge, setHoveredEdge] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dropActive, setDropActive] = useState(false);
  // 右键连线的小菜单：记录边 id 与画布内坐标；实线给删除项，虚线只提示不可删。
  const [edgeMenu, setEdgeMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  // 拖动中的节点坐标只留在画布本地：节点照常跟手，但不写回草稿，也不触发
  // 父级编辑器（页头、节点库、属性面板）重渲染和自动保存；松手才落一次。
  const [dragPositions, setDragPositions] = useState<Record<string, FlowPoint>>({});
  const dragPositionsRef = useRef<Record<string, FlowPoint>>({});
  const updateDragPositions = (update: (current: Record<string, FlowPoint>) => Record<string, FlowPoint>) => {
    const next = update(dragPositionsRef.current);
    dragPositionsRef.current = next;
    setDragPositions(next);
  };
  const canvasRef = useRef<HTMLDivElement | null>(null);
  // 点菜单外、按 Esc、拖动画布时收起菜单。
  useEffect(() => {
    if (!edgeMenu) return;
    const close = (event: PointerEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-edge-menu]")) return;
      setEdgeMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setEdgeMenu(null);
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [edgeMenu]);
  const viewportDirty = useRef(false);
  const flowRef = useRef<ReactFlowInstance<WorkflowCanvasNode> | null>(null);
  // 生成预览每长出一个节点就重新装下整张图：fitView 只在挂载时生效，靠这里补。
  useEffect(() => {
    if (!preview || draft.tasks.length === 0) return;
    void flowRef.current?.fitView({ padding: 0.1, duration: 200 });
  }, [preview, draft.tasks.length]);
  // 弹窗「定位」：选中问题节点并把它取景到画布中央；rAF 等一帧让选中先落，取景量到真实高度。
  useEffect(() => {
    if (!focusNode) return;
    setSelected(focusNode.id);
    const frame = window.requestAnimationFrame(() => { void flowRef.current?.fitView({ nodes: [{ id: focusNode.id }], padding: 0.25, duration: 300, maxZoom: 1 }); });
    return () => window.cancelAnimationFrame(frame);
  }, [focusNode]);
  // 固定确认环节（G1/G4）始终铺在画布首尾，不可删除；研究交付只在运行视图出现。
  // 画布上的系统环节默认都不带线，只画研究负责人手动连出的线。
  const graph = useMemo(() => buildWorkflowGraph(draft.tasks, draft.positions, { fixedChain: "never", systemLinks: draft.systemLinks }), [draft.tasks, draft.positions, draft.systemLinks]);
  const agentNames = useMemo(() => new Map(agents.map((agent) => [agent.id, agent.name])), [agents]);
  // 校验问题按任务/连线归堆：注入节点与边的 data，红标角标与悬浮原因都从这里来。
  const issuesByTask = useMemo(() => {
    const map = new Map<string, WorkflowIssueBadge>();
    for (const issue of issues) for (const taskId of issue.taskIds ?? []) accumulateIssue(map, taskId, issue.message);
    return map;
  }, [issues]);
  const issuesByEdge = useMemo(() => {
    const map = new Map<string, WorkflowIssueBadge>();
    for (const issue of issues) if (issue.edge) accumulateIssue(map, `${issue.edge.source}->${issue.edge.target}`, issue.message);
    return map;
  }, [issues]);
  const panelAgents = useMemo(() => {
    const selectedIds = new Set(workflowExpertIds(draft));
    return agents.filter((agent) => selectedIds.has(agent.id));
  }, [draft, agents]);
  // AI 润色是异步请求：结果回来时按发起时的分流 id 写回最新草稿，不用过期的闭包。
  const locale = useLocale();
  const latestDraft = useRef(draft);
  latestDraft.current = draft;
  // 一键整理：按依赖重新分层，规则见 tidy.ts。整理会覆盖研究负责人手摆的坐标，
  // 所以留一个撤销窗口；和 n8n 的 Tidy up 一样对齐网格、把分组框当整体一起搬。
  const [tidying, setTidying] = useState(false);
  const [tidyOffer, setTidyOffer] = useState(0);
  const [fitToken, setFitToken] = useState(0);
  const tidyUndo = useRef<{ positions: Record<string, FlowPoint>; frames: WorkflowFrame[]; viewport: FlowViewport | null } | null>(null);
  useEffect(() => {
    if (!tidyOffer) return;
    const timer = window.setTimeout(() => { tidyUndo.current = null; setTidyOffer(0); }, 8000);
    return () => window.clearTimeout(timer);
  }, [tidyOffer]);
  // 坐标换掉之后补一次取景：fitView 只在挂载时生效，命令式调用要等新坐标渲染完。
  useEffect(() => {
    if (!fitToken) return;
    const frame = window.requestAnimationFrame(() => { void flowRef.current?.fitView({ padding: 0.12, minZoom: 0.4, duration: 300 }); });
    return () => window.cancelAnimationFrame(frame);
  }, [fitToken]);

  async function tidyLayout() {
    if (tidying) return;
    setError(null);
    setTidying(true);
    try {
      // 用画布实测尺寸：卡片高度随简报行数变，按默认值估会让同层节点贴在一起。
      const sizes: Record<string, { width: number; height: number }> = {};
      for (const node of flowRef.current?.getNodes() ?? []) {
        const width = node.measured?.width ?? node.width;
        const height = node.measured?.height ?? node.height;
        if (width && height) sizes[node.id] = { width, height };
      }
      const current = latestDraft.current;
      const result = await tidyWorkflowLayout({
        tasks: current.tasks,
        systemLinks: current.systemLinks,
        frames: current.frames,
        sizes,
        positions: current.positions,
      });
      tidyUndo.current = { positions: current.positions, frames: current.frames ?? [], viewport: current.viewport ?? null };
      // 视口一起清掉：刷新后按新坐标重新自适应，而不是停在整理前的缩放位置。
      onChange({ ...current, positions: result.positions, frames: result.frames, viewport: null });
      setTidyOffer((count) => count + 1);
      setFitToken((token) => token + 1);
    } catch (cause) {
      console.error("Failed to tidy workflow layout", cause);
      setError(m.wf_cv_tidy_err());
    } finally {
      setTidying(false);
    }
  }

  function undoTidy() {
    const snapshot = tidyUndo.current;
    if (!snapshot) return;
    tidyUndo.current = null;
    setTidyOffer(0);
    onChange({ ...latestDraft.current, positions: snapshot.positions, frames: snapshot.frames, viewport: snapshot.viewport });
    if (snapshot.viewport) {
      const viewport = snapshot.viewport;
      window.requestAnimationFrame(() => { void flowRef.current?.setViewport(viewport); });
    }
  }

  const baseNodes = useMemo<WorkflowCanvasNode[]>(() => [
    // 分组框最先入列：相同层级下先入列的节点画在下层，框垫在任务节点下面。
    ...(draft.frames ?? []).map((frame): FrameNode => ({
      id: `${FRAME_PREFIX}${frame.id}`,
      type: "frame",
      position: { x: frame.x, y: frame.y },
      width: frame.width,
      height: frame.height,
      zIndex: 0,
      ariaLabel: m.wf_cv_aria_frame({ title: frame.title }),
      deletable: true,
      data: {
        frameId: frame.id,
        title: frame.title,
        onChange: (update) => onChange(updateWorkflowFrame(draft, frame.id, update)),
        onDelete: () => {
          onChange(removeWorkflowFrame(draft, frame.id));
          setSelected(null);
        },
      },
    })),
    ...draft.tasks.map((task): AgentNode | RouteNode | HumanNode | ExperimentNode => {
      if (task.kind === "route") {
        return {
          id: task.id,
          type: "route",
          position: graph.taskPositions[draft.tasks.indexOf(task)],
          ariaLabel: m.wf_cv_aria_route({ id: task.id }),
          data: {
            taskId: task.id,
            brief: task.brief,
            condition: routeConditionText(task),
            agent: isAgentRoute(task),
            errors: issuesByTask.get(task.id),
            onDelete: () => {
              onChange(removeWorkflowTask(draft, task.id));
              setSelected(null);
            },
          },
        };
      }
      if (task.kind === "experiment") {
        return {
          id: task.id,
          type: "experiment",
          position: graph.taskPositions[draft.tasks.indexOf(task)],
          ariaLabel: m.wf_cv_aria_exp({ id: task.id }),
          data: {
            taskId: task.id,
            brief: task.brief,
            outputCount: task.outputs.length,
            dependencyCount: task.dependsOn.length,
            errors: issuesByTask.get(task.id),
            onDelete: () => {
              onChange(removeWorkflowTask(draft, task.id));
              setSelected(null);
            },
          },
        };
      }
      if (task.kind === "human") {
        return {
          id: task.id,
          type: "human",
          position: graph.taskPositions[draft.tasks.indexOf(task)],
          ariaLabel: m.wf_cv_aria_human({ id: task.id }),
          data: {
            taskId: task.id,
            brief: task.brief,
            output: task.outputs[0] ?? m.wf_cv_output_fallback(),
            dependencyCount: task.dependsOn.length,
            errors: issuesByTask.get(task.id),
            onDelete: () => {
              onChange(removeWorkflowTask(draft, task.id));
              setSelected(null);
            },
          },
        };
      }
      return {
        id: task.id,
        type: "agent",
        position: graph.taskPositions[draft.tasks.indexOf(task)],
        ariaLabel: m.wf_cv_aria_agent({ id: task.id }),
        data: {
          taskId: task.id,
          // 旧草稿里残留的已下线节点没有专家：标题退回节点名，方便认出来删掉。
          roleName: agentNames.get(task.role) ?? (task.role || task.brief),
          avatar: agentAvatarSrc(task.role) ?? undefined,
          brief: task.brief,
          outputCount: task.outputs.length,
          dependencyCount: task.dependsOn.length,
          requiresApproval: !!task.requiresApproval,
          gateDownstream: !!task.gateDownstream,
          maxRework: task.maxRework ?? 0,
          errors: issuesByTask.get(task.id),
          onDelete: () => {
            onChange(removeWorkflowTask(draft, task.id));
            setSelected(null);
          },
        },
      };
    }),
    ...graph.systemNodes.map((node): SystemNode => ({ ...node, type: "system", // 系统环节不可删：确认点随任务配置生成并自动接进链路，G1/G4 固定在画布首尾、连线靠手动拖。
      deletable: false, connectable: true, ariaLabel: node.data.title,
      data: node.data.taskId ? { ...node.data, connect: undefined } : { ...node.data, connect: node.id === systemNodeIds.scope ? "out" : "in" } })),
  ], [draft, graph, agentNames, issuesByTask, onChange]);
  // 选中态与拖动坐标都只改受影响的节点对象：其余节点保持引用不变，
  // 点一下或拖动一下不会让整张画布（每条边、每张卡）重画一遍。
  const nodes = useMemo<WorkflowCanvasNode[]>(() => {
    if (selected === null && !Object.keys(dragPositions).length) return baseNodes;
    return baseNodes.map((node) => {
      const position = dragPositions[node.id];
      const isSelected = node.id === selected;
      if (!position && Boolean(node.selected) === isSelected) return node;
      return { ...node, ...(position ? { position } : {}), selected: isSelected };
    });
  }, [baseNodes, dragPositions, selected]);
  // 中点插入可选的专家：只列当前工作流已配的专家，其余专家走左侧节点库拖入。
  const insertAgents = useMemo(() => {
    const ids = workflowExpertIds(draft);
    return agents.filter((agent) => ids.includes(agent.id)).map((agent) => ({ id: agent.id, title: agentDisplay(agent).title }));
  }, [draft, agents]);

  // 在依赖线中点插入新节点：摘掉旧依赖，把新节点串成 源 → 新节点 → 目标。
  const insertOnEdge = useCallback((edgeId: string, kind: WorkflowInsertKind, agentId: string | undefined, position: { x: number; y: number }) => {
    if (preview) return;
    const dependency = graph.edges.find((edge) => edge.id === edgeId)?.dependency;
    if (!dependency) return;
    let next = draft;
    if (kind === "agent") {
      const agent = agents.find((candidate) => candidate.id === agentId);
      if (!agent) return;
      next = addAgentTask(next, agent, position);
    } else if (kind === "human") next = addHumanTask(next, position);
    else if (kind === "experiment") next = addExperimentTask(next, position);
    else next = addRouteTask(next, position);
    const newId = next.tasks.at(-1)!.id;
    next = { ...next, tasks: next.tasks.map((task) => task.id === dependency.target ? { ...task, dependsOn: task.dependsOn.filter((id) => id !== dependency.source) } : task) };
    try {
      next = connectWorkflowTasks(next, dependency.source, newId);
      next = connectWorkflowTasks(next, newId, dependency.target);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return;
    }
    onChange(next);
    setSelected(newId);
  }, [preview, graph, draft, agents, onChange]);

  const edges = useMemo<Edge[]>(() => graph.edges.map((edge) => {
    const selected = selectedEdges.has(edge.id);
    // 所有连线统一实线：实虚不再区分依赖与手动线；分流选项就是连线本身，不再标注分支名。
    // 渲染统一走自定义 WorkflowEdge（n8n 风圆头曲线），悬停与选中配色由 CSS 接管。
    // 任务依赖线和系统环节的手动连线可以删、可以拖端点改接。
    const editable = !!edge.dependency || !!edge.systemLink;
    // 冗余连线这类校验问题带 edge 定位：按两端 id 查到红标数据随 data 下发。
    const errors = edge.dependency ? issuesByEdge.get(`${edge.dependency.source}->${edge.dependency.target}`) : undefined;
    return {
      ...edge,
      selected,
      deletable: editable,
      reconnectable: editable,
      type: "workflow",
      interactionWidth: 24,
      data: {
        hovered: hoveredEdge === edge.id,
        insertable: !preview && !!edge.dependency,
        insertAgents,
        errors,
        onInsert: insertOnEdge,
      },
    };
  }), [graph, selectedEdges, hoveredEdge, preview, insertAgents, issuesByEdge, insertOnEdge]);
  const selectedTask = draft.tasks.find((task) => task.id === selected) ?? null;
  const selectedFrame = selected?.startsWith(FRAME_PREFIX)
    ? (draft.frames ?? []).find((frame) => frame.id === selected.slice(FRAME_PREFIX.length)) ?? null
    : null;
  const selectedChildren = useMemo(() => (selectedTask?.kind === "route"
    ? draft.tasks.filter((task) => task.dependsOn.includes(selectedTask.id))
    : []), [selectedTask, draft.tasks]);
  // G1/G4 固定在画布上，选中后属性面板直接读渲染中的系统节点。
  const selectedSystem = graph.systemNodes.find((node) => node.id === selected) ?? null;
  const approvalTask = draft.tasks.find((task) => task.id === selectedSystem?.data.taskId);
  const depOutputs = useMemo(() => (selectedTask ? upstreamTaskOutputs(draft, selectedTask.id) : []), [selectedTask, draft]);

  function updateTask(id: string, update: Partial<WorkflowTask>) {
    onChange({ ...draft, tasks: draft.tasks.map((task) => task.id === id ? { ...task, ...update } : task) });
  }
  const selectedInputs = selectedTask?.inputs ?? [];
  // 面板与画布共用两条派生：声明产物按非空行计数；头像与画布节点卡同一张（内置用专家团头像，自定义按 id 稳定分配）。
  const declaredCount = selectedTask?.outputs.filter((path) => path.trim()).length ?? 0;
  const selectedAvatar = selectedTask ? agentAvatarSrc(selectedTask.role, agents.find((agent) => agent.id === selectedTask.role)?.icon) ?? undefined : undefined;

  // AI 润色判断标准：一次模型调用。请求期间锁住输入框，结果按发起时的分流 id 写回最新草稿。
  const [polishing, setPolishing] = useState(false);
  const [polishError, setPolishError] = useState<string | null>(null);
  const polishRequest = useRef<AbortController | null>(null);
  useEffect(() => () => polishRequest.current?.abort(), []);

  async function polishCriteria(task: WorkflowTask) {
    if (task.kind !== "route") return;
    polishRequest.current?.abort();
    const controller = new AbortController();
    polishRequest.current = controller;
    setPolishing(true);
    setPolishError(null);
    try {
      const criteria = await polishRouteCriteria({
        locale,
        name: task.brief,
        criteria: task.route?.criteria ?? "",
        options: latestDraft.current.tasks
          .filter((candidate) => candidate.dependsOn.includes(task.id))
          .map((candidate) => ({ id: candidate.id, name: (agentNames.get(candidate.role) ?? candidate.brief) || candidate.id })),
        upstream: task.dependsOn.flatMap((id) => {
          const parent = latestDraft.current.tasks.find((candidate) => candidate.id === id);
          return parent ? [{ name: agentNames.get(parent.role) ?? parent.brief, brief: parent.brief, outputs: parent.outputs }] : [];
        }),
      }, controller.signal);
      if (controller.signal.aborted) return;
      // 分流节点可能在等待期间被删掉：找不到就不写回，也不触发自动保存。
      const current = latestDraft.current;
      if (!current.tasks.some((candidate) => candidate.id === task.id && candidate.route)) return;
      onChange({ ...current, tasks: current.tasks.map((candidate) => candidate.id === task.id ? { ...candidate, route: { ...candidate.route!, criteria } } : candidate) });
    } catch (cause) {
      if (controller.signal.aborted) return;
      setPolishError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (polishRequest.current === controller) {
        polishRequest.current = null;
        setPolishing(false);
      }
    }
  }

  function onNodesChange(changes: NodeChange<WorkflowCanvasNode>[]) {
    let next = draft;
    for (const change of changes) {
      if (change.type === "position" && change.position) {
        if (change.dragging) {
          // 拖动中：只更新画布本地坐标，节点照常跟手，但不写草稿、不触发自动保存。
          updateDragPositions((current) => ({ ...current, [change.id]: change.position as FlowPoint }));
          continue;
        }
        // 松手：撤掉本地覆盖，并把最终坐标一次性写回草稿。
        updateDragPositions((current) => {
          if (!current[change.id]) return current;
          const remaining = { ...current };
          delete remaining[change.id];
          return remaining;
        });
        if (change.id.startsWith(FRAME_PREFIX)) {
          // 分组框的坐标存在 frames 里，不进 positions。
          const frameId = change.id.slice(FRAME_PREFIX.length);
          next = updateWorkflowFrame(next, frameId, change.position as FlowPoint);
        } else {
          const positions = { ...next.positions, [change.id]: change.position as FlowPoint };
          next = { ...next, positions };
        }
      } else if (change.type === "dimensions" && change.resizing === false && change.id.startsWith(FRAME_PREFIX)) {
        // 缩放结束（resizing=false）时落一次最终尺寸，避免拖拽期间高频写入。
        const frameId = change.id.slice(FRAME_PREFIX.length);
        const width = change.dimensions?.width;
        const height = change.dimensions?.height;
        if (width != null && height != null) next = updateWorkflowFrame(next, frameId, { width, height });
      } else if (change.type === "select") {
        // React Flow 切换选中时按节点数组顺序批量发出变更：新节点可能排在旧节点前面。
        // 逐个写回会让旧节点的 {selected:false} 覆盖刚写入的新 id，属性栏因此消失。
        if (change.selected) setSelected(change.id);
        else setSelected((current) => (current === change.id ? null : current));
      } else if (change.type === "remove") {
        if (change.id.startsWith(FRAME_PREFIX)) {
          next = removeWorkflowFrame(next, change.id.slice(FRAME_PREFIX.length));
          if (selected === change.id) setSelected(null);
        } else if (next.tasks.some((task) => task.id === change.id)) {
          next = removeWorkflowTask(next, change.id);
          if (selected === change.id) setSelected(null);
        }
      }
    }
    if (next !== draft) onChange(next);
  }

  // 右键连线：把浏览器默认菜单换成画布内小菜单，坐标换成画布内偏移。
  function onEdgeContextMenu(event: ReactMouseEvent, edge: Edge) {
    event.preventDefault();
    const bounds = canvasRef.current?.getBoundingClientRect();
    setEdgeMenu({
      id: edge.id,
      x: bounds ? event.clientX - bounds.left : event.clientX,
      y: bounds ? event.clientY - bounds.top : event.clientY,
    });
  }

  function onEdgesChange(changes: EdgeChange<Edge>[]) {
    let next = draft;
    let selection: Set<string> | null = null;
    for (const change of changes) {
      if (change.type === "select") {
        // 选中态只在组件内累积，批次处理完再一次性写回，避免每次点击都触发额外渲染。
        if (!selection) selection = new Set(selectedEdges);
        if (change.selected) selection.add(change.id);
        else selection.delete(change.id);
        continue;
      }
      if (change.type !== "remove") continue;
      // 右键菜单正指向被删的线时随手收起，避免残留一条已不存在的边。
      setEdgeMenu((current) => (current?.id === change.id ? null : current));
      if (selection) selection.delete(change.id);
      else setSelectedEdges((current) => {
        if (!current.has(change.id)) return current;
        const cleaned = new Set(current);
        cleaned.delete(change.id);
        return cleaned;
      });
      const edge = graph.edges.find((edge) => edge.id === change.id);
      // 系统环节的手动连线：直接从草稿里撤掉这条记录。
      if (edge?.systemLink) {
        next = { ...next, systemLinks: (next.systemLinks ?? []).filter((link) => link !== edge.systemLink) };
        continue;
      }
      const dependency = edge?.dependency;
      if (!dependency) continue;
      const { source, target } = dependency;
      next = {
        ...next,
        tasks: next.tasks.map((task) => (task.id === target
          ? { ...task, dependsOn: task.dependsOn.filter((id) => id !== source) }
          : task)),
      };
    }
    if (selection) setSelectedEdges(selection);
    if (next !== draft) onChange(next);
  }

  function addApproval() {
    if (!selectedTask) return;
    updateTask(selectedTask.id, { requiresApproval: true });
    setSelected(approvalNodeId(selectedTask.id));
  }

  function connect(connection: Connection) {
    if (!connection.source || !connection.target) return;
    try {
      setError(null);
      onChange(connectWorkflowTasks(draft, connection.source, connection.target));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  // 拖动已有连线两端的改接点换专家：复用新增连线的校验，但先移除旧线再检查循环。
  function reconnect(oldEdge: Edge, connection: Connection) {
    if (!connection.source || !connection.target) return;
    try {
      setError(null);
      // 开过确认的任务，依赖线的可见端点是检查点：改接要映射回真实的任务依赖。
      const dependency = (oldEdge as { dependency?: { source: string; target: string } }).dependency;
      const oldLink = dependency ?? { source: oldEdge.source, target: oldEdge.target };
      const source = isApprovalGateId(connection.source) ? connection.source.slice(APPROVAL_GATE_PREFIX.length) : connection.source;
      onChange(reconnectWorkflowTasks(draft, oldLink, source, connection.target));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  function deleteTask(id: string) {
    onChange(removeWorkflowTask(draft, id));
    if (selected === id) setSelected(null);
  }

  function isLibraryDrag(event: DragEvent<HTMLDivElement>) {
    return event.dataTransfer.types.includes(AGENT_MIME) || event.dataTransfer.types.includes(ROUTE_MIME) || event.dataTransfer.types.includes(HUMAN_MIME) || event.dataTransfer.types.includes(EXPERIMENT_MIME) || event.dataTransfer.types.includes(FRAME_MIME);
  }

  function onDragOverCanvas(event: DragEvent<HTMLDivElement>) {
    if (preview || !isLibraryDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setDropActive(true);
  }

  function onDragLeaveCanvas(event: DragEvent<HTMLDivElement>) {
    // 经过画布内子元素时会触发 leave，只有真正拖出画布边界才熄灭提示。
    // 文件内 import 了 React Flow 的 Node 类型，这里用 globalThis.Node 指代 DOM 节点。
    if (!event.currentTarget.contains(event.relatedTarget as globalThis.Node | null)) setDropActive(false);
  }

  function onDropCanvas(event: DragEvent<HTMLDivElement>) {
    if (preview || !isLibraryDrag(event)) return;
    event.preventDefault();
    setDropActive(false);
    // 落点换算成画布坐标后作为节点位置：水平居中于光标（节点宽 256px），标题大致对准落点。
    const point = flowRef.current?.screenToFlowPosition({ x: event.clientX, y: event.clientY });
    const drop = point ? { x: point.x - 128, y: point.y - 24 } : undefined;
    const agent = agents.find((entry) => entry.id === event.dataTransfer.getData(AGENT_MIME));
    if (agent) {
      onChange(addAgentTask(draft, agent, drop));
      return;
    }
    if (event.dataTransfer.getData(ROUTE_MIME)) {
      // 分流节点较窄（224px），落点水平居中对准光标。
      const routeDrop = point ? { x: point.x - 112, y: point.y - 24 } : undefined;
      const added = addRouteTask(draft, routeDrop);
      onChange(added);
      setSelected(added.tasks[added.tasks.length - 1].id);
      return;
    }
    if (event.dataTransfer.getData(HUMAN_MIME) || event.dataTransfer.getData(EXPERIMENT_MIME)) {
      const at = point ? { x: point.x - 112, y: point.y - 24 } : undefined;
      const added = event.dataTransfer.getData(HUMAN_MIME) ? addHumanTask(draft, at) : addExperimentTask(draft, at);
      onChange(added);
      setSelected(added.tasks[added.tasks.length - 1].id);
      return;
    }
    if (event.dataTransfer.getData(FRAME_MIME)) {
      // 分组框默认 480×360，落点对准框中心。
      addFrame(point);
      return;
    }
  }

  // 阶段分组可点击添加（落在当前视口中心），也可从节点库拖到画布落点放置。
  function addFrame(at?: FlowPoint) {
    const center = at ?? flowRef.current?.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
    const index = (draft.frames?.length ?? 0) + 1;
    const frame: WorkflowFrame = {
      id: `stage-${index}`,
      title: m.wf_cv_stage_default({ index }),
      x: (center?.x ?? 0) - 240,
      y: (center?.y ?? 0) - 180,
      width: 480,
      height: 360,
    };
    let unique = frame;
    while ((draft.frames ?? []).some((entry) => entry.id === unique.id)) {
      unique = { ...unique, id: `${frame.id}-${Date.now()}` };
    }
    onChange(addWorkflowFrame(draft, unique));
    setSelected(`${FRAME_PREFIX}${unique.id}`);
  }

  // 属性栏只在选中节点、分组或系统环节时出现；没选中就不占第三列，画布吃满剩余宽度。
  const hasInspector = Boolean(selectedFrame || selectedSystem || selectedTask);
  // 窄于 xl 时各栏纵向堆叠并整页滚动；xl 起恢复多栏各自滚动，避免两栏被画布挤成细条。
  return <div className={`grid min-h-0 flex-1 auto-rows-max grid-cols-1 overflow-y-auto xl:auto-rows-auto xl:overflow-hidden ${hasInspector ? "xl:grid-cols-[240px_minmax(0,1fr)_300px]" : "xl:grid-cols-[240px_minmax(0,1fr)]"}`}>
    {/* 顶部留白交给表头自己的 padding：表头要钉在卡片顶上，滑块全程在分隔线下方。 */}
    <aside className="wf-palette m-2 max-h-80 min-w-0 overflow-y-auto rounded-xl border border-border-variant px-3 pb-3 shadow-elevated xl:max-h-none xl:min-h-0">
      <div className="wf-palette-head">
        <h2 className="m-0 text-base font-normal">{m.wf_cv_palette_title()}</h2>
      </div>
      <section aria-label={m.wf_cv_sec_frame()} className="wf-palette-group">
        <h3 className="wf-palette-label"><Frame size={13} aria-hidden="true" />{m.wf_cv_sec_frame()}</h3>
        <button type="button" draggable title={m.wf_cv_add_frame_tip()} onDragStart={(event) => { event.dataTransfer.setData(FRAME_MIME, "frame"); event.dataTransfer.effectAllowed = "copy"; }} className="wf-palette-item" onClick={() => addFrame()}><span className="wf-palette-item-icon"><Frame size={15} /></span>{m.wf_cv_add_frame()}<Plus size={14} className="ms-auto shrink-0 text-subtext" /></button>
      </section>
      <section aria-label={m.wf_cv_sec_ctrl()} className="wf-palette-group">
        <h3 className="wf-palette-label"><GitBranch size={13} aria-hidden="true" />{m.wf_cv_sec_ctrl()}</h3>
        <button type="button" disabled={!selectedTask || !!selectedTask.requiresApproval} title={m.wf_cv_add_approval_tip()} className="wf-palette-item" onClick={addApproval}><span className="wf-palette-item-icon"><ShieldCheck size={15} /></span>{m.wf_cv_add_approval()}<Plus size={14} className="ms-auto shrink-0 text-subtext" /></button>
        <Tooltip content={m.wf_cv_route_tip()} interactive className="w-full">
          <div draggable onDragStart={(event) => { event.dataTransfer.setData(ROUTE_MIME, "route"); event.dataTransfer.effectAllowed = "copy"; }} className="wf-palette-item w-full cursor-grab active:cursor-grabbing">
            <span className="wf-palette-item-icon"><Split size={15} /></span>
            <strong className="min-w-0 flex-1 truncate text-sm font-normal text-text">{m.wf_label_route_fallback()}</strong>
          </div>
        </Tooltip>
      </section>
      <section aria-label={m.wf_cn_type_exp()} className="wf-palette-group">
        <h3 className="wf-palette-label"><FlaskConical size={13} aria-hidden="true" />{m.wf_cn_type_exp()}</h3>
        <Tooltip content={m.wf_cv_exp_tip()} interactive className="w-full">
          <div draggable onDragStart={(event) => { event.dataTransfer.setData(EXPERIMENT_MIME, "experiment"); event.dataTransfer.effectAllowed = "copy"; }} className="wf-palette-item w-full cursor-grab active:cursor-grabbing">
            <span className="wf-palette-item-icon"><FlaskConical size={15} /></span>
            <strong className="min-w-0 flex-1 truncate text-sm font-normal text-text">{m.wf_label_exp_fallback()}</strong>
          </div>
        </Tooltip>
      </section>
      <section aria-label={m.wf_label_human_fallback()} className="wf-palette-group">
        <h3 className="wf-palette-label"><UserRound size={13} aria-hidden="true" />{m.wf_label_human_fallback()}</h3>
        <Tooltip content={m.wf_cv_human_tip()} interactive className="w-full">
          <div draggable onDragStart={(event) => { event.dataTransfer.setData(HUMAN_MIME, "human"); event.dataTransfer.effectAllowed = "copy"; }} className="wf-palette-item w-full cursor-grab active:cursor-grabbing">
            <span className="wf-palette-item-icon"><UserRound size={15} /></span>
            <strong className="min-w-0 flex-1 truncate text-sm font-normal text-text">{m.wf_new_human_brief()}</strong>
          </div>
        </Tooltip>
      </section>
      <section aria-label={m.wf_cv_sec_experts()} className="wf-palette-group">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <h3 className="wf-palette-label !mb-0"><Users size={13} aria-hidden="true" />{m.wf_cv_sec_experts()} <span className="text-xs">{m.wf_cv_count_paren({ count: panelAgents.length })}</span></h3>
          {onAddAgents && <Button size="small" variant="ghost" disabled={preview} onClick={onAddAgents}><Plus size={14} />{m.wf_cv_add_btn()}</Button>}
        </div>
        <div role="list" className="flex flex-col gap-1">
          {panelAgents.map((agent) => {
            const avatar = agentAvatarSrc(agent.id, agent.icon);
            const info = agentDisplay(agent);
            return <div key={agent.id} role="listitem" draggable={!preview} title={`${agent.name}\n${info.summary || info.brief}`} onDragStart={(event) => { event.dataTransfer.setData(AGENT_MIME, agent.id); event.dataTransfer.effectAllowed = "copy"; }} className={`wf-palette-item !min-h-10 ${preview ? "" : "cursor-grab active:cursor-grabbing"}`}>
              {avatar ? <img src={avatar} alt="" className="size-6 shrink-0 rounded-full object-cover" /> : <span className="wf-palette-item-icon"><Bot size={15} /></span>}
              <strong className="min-w-0 flex-1 truncate text-sm font-normal text-text" title={agent.name}>{info.title}</strong>
              {onRemoveAgent && <Button size="small" variant="ghost" className="size-7 shrink-0 px-0 text-subtext hover:text-accent-red" disabled={preview} aria-label={m.wf_cv_rm_expert_aria({ name: agent.name })} title={m.wf_cv_rm_expert_title()} onClick={() => onRemoveAgent(agent)}><Trash2 size={13} /></Button>}
            </div>;
          })}
        </div>
      </section>
    </aside>
    <div ref={canvasRef} className="workflow-canvas relative min-h-120 min-w-0 border-b border-border xl:min-h-0 xl:border-b-0" aria-label={m.wf_cv_canvas_aria()} onDragOver={onDragOverCanvas} onDragLeave={onDragLeaveCanvas} onDrop={onDropCanvas}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onInit={(flow) => { flowRef.current = flow; }}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onEdgeContextMenu={onEdgeContextMenu}
        onEdgeMouseEnter={(_, edge) => setHoveredEdge(edge.id)}
        onEdgeMouseLeave={() => setHoveredEdge(null)}
        onConnect={connect}
        onReconnect={reconnect}
        reconnectRadius={16}
        defaultViewport={draft.viewport ?? { x: 0, y: 0, zoom: 1 }}
        fitView={!draft.viewport}
        // 首次打开时自适应，但不为一个长流程把节点缩到看不清：低于这个缩放就保持
        // 可读大小、从起点开始显示，后面的平移查看。手动缩放的范围仍由 minZoom 决定。
        fitViewOptions={{ minZoom: 0.55, padding: 0.1 }}
        minZoom={0.2}
        maxZoom={1.5}
        connectionRadius={30}
        nodesDraggable={!preview}
        nodesConnectable={!preview}
        elementsSelectable={!preview}
        deleteKeyCode={preview ? null : ["Backspace", "Delete"]}
        onMoveStart={(event) => { if (event) viewportDirty.current = true; setEdgeMenu(null); }}
        // 松手兜底：多选拖动或收尾事件没到齐时，把本地剩余坐标补写进草稿再清空。
        onNodeDragStop={() => {
          const remaining = dragPositionsRef.current;
          if (!Object.keys(remaining).length) return;
          let next = draft;
          for (const [id, position] of Object.entries(remaining)) {
            next = id.startsWith(FRAME_PREFIX)
              ? updateWorkflowFrame(next, id.slice(FRAME_PREFIX.length), position)
              : { ...next, positions: { ...next.positions, [id]: position } };
          }
          updateDragPositions(() => ({}));
          if (next !== draft) onChange(next);
        }}
        onMoveEnd={(_, viewport) => {
          if (!viewportDirty.current) return;
          viewportDirty.current = false;
          onChange({ ...draft, viewport });
        }}
        proOptions={{ hideAttribution: true }}
      >
        <Background />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
      {!preview && <div className="absolute end-3 top-3 z-10">
        <Tooltip content={m.wf_cv_tidy_tip()}>
          <Button size="small" className="shadow-control-subtle" disabled={tidying || !draft.tasks.length} aria-label={m.wf_cv_tidy_btn()} onClick={() => void tidyLayout()}>
            {tidying ? <Spinner /> : <LayoutGrid size={14} aria-hidden="true" />}{m.wf_cv_tidy_btn()}
          </Button>
        </Tooltip>
      </div>}
      {tidyOffer > 0 && <div role="status" className="absolute start-3 top-3 z-20 flex items-center gap-2 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm shadow-control-subtle">
        <Check size={14} className="text-accent-green" aria-hidden="true" />{m.wf_cv_tidied()}
        <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={undoTidy}>{m.wf_cv_undo()}</button>
      </div>}
      {dropActive && <div aria-hidden="true" className="pointer-events-none absolute inset-2 z-20 rounded-lg border-2 border-dashed border-primary/60 bg-primary/5" />}
      {edgeMenu && (() => {
        const edge = graph.edges.find((edge) => edge.id === edgeMenu.id);
        const editable = edge?.dependency || edge?.systemLink;
        return <div data-edge-menu role="menu" aria-label={m.wf_cv_edge_menu_aria()} className="absolute z-30 min-w-40 rounded-md border border-border bg-background p-1 text-sm shadow-control-subtle" style={{ left: edgeMenu.x, top: edgeMenu.y }}>
          {editable
            ? <button type="button" role="menuitem" className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-start text-accent-red hover:bg-surface" onClick={() => { onEdgesChange([{ id: edgeMenu.id, type: "remove" }]); setEdgeMenu(null); }}><Trash2 size={14} />{m.wf_cv_del_edge()}</button>
            : <p className="m-0 px-2 py-1.5 text-subtext">{m.wf_cv_sys_edge_locked()}</p>}
        </div>;
      })()}
      {error && <div role="alert" className="absolute inset-x-3 bottom-3 rounded-md border border-accent-red bg-background px-3 py-2 text-sm text-accent-red">{error}</div>}
    </div>
    {hasInspector && <aside className="m-2 min-w-0 overflow-y-auto rounded-xl border border-border-variant bg-background p-4 shadow-elevated xl:min-h-0">
      {selectedFrame ? <div className="flex flex-col gap-5 text-sm">
        <InspectorHeader icon={<Frame size={15} />} hue="var(--subtext)" deleteLabel={m.wf_cn_del_frame()} onDelete={() => { onChange(removeWorkflowFrame(draft, selectedFrame.id)); setSelected(null); }}>
          <span className="wf-node-type block leading-4">{m.wf_cv_sec_frame()}</span>
          <h2 className="m-0 truncate text-base font-medium text-text" title={selectedFrame.title || m.wf_cv_sec_frame()}>{selectedFrame.title || m.wf_cv_sec_frame()}</h2>
        </InspectorHeader>
        <label className="flex flex-col gap-1.5 text-sm">{m.wf_cv_frame_title_label()}<input className="h-8 rounded-md border border-border bg-background px-2 text-sm text-text" value={selectedFrame.title} maxLength={60} onChange={(event) => onChange(updateWorkflowFrame(draft, selectedFrame.id, { title: event.target.value }))} /></label>
        <p className="m-0 text-xs leading-5 text-subtext">{m.wf_cv_frame_desc()}</p>
      </div> : selectedSystem ? <div className="flex flex-col gap-3 text-sm">
        <h2 className="m-0 text-base font-normal">{selectedSystem.data.title}</h2>
        <span className="text-xs text-subtext">{selectedSystem.data.taskId ? m.wf_cv_sys_cp_sub() : m.wf_cv_sys_logic_sub()}</span>
        <p className="m-0 leading-5 text-subtext">{selectedSystem.data.description}</p>
        {selectedSystem.data.gate && <p className="m-0 leading-5 text-subtext">{m.wf_cv_sys_gate_desc()}</p>}
        {approvalTask && <><Button onClick={() => setSelected(approvalTask.id)}>{m.wf_cv_view_task({ id: approvalTask.id })}</Button><Button onClick={() => { updateTask(approvalTask.id, { requiresApproval: false }); setSelected(approvalTask.id); }}>{m.wf_cv_rm_approval()}</Button></>}
        {!selectedSystem.data.taskId && <p className="m-0 text-xs leading-4 text-subtext">{selectedSystem.id === systemNodeIds.scope ? m.wf_cv_sys_start_hint() : m.wf_cv_sys_end_hint()}</p>}
        {selectedSystem.data.taskId && <p className="m-0 text-xs leading-4 text-subtext">{m.wf_cv_sys_cp_hint()}</p>}
        <p className="m-0 text-xs leading-5 text-subtext">{selectedSystem.data.taskId ? m.wf_cv_sys_cp_draft({ label: selectedSystem.data.label }) : m.wf_cv_sys_logic_note()}</p>
      </div> : selectedTask?.kind === "route" ? <div className="flex flex-col gap-5">
        <InspectorHeader icon={<Split size={15} />} hue="var(--wf-node-route)" deleteLabel={m.wf_cv_del_route()} onDelete={() => deleteTask(selectedTask.id)}>
          <span className="wf-node-type block leading-4">{m.wf_cn_type_route()} · {selectedTask.id}</span>
          <h2 className="m-0 truncate text-base font-medium text-text" title={selectedTask.brief || m.wf_label_route_fallback()}>{selectedTask.brief || m.wf_label_route_fallback()}</h2>
          <p className="mb-0 mt-1 text-xs leading-relaxed text-subtext">{m.wf_cv_route_desc()}</p>
        </InspectorHeader>
        <label className="flex flex-col gap-1.5 text-sm">{m.wf_cv_frame_title_label()}<input className="h-8 rounded-md border border-border bg-background px-2 text-sm text-text" value={selectedTask.brief} maxLength={120} onChange={(event) => updateTask(selectedTask.id, { brief: event.target.value })} /></label>
        <FormSection title={m.wf_cv_criteria_title()} count={`${(selectedTask.route?.criteria ?? "").length}/24000`} action={<Button size="small" variant="ghost" title={m.wf_cv_polish_tip()} disabled={polishing} onClick={() => void polishCriteria(selectedTask)}>{polishing ? <><Spinner />{m.wf_cv_polishing()}</> : <><Sparkles size={14} />{m.wf_cv_polish_btn()}</>}</Button>}>
          <textarea aria-label={m.wf_cv_criteria_title()} title={m.wf_cv_criteria_tip()} className="min-h-28 resize-y rounded-md border border-border bg-background p-3 text-sm leading-relaxed text-text outline-none focus:border-text" placeholder={selectedChildren.length ? m.wf_cv_criteria_ph_children({ a: selectedChildren[0]?.id ?? "", b: selectedChildren[1]?.id ?? "" }) : m.wf_cv_criteria_ph_empty()} value={selectedTask.route?.criteria ?? ""} maxLength={24000} disabled={polishing} onChange={(event) => updateTask(selectedTask.id, { route: { ...selectedTask.route!, criteria: event.target.value } })} />
          {polishError && <p role="alert" className="m-0 text-xs leading-5 text-accent-red">{polishError}</p>}
        </FormSection>
        <details className="text-sm">
          <summary className="cursor-pointer text-subtext">{m.wf_cv_more_settings()}</summary>
          <div className="mt-3 flex flex-col gap-3">
            <div className="flex flex-col gap-1.5 text-sm">
              <div className="flex items-baseline justify-between gap-2">
                <span title={m.wf_cv_inputs_route_tip()}>{m.wf_cv_inputs_route_label()}</span>
                {depOutputs.length > 0 && <span className="text-xs tabular-nums text-muted">{m.wf_al_selected_ratio({ selected: selectedInputs.length, total: depOutputs.length })}</span>}
              </div>
              {depOutputs.length ? <div className="flex flex-col gap-0.5">
                {depOutputs.map((output) => <OutputCheckRow key={output} output={output} checked={selectedInputs.includes(output)} onToggle={(checked) => updateTask(selectedTask.id, { inputs: checked ? [...selectedInputs, output] : selectedInputs.filter((path) => path !== output) })} />)}
              </div> : <EmptyHint>{m.wf_cv_no_upstream_route()}</EmptyHint>}
            </div>
            <label className="flex flex-col gap-1.5 text-sm">{m.wf_cv_fallback_label()}<select title={m.wf_cv_fallback_tip()} className="h-8 rounded-md border border-border bg-background px-2 text-sm text-text" value={selectedTask.route?.defaultBranch ?? ""} onChange={(event) => updateTask(selectedTask.id, { route: { ...selectedTask.route!, defaultBranch: event.target.value || undefined } })}>
              <option value="">{m.wf_cv_fallback_pause()}</option>
              {selectedChildren.map((child) => <option key={child.id} value={child.id}>{m.wf_cv_fallback_go({ name: (agentNames.get(child.role) ?? child.brief) || child.id })}</option>)}
            </select></label>
          </div>
        </details>
      </div> : selectedTask?.kind === "experiment" ? <div className="flex flex-col gap-5">
        <InspectorHeader icon={<FlaskConical size={15} />} hue="var(--accent-green)" deleteLabel={m.wf_cv_del_exp()} onDelete={() => deleteTask(selectedTask.id)}>
          <span className="wf-node-type block leading-4">{m.wf_cn_type_exp()} · {selectedTask.id}</span>
          <h2 className="m-0 truncate text-base font-medium text-text" title={selectedTask.brief || m.wf_label_exp_fallback()}>{selectedTask.brief || m.wf_label_exp_fallback()}</h2>
          <p className="mb-0 mt-1 text-xs leading-relaxed text-subtext">{m.wf_cv_exp_desc()}</p>
        </InspectorHeader>
        <label className="flex flex-col gap-1.5 text-sm">{m.wf_cv_frame_title_label()}<input className="h-8 rounded-md border border-border bg-background px-2 text-sm text-text" value={selectedTask.brief} maxLength={120} onChange={(event) => updateTask(selectedTask.id, { brief: event.target.value })} /></label>
        <FormSection title={m.wf_cv_outputs_title()} count={declaredCount > 0 ? m.wf_cv_item_count({ count: declaredCount }) : undefined}>
          <textarea aria-label={m.wf_cv_outputs_title()} title={m.wf_cv_exp_outputs_tip()} className="min-h-20 resize-y rounded-md border border-border bg-background p-3 font-mono text-sm leading-relaxed text-text outline-none focus:border-text" value={selectedTask.outputs.join("\n")} maxLength={2000} onChange={(event) => updateTask(selectedTask.id, { outputs: event.target.value.split("\n") })} />
        </FormSection>
        <p className="m-0 text-xs leading-5 text-subtext">{m.wf_cv_exp_note()}</p>
      </div> : selectedTask?.kind === "human" ? <div className="flex flex-col gap-5">
        <InspectorHeader icon={<UserRound size={15} />} hue="var(--accent-amber)" deleteLabel={m.wf_cv_del_human()} onDelete={() => deleteTask(selectedTask.id)}>
          <span className="wf-node-type block leading-4">{m.wf_cn_type_human()} · {selectedTask.id}</span>
          <h2 className="m-0 truncate text-base font-medium text-text" title={selectedTask.brief || m.wf_label_human_fallback()}>{selectedTask.brief || m.wf_label_human_fallback()}</h2>
          <p className="mb-0 mt-1 text-xs leading-relaxed text-subtext">{m.wf_cv_human_desc()}</p>
        </InspectorHeader>
        <FormSection title={m.wf_cv_human_brief_title()} count={`${selectedTask.brief.length}/24000`}>
          <textarea aria-label={m.wf_cv_human_brief_title()} title={m.wf_cv_human_brief_tip()} className="min-h-32 resize-y rounded-md border border-border bg-background p-3 text-sm leading-relaxed text-text outline-none focus:border-text" value={selectedTask.brief} maxLength={24000} onChange={(event) => updateTask(selectedTask.id, { brief: event.target.value })} />
        </FormSection>
        <label className="flex flex-col gap-1.5 text-sm">{m.wf_cv_human_output_label()}<input title={m.wf_cv_human_output_tip()} className="h-8 rounded-md border border-border bg-background px-2 font-mono text-sm text-text" value={selectedTask.outputs[0] ?? ""} maxLength={200} onChange={(event) => updateTask(selectedTask.id, { outputs: [event.target.value] })} /></label>
        <p className="m-0 text-xs leading-5 text-subtext">{m.wf_cv_human_note()}</p>
      </div> : selectedTask ? <div className="flex flex-col gap-5">
        <InspectorHeader icon={selectedAvatar ? <img src={selectedAvatar} alt="" className="size-full rounded-md object-cover" /> : <Bot size={15} />} hue="var(--primary)" deleteLabel={m.wf_cv_del_task()} onDelete={() => deleteTask(selectedTask.id)}>
          <span className="wf-node-type block leading-4">{m.wf_cn_type_agent()} · {selectedTask.id}</span>
          <h2 className="m-0 truncate text-base font-medium text-text" title={agentNames.get(selectedTask.role) || selectedTask.role || selectedTask.brief || selectedTask.id}>{agentNames.get(selectedTask.role) || selectedTask.role || selectedTask.brief || selectedTask.id}</h2>
        </InspectorHeader>
        <FormSection title={m.wf_cv_brief_title()} count={`${selectedTask.brief.length}/24000`}>
          <textarea aria-label={m.wf_cv_brief_title()} className="min-h-40 resize-y rounded-md border border-border bg-background p-3 text-sm leading-relaxed text-text outline-none focus:border-text" value={selectedTask.brief} maxLength={24000} onChange={(event) => updateTask(selectedTask.id, { brief: event.target.value })} />
        </FormSection>
        <FormSection title={m.wf_cv_outputs_sec()}>
          <div className="flex flex-col gap-1.5 text-sm">
            <div className="flex items-baseline justify-between gap-2">
              <span>{m.wf_cv_outputs_title()}</span>
              {declaredCount > 0 && <span className="text-xs tabular-nums text-muted">{m.wf_cv_item_count({ count: declaredCount })}</span>}
            </div>
            <textarea aria-label={m.wf_cv_outputs_title()} title={m.wf_cv_outputs_agent_tip()} className="min-h-24 resize-y rounded-md border border-border bg-background p-3 font-mono text-sm leading-relaxed text-text outline-none focus:border-text" value={selectedTask.outputs.join("\n")} onChange={(event) => updateTask(selectedTask.id, { outputs: event.target.value.split("\n") })} />
          </div>
          <div className="flex flex-col gap-1.5 text-sm">
            <div className="flex items-baseline justify-between gap-2">
              <span title={m.wf_cv_inputs_agent_tip()}>{m.wf_cv_inputs_agent_label()}</span>
              {depOutputs.length > 0 && <span className="text-xs tabular-nums text-muted">{m.wf_al_selected_ratio({ selected: (selectedTask.inputs ?? []).length, total: depOutputs.length })}</span>}
            </div>
            {depOutputs.length ? <div className="flex flex-col gap-0.5">
              {depOutputs.map((output) => <OutputCheckRow key={output} output={output} checked={(selectedTask.inputs ?? []).includes(output)} onToggle={(checked) => {
                const current = selectedTask.inputs ?? [];
                updateTask(selectedTask.id, { inputs: checked ? [...current, output] : current.filter((path) => path !== output) });
              }} />)}
            </div> : <EmptyHint>{m.wf_cv_no_upstream_agent()}</EmptyHint>}
          </div>
        </FormSection>
        <FormSection title={m.wf_cv_flow_ctrl()}>
          <button type="button" role="switch" aria-checked={!!selectedTask.requiresApproval} title={m.wf_cv_sw_approval_tip()} className="flex min-h-9 w-full items-center justify-between gap-2 rounded-md px-1 text-start text-sm text-subtext hover:bg-surface" onClick={() => updateTask(selectedTask.id, { requiresApproval: !selectedTask.requiresApproval })}>
            {m.wf_cv_sw_approval()}
            <SwitchIndicator checked={!!selectedTask.requiresApproval} />
          </button>
          <button type="button" role="switch" aria-checked={!!selectedTask.gateDownstream} title={m.wf_cv_sw_gate_tip()} className="flex min-h-9 w-full items-center justify-between gap-2 rounded-md px-1 text-start text-sm text-subtext hover:bg-surface" onClick={() => updateTask(selectedTask.id, { gateDownstream: !selectedTask.gateDownstream, maxRework: selectedTask.gateDownstream ? 0 : selectedTask.maxRework })}>
            {m.wf_cv_sw_gate()}
            <SwitchIndicator checked={!!selectedTask.gateDownstream} />
          </button>
          {selectedTask.gateDownstream && <label className="flex flex-col gap-1.5 text-sm text-subtext">
            <FieldLabel hint={m.wf_cv_rework_tip()}>{m.wf_cv_rework_label()}</FieldLabel>
            <select className="h-8 w-full rounded-md border border-border bg-background px-2 text-sm text-text" value={selectedTask.maxRework ?? 0} onChange={(event) => updateTask(selectedTask.id, { maxRework: Number(event.target.value) })}>
              {Array.from({ length: MAX_REWORK + 1 }, (_, rounds) => <option key={rounds} value={rounds}>{rounds === 0 ? m.wf_cv_rework_none() : m.wf_cv_rework_max({ rounds })}</option>)}
            </select>
          </label>}
          {selectedTask.dependsOn.length >= 2 && <label className="flex items-center justify-between gap-2 text-sm text-subtext">
            {m.wf_cv_join_label()}
            <select className="h-8 rounded-md border border-border bg-background px-2 text-sm text-text" value={selectedTask.waitFor ?? "all"} onChange={(event) => updateTask(selectedTask.id, { waitFor: event.target.value === "any" ? "any" : undefined })}>
              <option value="all">{m.wf_cv_join_all()}</option>
              <option value="any">{m.wf_cv_join_any()}</option>
            </select>
          </label>}
        </FormSection>
        {selectedTask.dependsOn.length > 0 && <p className="m-0 border-t border-border pt-3 text-xs leading-5 text-subtext">{m.wf_cv_upstream_list({ names: selectedTask.dependsOn.map((id) => draft.tasks.find((task) => task.id === id)).map((task) => task ? agentNames.get(task.role) ?? task.role : "").join(", ") })}</p>}
      </div> : null}
    </aside>}
  </div>;
}
