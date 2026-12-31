import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Blocks, FlaskConical, MessagesSquare, Plug, Trash2, Users, Workflow } from "lucide-react";
import { m } from "../paraglide/messages.js";
import { useLocale } from "../locale";
import { createWorkflow, deleteWorkflow, getWorkflow, listMcpServers, listWorkflowAgents, listWorkflowSkills, listWorkflows, saveWorkflow } from "../api";
import { queryClient, workspaceKey } from "../queries/client";
import { listProjectsQuery } from "../queries/projects";
import { Button, showAlert, Spinner } from "../components/ui";
import { ConfirmDialog } from "../components/ConfirmDialog";
import { ErrorState } from "../components/ErrorState";
import { AgentLibrary } from "./AgentLibrary";
import { AgentPicker } from "./AgentPicker";
import { AiWorkflowPrompt } from "./AiWorkflowPrompt";
import { SkillsLibrary } from "./SkillsLibrary";
import { McpLibrary } from "./McpLibrary";
import { ScientificOperatorLibrary } from "./ScientificOperatorLibrary";
import { listScientificOperators, resolveOperatorBaseUrl, type ScientificOperator } from "./scientificOperators";
import { WorkflowCanvas } from "./WorkflowCanvas";
import { WorkflowIssueDialog } from "./WorkflowIssueDialog";
import { WorkflowLibrary } from "./WorkflowLibrary";
import { WorkflowNameSlot } from "./nameSlot";
import { createAutosave } from "./autosave";
import { stagePendingWorkflowUse } from "./pendingUse";
import { createBlankDraft, defaultWorkflowName, generatedToDraftInput, isDefaultWorkflowName, migrateDraftLayout, migrateFixedRoutes, nextAvailableWorkflowName, removeWorkflowTask, validateWorkflowDraft, workflowDraftWarnings, workflowExpertIds, type WorkflowAgent, type WorkflowDraft, type WorkflowDraftInput, type WorkflowDraftIssue } from "./model";
import { stageWorkflowConversation } from "./conversation";
import { preloadWorkflowLayout, tidyWorkflowLayout } from "./tidy";
import { useWorkflowDraftGeneration, WORKFLOW_DRAFT_STAGES } from "./useWorkflowDraftGeneration";

function draftInput(draft: WorkflowDraft): WorkflowDraftInput {
  return {
    name: draft.name,
    objective: "",
    summary: "",
    // 画布草稿一律按自定义编排提交；literature 只是旧数据的兼容取值。
    workflow: "custom",
    tasks: draft.tasks,
    expertIds: draft.expertIds ?? [],
    positions: draft.positions,
    viewport: draft.viewport,
    // 阶段分组只占画布空间；旧草稿没有 frames 字段，按空数组处理。
    frames: draft.frames ?? [],
    // G1/G4 的手动连线同样只占画布表达；旧草稿没有这个字段，按空数组处理。
    systemLinks: draft.systemLinks ?? [],
  };
}

type SaveState = "idle" | "saving" | "saved" | "error";

export function WorkflowStudio({ projectId, sessionId = null, initialDraftId, onBackToLibrary, onOpenSession, onOpenChats }: {
  projectId?: string;
  sessionId?: string | null;
  initialDraftId?: string;
  onBackToLibrary?: () => void;
  onOpenSession: (sessionId: string, projectId: string) => void;
  onOpenChats?: () => void;
}) {
  // undefined=工作流库总览，null=新建，字符串=编辑库里这条；项目与全局共用同一个库。
  const [draftId, setDraftId] = useState<string | null | undefined>(initialDraftId ?? undefined);
  const [initialEditorTab, setInitialEditorTab] = useState<"workflow" | "agents" | "operators">("workflow");
  const [pendingOperatorDraft, setPendingOperatorDraft] = useState<{ intent: string; operatorIds: string[] } | null>(null);
  // 库页点示例卡片带来的整份预填草稿：进编辑器即上画布，不动手编辑不落库。
  const [pendingExampleDraft, setPendingExampleDraft] = useState<WorkflowDraftInput | null>(null);
  // 示例角色按本实例专家解析（代谢组示例依赖首启装好的示例专家）。与编辑器同一个
  // query key，react-query 直接命中缓存，切进编辑器不会重复请求。
  const libraryAgentsQuery = useQuery({ queryKey: workspaceKey("workflowAgents"), queryFn: ({ signal }) => listWorkflowAgents(signal) });
  useEffect(() => {
    setDraftId(initialDraftId ?? undefined);
  }, [initialDraftId]);
  if (draftId === undefined) {
    return (
      <WorkflowLibrary
        examplesDisabled={libraryAgentsQuery.isPending}
        onEdit={(id) => {
          setInitialEditorTab("workflow");
          setPendingOperatorDraft(null);
          setPendingExampleDraft(null);
          setDraftId(id);
        }}
        onUseExample={(example) => {
          setInitialEditorTab("workflow");
          setPendingOperatorDraft(null);
          setPendingExampleDraft(example.build(libraryAgentsQuery.data ?? []));
          setDraftId(null);
        }}
      />
    );
  }
  return (
    <WorkflowEditor
      key={draftId ?? "new"}
      projectId={projectId}
      sessionId={sessionId}
      draftId={draftId}
      initialTab={initialEditorTab}
      initialOperatorDraft={pendingOperatorDraft}
      initialDraft={pendingExampleDraft}
      onConsumeInitialOperatorDraft={() => setPendingOperatorDraft(null)}
      onOpenSession={onOpenSession}
      onOpenChats={onOpenChats}
      onBack={() => {
        setInitialEditorTab("workflow");
        setPendingOperatorDraft(null);
        setPendingExampleDraft(null);
        setDraftId(undefined);
        onBackToLibrary?.();
      }}
    />
  );
}

function WorkflowEditor({ projectId, sessionId = null, draftId: initialDraftId, initialTab = "workflow", initialOperatorDraft = null, initialDraft = null, onConsumeInitialOperatorDraft, onOpenSession, onOpenChats, onBack }: {
  projectId?: string;
  sessionId?: string | null;
  draftId: string | null;
  initialTab?: "workflow" | "addAgents" | "agents" | "skills" | "tools" | "operators";
  initialOperatorDraft?: { intent: string; operatorIds: string[] } | null;
  /** 预填的示例草稿：作为新建初始内容上画布，保存行为与空白新建一致（首编辑才落库）。 */
  initialDraft?: WorkflowDraftInput | null;
  onConsumeInitialOperatorDraft?: () => void;
  onOpenSession: (sessionId: string, projectId: string) => void;
  onOpenChats?: () => void;
  onBack?: () => void;
}) {
  const locale = useLocale();
  const [tab, setTab] = useState<"workflow" | "addAgents" | "agents" | "skills" | "tools" | "operators">(initialTab);
  const [operatorDraft, setOperatorDraft] = useState<{ intent: string; operatorIds: string[] } | null>(initialOperatorDraft);
  const [id, setId] = useState<string | null>(initialDraftId);
  const agentsQuery = useQuery({ queryKey: workspaceKey("workflowAgents"), queryFn: ({ signal }) => listWorkflowAgents(signal) });
  const toolsQuery = useQuery({ queryKey: workspaceKey("mcpServers"), queryFn: ({ signal }) => listMcpServers(signal) });
  const skillsQuery = useQuery({ queryKey: workspaceKey("workflowSkills"), queryFn: ({ signal }) => listWorkflowSkills(signal) });
  const operatorsQuery = useQuery({ queryKey: ["scientificOperatorsCatalog", locale], queryFn: ({ signal }) => listScientificOperators(signal) });
  const draftQuery = useQuery({
    queryKey: workspaceKey("workflowDraft", id ?? "new"),
    queryFn: ({ signal }) => getWorkflow(id as string, signal),
    enabled: id !== null,
  });
  const libraryQuery = useQuery({ queryKey: workspaceKey("workflowList"), queryFn: ({ signal }) => listWorkflows(signal) });
  // 项目列表常开：技能生效范围的绑定勾选在项目工作区内也要可用。
  const projectsQuery = useQuery({ ...listProjectsQuery() });
  // AI 生成稿整份换掉画布；生成算一次编辑，照常走自动保存。库页示例同理：预填内容当作
  // 新建的初始画布，不标脏——用户没动过就不该往库里多存一份。
  const [draft, setDraft] = useState<WorkflowDraftInput>(() => initialDraft ?? createBlankDraft());
  // 重挂载画布用：换掉整份流程后按新坐标重新自适应视野，而不是停在旧画布的缩放与位置。
  const [canvasVersion, setCanvasVersion] = useState(0);
  // AI 生成落稿前的整份旧画布：替换会盖掉用户内容，浮条留一次「回到上一版」。
  // 快照只在内存里，手动编辑或换页后就地作废，不做跨导航持久化。
  const [generationSnapshot, setGenerationSnapshot] = useState<WorkflowDraftInput | null>(null);
  const [hydrated, setHydrated] = useState(id === null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  // 设计校验问题随编辑实时重算并落在节点红标上：改好一处消一处；
  // 完整清单不在编辑期间常驻，只在「在对话中使用」提交时弹窗展示。
  const [issues, setIssues] = useState<WorkflowDraftIssue[]>([]);
  // 设计失败弹窗：AI 排流程失败 / 校验不过 / 保存失败三类共用。
  const [failure, setFailure] = useState<null | { kind: "generate" | "validation" | "save"; message?: string; issues?: WorkflowDraftIssue[] }>(null);
  // 弹窗「定位」请求：带 token 传给画布，同一节点可重复定位。
  const [focusNode, setFocusNode] = useState<{ id: string; token: number } | null>(null);
  const lastIntentRef = useRef("");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const agents = agentsQuery.data ?? [];
  const tools = toolsQuery.data ?? [];
  const skills = skillsQuery.data ?? [];
  const operators: ScientificOperator[] = operatorsQuery.data?.operators ?? [];
  const operatorBaseUrl = resolveOperatorBaseUrl(operatorsQuery.data?.runtime.baseUrl);
  const projects = projectsQuery.data ?? [];
  // 改名输入框放在全局页头的「科研首页 / 工作流」后面：受控状态仍归编辑器，
  // 槽位由 App 提供；单独渲染编辑器（槽位不存在）时留在工具栏里。
  const nameSlot = useContext(WorkflowNameSlot);
  // 手动起名撞名：照常自动保存（后端自动加序号），输入框旁给温和提示和预期新名，不报错打断。
  const otherWorkflowNames = (libraryQuery.data ?? []).filter((entry) => entry.id !== id).map((entry) => entry.name);
  const collisionTarget = draft.name.trim() ? nextAvailableWorkflowName(draft.name, otherWorkflowNames) : "";
  const nameCollides = Boolean(collisionTarget && collisionTarget !== draft.name.trim());
  const nameCollisionTitle = nameCollides ? m.wf_st_name_collision_title({ target: collisionTarget }) : undefined;
  const nameInput = <input aria-label={m.wf_st_name_aria()} value={draft.name} maxLength={200} placeholder={defaultWorkflowName()} title={nameCollisionTitle} onChange={(event) => change({ ...draft, name: event.target.value })} className="h-8 w-56 min-w-0 max-w-full rounded-md border border-transparent bg-transparent px-1.5 text-sm font-medium text-text transition-colors hover:border-border focus:border-border focus:bg-background focus:outline-none" />;
  const nameField = <>{nameInput}{nameCollides && <span role="status" className="hidden shrink-0 whitespace-nowrap text-xs text-subtext lg:inline" title={nameCollisionTitle}>{m.wf_st_name_collision_hint()}</span>}</>;

  // AI 排流程：进度与流式节点挂在编排页上，切标签页也不会丢；生成期间画布只作预览，
  // 不写回 canonical 草稿，也不触发自动保存。
  const generation = useWorkflowDraftGeneration({
    onGenerated: (generated) => applyGenerated(generated, true),
    onError: (message) => setFailure({ kind: "generate", message }),
  });
  const previewDraft = useMemo(
    () => (generation.previewTasks.length > 0 ? generatedToDraftInput({ name: "", tasks: generation.previewTasks }) : null),
    [generation.previewTasks],
  );
  const generationStage = WORKFLOW_DRAFT_STAGES.find((step) => step.key === generation.stage) ?? WORKFLOW_DRAFT_STAGES[0];

  // 自动保存按最新渲染状态取值：定时器闭包里只留 ref，避免拿到旧草稿。
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const saveStateRef = useRef(saveState);
  saveStateRef.current = saveState;
  const saverRef = useRef<ReturnType<typeof createAutosave> | null>(null);
  const persistRef = useRef<(() => Promise<WorkflowDraft>) | undefined>(undefined);

  useEffect(() => {
    if (hydrated || draftQuery.isPending) return;
    const saved = draftQuery.data;
    if (!saved) return;
    const loaded = migrateDraftLayout(draftInput(saved));
    // 旧的固定规则分流在打开时统一转成智能体判断：判断方式变了，算一次编辑并自动保存，
    // 而不是只在内存里转换。
    const converted = migrateFixedRoutes(loaded);
    setDraft(converted);
    setDirty(converted !== loaded);
    if (converted !== loaded) ensureSaver().schedule();
    setHydrated(true);
  }, [draftQuery.data, draftQuery.isPending, hydrated]);

  function invalidateLibrary() {
    void queryClient.invalidateQueries({ queryKey: workspaceKey("workflowList") });
    void queryClient.invalidateQueries({ queryKey: workspaceKey("workflowDraft") });
  }

  function change(next: WorkflowDraftInput) {
    setDraft(next);
    setDirty(true);
    setIssues(validateWorkflowDraft(next, agents));
    ensureSaver().schedule();
    // 手动编辑视为接受当前画布：生成前的快照就此作废，撤销条退场。
    setGenerationSnapshot(null);
  }

  // 生成会整份替换画布：已有内容先让用户确认，名字只在空白画布或默认名下才跟随生成稿。
  // 流式模式在开始生成前就确认过（旧节点要先退场），落稿时不再问第二遍。
  // 落稿前先按同一套规则整理一次：生成稿打开就是分好层的，不用再点一次「整理布局」。
  // 这时节点还没上屏、量不到真实高度，按默认卡片尺寸排；之后随时可以再整理。
  async function applyGenerated(generated: WorkflowDraftInput, confirmed = false): Promise<boolean> {
    if (!confirmed && draft.tasks.length > 0 && !window.confirm(m.wf_st_confirm_replace())) return false;
    const keepName = draft.tasks.length > 0 && Boolean(draft.name.trim()) && !isDefaultWorkflowName(draft.name);
    // 快照在确认之后、排版等待之前取：生成要跑几秒，取晚了可能拿到编辑中的新状态。
    // 空画布没有可丢的内容，不留快照也不出浮条。
    const previous = draft.tasks.length > 0 ? draft : null;
    const layout = await tidyWorkflowLayout({ tasks: generated.tasks }).catch((cause: unknown) => {
      console.error("Failed to tidy generated layout; falling back to layered grid", cause);
      return null;
    });
    setCanvasVersion((version) => version + 1);
    const next = keepName ? { ...generated, name: draft.name } : generated;
    change(layout ? { ...next, positions: { ...next.positions, ...layout.positions } } : next);
    if (previous) setGenerationSnapshot(previous);
    return true;
  }

  /** 回到生成前的画布：整份换回快照并重挂画布，按旧坐标重新自适应视野。撤销本身算一次编辑，照常自动保存。 */
  function undoGeneration() {
    const snapshot = generationSnapshot;
    if (!snapshot) return;
    change(snapshot);
    setCanvasVersion((version) => version + 1);
  }

  /** AI 排流程开始：确认替换放在生成之前，随后的节点逐个落到预览画布上。 */
  function startGeneration(intent: string): boolean {
    if (draft.tasks.length > 0 && !window.confirm(m.wf_st_confirm_replace_start())) return false;
    lastIntentRef.current = intent;
    // 生成期间画布切到流式预览：上一轮的校验红标和失败弹窗都不再适用，先清掉。
    setFailure(null);
    setIssues([]);
    // 生成要跑好几秒，趁这段时间把排布引擎预载好，落稿时排版是瞬时的。
    preloadWorkflowLayout();
    generation.start(intent);
    return true;
  }

  async function persist(): Promise<WorkflowDraft> {
    // 自动保存不卡命名：空名兜底为默认名；内容校验仍由「在对话中使用」提交时把关。
    const input = draft.name.trim() ? draft : { ...draft, name: defaultWorkflowName() };
    const saved = id ? await saveWorkflow(id, input) : await createWorkflow(input, projectId ?? "");
    setId(saved.id);
    // 请求在飞期间用户又改了名字时，保留新输入并补排一次保存；没动过才采用服务端（可能加了序号）的名字。
    const nameStillCurrent = draftRef.current.name === draft.name;
    const savedInput = draftInput(saved);
    setDraft(nameStillCurrent ? savedInput : { ...savedInput, name: draftRef.current.name });
    setDirty(!nameStillCurrent);
    if (!nameStillCurrent) ensureSaver().schedule();
    invalidateLibrary();
    return saved;
  }
  persistRef.current = persist;

  // 卸载会清空 saverRef（StrictMode 也会走一遍），所以按需重建而不是只在渲染期初始化。
  function ensureSaver() {
    if (!saverRef.current) {
      saverRef.current = createAutosave(async () => {
        if (!dirtyRef.current) return;
        setSaveState("saving");
        try {
          await persistRef.current?.();
          setSaveState("saved");
        } catch (cause) {
          setSaveState("error");
          // 自动保存失败不再吞掉原因：弹窗给出后端的一句话解释，页头的状态与重试保持原样。
          setFailure({ kind: "save", message: cause instanceof Error ? cause.message : String(cause) });
        }
      });
    }
    return saverRef.current;
  }

  // 卸载或关闭页面前，把还没落盘的改动补发一次；fetch 不随组件卸载中断。
  useEffect(() => {
    const current = ensureSaver();
    const onHide = () => { void current.dispose().catch(() => {}); };
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("pagehide", onHide);
      void current.dispose().catch(() => {});
      saverRef.current = null;
    };
  }, []);

  function addAgents(agentIds: string[]) {
    const selected = new Set(agentIds);
    const expertIds = workflowExpertIds(draft).filter((id) => !selected.has(id));
    change({ ...draft, expertIds: [...expertIds, ...selected] });
    setTab("workflow");
  }

  function removeAgent(agent: WorkflowAgent) {
    const used = draft.tasks.filter((task) => task.role === agent.id);
    if (used.length && !window.confirm(m.wf_st_confirm_remove_agent({ name: agent.name, count: used.length }))) return;
    let next: WorkflowDraftInput = { ...draft, expertIds: workflowExpertIds(draft).filter((id) => id !== agent.id) };
    for (const task of used) next = removeWorkflowTask(next, task.id);
    change(next);
  }

  async function remove() {
    // 先停掉防抖定时器：否则删除落库后自动保存会把这条草稿重新写回来。
    saverRef.current?.cancel();
    setBusy(true);
    try {
      await deleteWorkflow(id as string);
      invalidateLibrary();
      showAlert(m.wf_lib_deleted_ok(), "success");
      onBack?.();
    } catch (error) {
      showAlert(error instanceof Error ? error.message : String(error), "error");
    } finally {
      setBusy(false);
    }
  }

  async function back() {
    setBusy(true);
    try {
      await saverRef.current?.flush();
      if (saveStateRef.current === "error") {
        showAlert(m.wf_st_autosave_err(), "error");
        return;
      }
      onBack?.();
    } finally {
      setBusy(false);
    }
  }

  async function submit() {
    const validation = validateWorkflowDraft(draft, agents);
    if (validation.length) {
      setIssues(validation);
      setFailure({ kind: "validation", issues: validation });
      return;
    }
    // 孤岛任务不拦提交（多起点并行是合法用法），但要让研究负责人知情确认。
    const warnings = workflowDraftWarnings(draft, agents);
    if (warnings.length && !window.confirm(m.wf_st_confirm_islands({ warnings: warnings.join("\n") }))) return;
    setBusy(true);
    try {
      saverRef.current?.cancel();
      const saved = await persist();
      if (projectId && sessionId) {
        // 已有会话沿用文本预填；换绑由服务端的绑定锁定规则约束。
        stageWorkflowConversation(projectId, sessionId, saved);
        onOpenSession(sessionId, projectId);
      } else if (projectId) {
        // 新会话在对话页以工作流模式开始：记待用标记，首条消息发送时绑定并锁定。
        stagePendingWorkflowUse(saved);
        onOpenSession("new", projectId);
      } else {
        // 全局工作流：还不知道用哪个项目，先记待用标记，回主对话页选择。
        stagePendingWorkflowUse(saved);
        onOpenChats?.();
      }
    } catch (error) {
      // 提交阶段的保存失败（后端校验、网络）也走统一弹窗，而不是一闪而过的 toast。
      setFailure({ kind: "save", message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  }

  /** 弹窗「定位」：问题能落到任务上时，选中并取景到画布对应节点。 */
  function locateIssue(issue: WorkflowDraftIssue) {
    const taskId = issue.taskIds?.[0];
    if (!taskId) return;
    setFocusNode({ id: taskId, token: (focusNode?.token ?? 0) + 1 });
  }

  return <>
    <div className="flex h-full min-h-0 flex-col bg-background">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-4 py-2 win-titlebar:pe-38">
        <div className="flex items-center gap-1" role="group" aria-label={m.wf_st_res_aria()}>
          {onBack && <Button variant="ghost" disabled={busy} onClick={() => void back()}><ArrowLeft size={15} />{m.wf_st_back_lib()}</Button>}
          {/* 入口只属于编排页，排在资源标签页之前；切到其他标签页时不占位。 */}
          {tab === "workflow" && <AiWorkflowPrompt disabled={!hydrated} onGenerate={startGeneration} />}
          <Button variant="ghost" active={tab === "workflow"} aria-pressed={tab === "workflow"} onClick={() => setTab("workflow")}><Workflow size={15} />{m.wf_st_tab_workflow()}</Button>
          <Button variant="ghost" active={tab === "agents"} aria-pressed={tab === "agents"} onClick={() => setTab("agents")}><Users size={15} />Agents <span className="text-xs text-subtext">{agents.length}</span></Button>
          <Button variant="ghost" active={tab === "skills"} aria-pressed={tab === "skills"} onClick={() => setTab("skills")}><Blocks size={15} />Skills <span className="text-xs text-subtext">{skills.length}</span></Button>
          <Button variant="ghost" active={tab === "tools"} aria-pressed={tab === "tools"} onClick={() => setTab("tools")}><Plug size={15} />MCP <span className="text-xs text-subtext">{tools.length}</span></Button>
          <Button variant="ghost" active={tab === "operators"} aria-pressed={tab === "operators"} onClick={() => setTab("operators")}><FlaskConical size={15} />{m.wf_op_lib_title()} <span className="text-xs text-subtext">{operators.length}</span></Button>
        </div>
        {tab === "workflow" && <>
          {!nameSlot && nameField}
          <div className="ms-auto flex flex-wrap items-center gap-2">
            {id && <Button variant="ghost" disabled={busy} onClick={() => setConfirmRemove(true)}><Trash2 size={14} />{m.wf_mcp_delete_btn()}</Button>}
            <span role="status" className="text-xs text-subtext">{saveState === "saving" ? m.wf_st_state_saving() : saveState === "error" ? m.wf_st_state_error() : saveState === "saved" ? m.wf_st_state_saved() : ""}</span>
            {saveState === "error" && <Button variant="ghost" onClick={() => void saverRef.current?.flush()}>{m.wf_st_retry()}</Button>}
            <Button variant="primary" disabled={busy || agentsQuery.isPending} onClick={() => void submit()}>{busy ? <Spinner /> : <MessagesSquare size={14} />}{m.wf_st_use_in_chat()}</Button>
          </div>
        </>}
      </header>
      {agentsQuery.isPending || toolsQuery.isPending || skillsQuery.isPending || !hydrated ? <div role="status" className="flex flex-1 items-center justify-center gap-2 text-sm text-subtext"><Spinner />{m.wf_st_loading_res()}</div> : agentsQuery.error || toolsQuery.error || skillsQuery.error || draftQuery.error ? <ErrorState title={m.wf_st_load_res_err()} detail={(agentsQuery.error ?? toolsQuery.error ?? skillsQuery.error ?? draftQuery.error) instanceof Error ? String((agentsQuery.error ?? toolsQuery.error ?? skillsQuery.error ?? draftQuery.error) as Error) : undefined} onRetry={() => { void agentsQuery.refetch(); void toolsQuery.refetch(); void skillsQuery.refetch(); void draftQuery.refetch(); void libraryQuery.refetch(); }} /> : tab === "addAgents" ? <AgentPicker agents={agents} existingAgentIds={workflowExpertIds(draft)} onAdd={addAgents} onBack={() => setTab("workflow")} /> : tab === "agents" ? <AgentLibrary agents={agents} mcpServers={tools} userSkills={skills.filter((skill) => skill.source === "user")} operators={operators} operatorBaseUrl={operatorBaseUrl} pendingOperatorDraft={operatorDraft} onConsumePendingOperatorDraft={() => { setOperatorDraft(null); onConsumeInitialOperatorDraft?.(); }} onChanged={() => agentsQuery.refetch()} /> : tab === "skills" ? <SkillsLibrary skills={skills} agents={agents} projects={projects} projectId={projectId} sessionId={sessionId} onOpenSession={onOpenSession} onOpenChats={onOpenChats} onChanged={() => skillsQuery.refetch()} /> : tab === "tools" ? <McpLibrary /> : tab === "operators" ? <ScientificOperatorLibrary onSkillCreated={() => skillsQuery.refetch()} onCreateAgentWithOperators={(ops, intent) => { setOperatorDraft({ intent, operatorIds: ops.map((op) => op.id) }); setTab("agents"); }} /> : <div className="relative flex min-h-0 flex-1 flex-col">
        <WorkflowCanvas key={canvasVersion} draft={previewDraft ?? draft} agents={agents} onChange={previewDraft ? () => {} : change} preview={Boolean(previewDraft)} issues={previewDraft ? [] : issues} focusNode={focusNode} onAddAgents={() => setTab("addAgents")} onRemoveAgent={removeAgent} />
        {generation.running && <div className="pointer-events-none absolute inset-x-0 top-3 z-20 flex flex-col items-center gap-1 px-4">
          <div role="status" aria-label={m.wf_st_gen_aria()} className="pointer-events-auto flex flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded-full border border-border bg-background px-4 py-2 text-sm shadow-dropdown">
            <span className="flex items-center gap-2"><Spinner />{generationStage.label}</span>
            <span className="text-xs text-subtext">{m.wf_st_gen_waited({ sec: generation.elapsed })}</span>
            {generation.previewTasks.length > 0 && <span className="text-xs text-subtext">{m.wf_st_gen_nodes({ count: generation.previewTasks.length })}</span>}
            <Button size="small" variant="ghost" onClick={generation.stop}>{m.wf_st_gen_stop()}</Button>
          </div>
          {generation.thinking && <div className="flex max-w-[min(36rem,80vw)] justify-end overflow-hidden rounded-full border border-border bg-background/90 px-3 py-1 shadow-sm">
            <span aria-hidden="true" className="whitespace-nowrap text-xs text-subtext">{generation.thinking}</span>
          </div>}
        </div>}
        {/* 生成替换不可逆地盖掉了旧画布：浮条常驻到用户动手（撤销/知道了/任何手动编辑），不自动消失。 */}
        {!generation.running && generationSnapshot && <div className="pointer-events-none absolute inset-x-0 top-3 z-20 flex justify-center px-4">
          <div role="status" aria-label={m.wf_st_gen_replaced_aria()} className="pointer-events-auto flex flex-wrap items-center justify-center gap-x-3 gap-y-1 rounded-full border border-border bg-background px-4 py-2 text-sm shadow-dropdown">
            <span>{m.wf_st_gen_replaced()}</span>
            <button type="button" className="text-primary underline-offset-2 hover:underline" onClick={undoGeneration}>{m.wf_st_gen_undo()}</button>
            <button type="button" className="text-subtext transition-colors hover:text-text" onClick={() => setGenerationSnapshot(null)}>{m.wf_st_gen_dismiss()}</button>
          </div>
        </div>}
      </div>}
      {nameSlot && createPortal(<><span aria-hidden="true" className="shrink-0">/</span>{nameField}</>, nameSlot)}
    </div>
    {confirmRemove && <ConfirmDialog
      title={m.wf_lib_del_title()}
      description={<>{m.wf_lib_del_desc({ name: draft.name })}</>}
      confirmLabel={m.wf_mcp_delete_btn()}
      danger
      pendingLabel={m.wf_lib_deleting()}
      onConfirm={remove}
      onClose={() => setConfirmRemove(false)}
    />}
    {failure && <WorkflowIssueDialog
      title={failure.kind === "generate" ? m.wf_st_err_generate() : failure.kind === "validation" ? m.wf_st_err_validation() : m.wf_st_err_save()}
      message={failure.message}
      issues={failure.issues}
      closeLabel={failure.kind === "validation" ? m.wf_st_fix_issues() : m.wf_ab_close()}
      cancelLabel={failure.kind === "validation" ? m.wf_al_cancel() : undefined}
      retryLabel={failure.kind === "validation" ? undefined : m.wf_st_retry()}
      onRetry={failure.kind === "generate"
        ? () => { setFailure(null); startGeneration(lastIntentRef.current); }
        : failure.kind === "save" ? () => { setFailure(null); void saverRef.current?.flush(); } : undefined}
      onLocate={failure.kind === "validation" ? locateIssue : undefined}
      onClose={() => setFailure(null)}
    />}
  </>;
}
