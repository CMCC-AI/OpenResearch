// 工作流侧栏：用紧凑总览展示当前绑定工作流的编排与执行状态。
// 数据与专家团面板同源：study 提供计划任务、确认与交付状态，工作流草稿提供节点定义与画布上的先后顺序。
// 窄侧栏放不下编辑画布的大卡片，这里每个节点是一张固定的紧凑卡片（名称加一句说明），按执行先后自上而下排列，
// 连线长度随可用高度伸缩；点击节点在下方看详情，进度与图例和专家团面板保持同一套。
// 主对话按群聊时间线展示后，确认记录和「停止该专家」也收在这个页签里。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, CircleStop, Diamond, Workflow as WorkflowIcon } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { appHref } from "../appBasePath";
import { getResearchStudy, getWorkflow, interruptChat, listWorkflowAgents } from "../api";
import { workspaceKey } from "../queries/client";
import { researchHasRecords, researchProgress, researchTaskStatus, type ResearchTask, type WorkflowState } from "../research";
import { formatTaskTiming } from "../taskTiming";
import { useNow } from "../useNow";
import { Button } from "../components/ui";
import { ResearchPanel } from "../components/ResearchPanel";
import { ErrorState } from "../components/ErrorState";
import { useReadOnlyWorkspace } from "../components/ReadOnlyWorkspace";
import { TaskDetails } from "../components/ResearchWorkflowParts";
import { buildWorkflowGraph, systemNodeForStudy, systemNodeIds } from "./graph";
import { routeConditionText } from "./canvasText";
import { WorkflowOverview, type WorkflowOverviewEdge, type WorkflowOverviewHandle, type WorkflowOverviewNode } from "./WorkflowOverview";
import "../components/ResearchTeamDag.css";

function EmptyHint({ text }: { text: string }) {
  return <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-8 text-center"><WorkflowIcon size={20} className="shrink-0 text-subtext" /><p className="m-0 max-w-64 text-sm leading-5 text-subtext">{text}</p></div>;
}

/** 主对话不再放任务行后，「停止该专家」由节点详情承载。 */
function StopExpert({ sessionId, onDone }: { sessionId: string; onDone: () => void }) {
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return <div className="mt-3 flex flex-col gap-2">
    <Button size="small" variant="ghost" className="self-start" disabled={stopping} onClick={() => {
      setStopping(true); setError(null);
      void interruptChat(sessionId).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => { setStopping(false); onDone(); });
    }}><CircleStop size={13} aria-hidden="true" />{stopping ? m.wf_pane_stopping() : m.wf_pane_stop_expert()}</Button>
    {error && <p role="alert" className="m-0 text-xs text-accent-red">{m.wf_pane_stop_fail({ err: error })}</p>}
  </div>;
}

export function WorkflowPane({ sessionId, sessions, onOpenSession, onOpenStudio, onInspectInChat, focusTask }: {
  sessionId: string | null;
  /** 项目下的聊天会话列表（App 已加载，直接透传）：用专家会话的创建时刻算「已运行多久」。 */
  sessions?: readonly { id: string; createdAt: number }[];
  /** 点击专家任务节点后，在主对话打开它的执行会话。 */
  onOpenSession?: (id: string) => void;
  /** 侧栏只读；编辑回工作室。 */
  onOpenStudio: () => void;
  /** 节点详情里「在对话中查看」：把这条任务定位到主对话时间线。 */
  onInspectInChat?: (taskId: string, sessionId: string) => void;
  /** 外部定位一个节点（时间线「在流程中查看」）：选中它、滚到可视区；`visit` 每次请求自增。 */
  focusTask?: { taskId: string; visit: number } | null;
}) {
  const studyQuery = useQuery({ queryKey: workspaceKey("researchStudy", sessionId), queryFn: ({ signal }) => getResearchStudy(sessionId!, signal), enabled: Boolean(sessionId), refetchInterval: (query) => ["active", "paused"].includes(query.state.data?.study?.status ?? "") ? 2500 : false });
  const study = studyQuery.data?.study ?? null;
  const plan = study?.plans.at(-1) ?? null;
  const tasks = plan?.tasks ?? [];
  const source = plan?.workflowSource ?? null;
  const draftQuery = useQuery({ queryKey: workspaceKey("workflowDraft", source?.id ?? "unbound"), queryFn: ({ signal }) => getWorkflow(source!.id, signal), enabled: Boolean(source?.id) });
  const agentsQuery = useQuery({ queryKey: workspaceKey("workflowAgents"), queryFn: ({ signal }) => listWorkflowAgents(signal) });
  const draft = draftQuery.data ?? null;
  const draftMissing = Boolean(source?.id) && draftQuery.isSuccess && !draft;
  const name = draft?.name ?? source?.name ?? null;
  const readOnly = useReadOnlyWorkspace();
  const [selected, setSelected] = useState<string | null>(null);
  // 确认记录和节点详情共用下方区域：展开记录时收起节点详情，反过来也一样，不把总览挤没。
  const [recordsOpen, setRecordsOpen] = useState(false);
  const overview = useRef<WorkflowOverviewHandle>(null);

  // 连线与系统节点（研究开始、任务后人工确认、研究结束、研究交付）和编辑画布取自同一份图结构。
  const graph = useMemo(() => (study && tasks.length ? buildWorkflowGraph(tasks, draft?.positions ?? {}, { fixedChain: "always" }) : null), [study, tasks, draft?.positions]);

  // 外部定位（时间线「在流程中查看」）：选中该节点、展开详情并滚到可视区；布局未就绪时 locate 自行挂起。
  const focusVisit = focusTask?.visit ?? 0;
  const focusTaskId = focusTask?.taskId ?? null;
  const consumedFocusVisitRef = useRef(0);
  useEffect(() => {
    if (!focusTaskId || focusVisit === 0 || consumedFocusVisitRef.current === focusVisit) return;
    const handle = overview.current;
    if (!handle) return; // WorkflowOverview 尚未挂载（study/graph 未就绪）：挂载后随依赖重跑
    consumedFocusVisitRef.current = focusVisit;
    setRecordsOpen(false);
    setSelected(focusTaskId);
    handle.locate(focusTaskId);
  }, [focusVisit, focusTaskId, graph]);

  const agentNames = useMemo(() => new Map((agentsQuery.data ?? []).map((agent) => [agent.id, agent.name])), [agentsQuery.data]);
  // 分流条件只存在于草稿；计划任务只保留分支标记等执行字段，说明文案优先读草稿定义。
  const definitions = useMemo(() => new Map((draft?.tasks ?? []).map((task) => [task.id, task])), [draft]);
  const definitionOf = (task: ResearchTask) => definitions.get(task.id) ?? task;

  // 运行中节点的耗时感：专家/分流用会话创建时刻，实验用最早一次运行的创建时刻。
  // 总览不加载专家消息，「最近输出」留给聊天里的发言行，这里只报时长；只在有任务运行时开表。
  const runs = studyQuery.data?.runs ?? [];
  const sessionStart = useMemo(() => new Map((sessions ?? []).map((session) => [session.id, session.createdAt])), [sessions]);
  const hasRunning = useMemo(() => (study ? tasks.some((task) => researchTaskStatus(study, task).state === "running") : false), [study, tasks]);
  const now = useNow(30000, hasRunning);
  const runningTiming = useCallback((task: ResearchTask, state: WorkflowState): string | null => {
    if (state !== "running") return null;
    const startedAt = task.kind === "experiment"
      ? runs.filter((run) => task.runIds.includes(run.id)).map((run) => run.createdAt).sort((a, b) => a - b)[0]
      : task.sessionId ? sessionStart.get(task.sessionId) : undefined;
    return startedAt === undefined ? null : formatTaskTiming({ startedAt, now, lastOutputAt: undefined });
  }, [runs, sessionStart, now]);

  // 同一层的节点沿用画布上的左右顺序；没有保存坐标的按计划顺序排在后面。
  const orderedTasks = useMemo(() => tasks
    .map((task, index) => ({ task, index, point: draft?.positions?.[task.id] }))
    .sort((a, b) => Number(!a.point) - Number(!b.point) || (a.point && b.point ? a.point.x - b.point.x || a.point.y - b.point.y : a.index - b.index))
    .map((entry) => entry.task), [tasks, draft?.positions]);

  const overviewNodes = useMemo<WorkflowOverviewNode[]>(() => {
    if (!graph || !study) return [];
    const system = graph.systemNodes.map((node) => {
      const data = systemNodeForStudy(node.data, study);
      const checkpoint = Boolean(node.data.taskId);
      return {
        taskId: node.data.taskId,
        node: {
          id: node.id,
          pill: checkpoint,
          kind: node.data.kind === "output" ? "output" : node.data.kind === "start" ? "start" : node.data.kind === "end" ? "end" : "approval",
          title: checkpoint ? m.wf_pane_approval_short() : node.data.title,
          hint: data.label,
          state: data.state ?? "waiting",
          detail: `${node.data.title} · ${data.label}`,
        } satisfies WorkflowOverviewNode,
      };
    });
    // 任务后的人工确认是行进中的确认点，紧跟在它的任务后面。
    const checkpoints = new Map(system.flatMap((entry) => entry.taskId ? [[entry.taskId, entry.node] as const] : []));
    const scoped = system.filter((entry) => entry.node.id === systemNodeIds.scope).map((entry) => entry.node);
    const closing = system.filter((entry) => entry.node.id !== systemNodeIds.scope && !entry.taskId).map((entry) => entry.node);
    return [
      ...scoped,
      ...orderedTasks.flatMap((task): WorkflowOverviewNode[] => {
        const status = researchTaskStatus(study, task);
        const checkpoint = checkpoints.get(task.id);
        const timing = runningTiming(task, status.state);
        // 专家任务用专家名当标题、任务简报当说明；其余节点没有短名字，标题退回任务说明，第二行说明它是干什么的。
        if (task.kind === "route") {
          const title = task.brief || m.wf_label_route_fallback();
          const options = tasks.filter((candidate) => candidate.dependsOn.includes(task.id));
          const names = options.map((candidate) => candidate.brief.trim() || candidate.id).join(" / ");
          return [
            { id: task.id, kind: "route", title, hint: m.wf_pane_route_hint({ names: names || m.wf_pane_route_no_opt() }), state: status.state, detail: [title, routeConditionText(definitionOf(task)), status.label, timing].filter(Boolean).join(" · ") },
            ...(checkpoint ? [checkpoint] : []),
          ];
        }
        if (task.kind === "experiment" || task.kind === "human") {
          const title = task.brief || (task.kind === "experiment" ? m.wf_label_exp_fallback() : m.wf_label_human_fallback());
          return [
            { id: task.id, kind: task.kind, title, hint: task.kind === "experiment" ? m.wf_pane_exp_hint() : m.wf_pane_human_hint(), state: status.state, detail: [title, status.label, timing].filter(Boolean).join(" · ") },
            ...(checkpoint ? [checkpoint] : []),
          ];
        }
        const title = task.agent?.name ?? agentNames.get(task.role) ?? task.brief ?? task.role;
        return [
          { id: task.id, kind: "agent", title, hint: task.brief && task.brief !== title ? task.brief : undefined, state: status.state, detail: [task.brief || title, status.label, timing].filter(Boolean).join(" · ") },
          ...(checkpoint ? [checkpoint] : []),
        ];
      }),
      ...closing,
    ];
  }, [graph, study, orderedTasks, agentNames, definitions, sessionStart, now, runningTiming]);

  const overviewEdges = useMemo<WorkflowOverviewEdge[]>(() => {
    if (!graph || !study) return [];
    const states = new Map<string, WorkflowState | undefined>(tasks.map((task) => [task.id, researchTaskStatus(study, task).state]));
    for (const node of graph.systemNodes) states.set(node.id, systemNodeForStudy(node.data, study).state);
    // G1/G4 是纯展示的逻辑节点，不参与执行；但缩略图需要它们和任务 DAG 连成一条完整链，
    // 否则 ELK 会把它们当成不连通分量横向分家，出现「孤岛节点」并把右侧任务挤出可视区。
    // 补的连线只用于布局与展示：不写回 graph.edges，也不改任务的 dependsOn 或批准范围。
    const dependedOn = new Set(tasks.flatMap((task) => task.dependsOn));
    const links: { source: string; target: string }[] = [
      ...graph.edges.map(({ source, target }) => ({ source, target })),
      ...tasks.filter((task) => !task.dependsOn.length).map((task) => ({ source: systemNodeIds.scope, target: task.id })),
      ...tasks.filter((task) => !dependedOn.has(task.id)).map((task) => ({ source: task.id, target: systemNodeIds.delivery })),
    ];
    return links.map((link) => {
      const source = states.get(link.source);
      const target = states.get(link.target);
      return {
        source: link.source,
        target: link.target,
        active: target === "running" || target === "blocked" || (source === "completed" && target === "completed"),
        animated: target === "running",
      };
    });
  }, [graph, study, tasks]);

  const currentIds = useMemo(() => {
    if (!graph || !study) return [];
    return [
      ...tasks.filter((task) => ["running", "blocked"].includes(researchTaskStatus(study, task).state)).map((task) => task.id),
      ...graph.systemNodes.filter((node) => systemNodeForStudy(node.data, study).state === "blocked").map((node) => node.id),
    ];
  }, [graph, study, tasks]);

  const selectedTask = tasks.find((task) => task.id === selected) ?? null;
  const selectedSystem = graph?.systemNodes.find((node) => node.id === selected) ?? null;
  const systemSelection = selectedSystem && study ? systemNodeForStudy(selectedSystem.data, study) : null;
  const progress = study ? researchProgress(study) : { completed: 0, total: 0 };
  const hasRecords = Boolean(study && researchHasRecords(study));
  // 已绑定是正常状态，不需要一行说明；只有异常情况才提示。
  const statusLine = !study ? m.wf_pane_status_no_study() : draftMissing ? m.wf_pane_status_deleted() : source ? "" : m.wf_pane_status_unbound();

  return <div className="flex h-full min-h-0 flex-col bg-background text-text">
    <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-3">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary-subtle text-primary"><WorkflowIcon size={16} aria-hidden="true" /></span>
      <div className="min-w-0 flex-1"><h2 className="m-0 truncate text-base font-normal">{m.wf_pane_header({ name: name ?? m.wf_pane_unbound_name() })}</h2>{statusLine && <p role="status" className="m-0 text-xs text-subtext">{statusLine}</p>}</div>
      <Button size="small" variant="ghost" onClick={onOpenStudio}>{m.wf_pane_open_lib()}</Button>
    </header>
    {!sessionId ? <EmptyHint text={m.wf_pane_empty_no_session()} /> : studyQuery.isPending ? <p className="p-4 text-sm text-subtext">{m.wf_pane_loading()}</p> : studyQuery.error ? <ErrorState compact title={m.wf_pane_load_err()} detail={studyQuery.error.message} onRetry={() => void studyQuery.refetch()} /> : !graph ? <EmptyHint text={m.wf_pane_empty_no_wf()} /> : <>
      <div className="relative min-h-32 flex-1 border-b border-border">
        <WorkflowOverview key={`${study?.id ?? "preview"}-${plan?.version ?? 0}`} ref={overview} nodes={overviewNodes} edges={overviewEdges} selected={selected} currentIds={currentIds} onSelect={(id) => { setRecordsOpen(false); setSelected(id); }} freezeHeight={Boolean(selected) || recordsOpen} />
      </div>
      <div className="research-team-progress @container flex shrink-0 flex-wrap items-center gap-3 border-t border-border">
        <div className="flex flex-1 items-center gap-2 @max-lg:basis-full"><span className="shrink-0 text-sm text-text"><span className="text-primary">{progress.completed}</span>/{progress.total}{m.wf_pane_verified_suffix()}</span><div className="research-team-progress-track h-2 min-w-12 flex-1 overflow-hidden rounded-full" role="progressbar" aria-label={m.wf_pane_progress_aria()} aria-valuemin={0} aria-valuemax={progress.total || 1} aria-valuenow={progress.completed}><div className="h-full rounded-full bg-primary" style={{ width: `${progress.total ? progress.completed / progress.total * 100 : 0}%` }} /></div>
          <Button size="small" className="research-team-locate ms-1" disabled={!currentIds.length} onClick={() => overview.current?.locate()}><img src={appHref("/research-team/locate.svg")} alt="" width={16} height={16} />{m.wf_pane_locate_curr()}</Button></div>
        <div className="flex flex-wrap gap-3 text-xs text-subtext" aria-label={m.wf_pane_legend_aria()}>{[{ label: m.wf_pane_leg_running(), state: "running" }, { label: m.wf_pane_leg_done(), state: "completed" }, { label: m.wf_pane_leg_skip(), state: "optional" }, { label: m.wf_pane_leg_blocked(), state: "blocked" }, { label: m.wf_pane_leg_waiting(), state: "waiting" }].map((item) => <span key={item.state} className="flex items-center gap-1.5"><span data-state={item.state} className="research-team-legend-dot size-2 shrink-0 rounded-full" />{item.label}</span>)}</div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-subtext" aria-label={m.wf_pane_edge_legend_aria()}>
          <span className="flex items-center gap-1.5"><ArrowDown size={12} className="text-subtext" aria-hidden="true" />{m.wf_pane_edge_dir()}</span>
          <span className="flex items-center gap-1.5"><Diamond size={12} className="text-primary" aria-hidden="true" />{m.wf_pane_edge_branch()}</span>
          <span className="flex items-center gap-1.5"><span aria-hidden="true" className="h-0 w-4 border-t-2 border-accent-amber" />{m.wf_overview_loop_back()}</span>
        </div>
      </div>
      <section hidden={!selected && !hasRecords} className="max-h-72 shrink-0 overflow-y-auto border-t border-border" aria-label={m.wf_pane_detail_aria()}>
        {selected && !recordsOpen && (systemSelection ? <div className="flex flex-col items-start gap-2 p-3 text-sm"><strong>{systemSelection.title} · {systemSelection.label}</strong><p className="m-0 text-subtext">{systemSelection.description}</p></div>
          : selectedTask && study ? <div className="p-3"><TaskDetails study={study} task={selectedTask} runs={studyQuery.data?.runs ?? []} onOpenSession={onOpenSession} onInspectInChat={onInspectInChat} />{selectedTask.state === "running" && selectedTask.sessionId && !readOnly && <StopExpert sessionId={selectedTask.sessionId} onDone={() => void studyQuery.refetch()} />}</div> : null)}
        <ResearchPanel placement="records" sessionId={sessionId} disabled={false} recordsOpen={recordsOpen} onRecordsToggle={setRecordsOpen} />
      </section>
    </>}
  </div>;
}
