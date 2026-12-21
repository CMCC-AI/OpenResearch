import { useMutation, useQuery } from "@tanstack/react-query";
import { CancelledError } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { ArrowDown, MessageSquareQuote, MoreHorizontal } from "lucide-react";
import { appBasePath } from "../appBasePath";
import {
  createChatSession,
  DEMO_PROJECT_ID,
  DEMO_RUN_EXPERIMENT_PROMPT,
  DEMO_SEEDED_LEAF_IDS,
  getChatSession,
  getResearchStudy,
  openSideChat,
  reconcileReasoning,
  reconcileServiceTier,
  respondChat,
  sendChatMessage,
  setChatSessionAutonomy,
  getChatSubmission,
  HttpResponseError,
  type Autonomy,
  type ChatImageAttachment,
  type ChatMessage,
  type ChatSession,
  type Harness,
  type PromptAnswer,
} from "../api";
import { bashCommand } from "../bashCommand";
import { useClock } from "../useClock";
import { isChatLayoutPending } from "../chatLayout";
import {
  pendingPlanForTurn,
  pendingQuestionId,
  promptPartsById,
  streamTailIsText,
  streamTailTool,
  unreadAfterBusyChange,
} from "../chatRendering";
import { reconcileSubmission } from "../chatSubmission";
import { createClientTurnId } from "../clientTurnId";
import {
  effectiveCommandPlanMode,
  parseComposerCommand,
  resolveComposerCommand,
  slashCommandContext,
  takesArgument,
} from "../composerCommands";
import { activePath, type TranscriptGuest } from "../transcriptTree";
import {
  clearPersistedComposerDraft,
  composerStashContent,
  persistComposerDraft,
  restoreComposerStash,
  EMPTY_COMPOSER_STASH,
  getComposerStashStore,
  getResearchSubmissionStore,
  type ComposerAnnotation,
  type ComposerAttachment,
} from "../composerStash";
import { ltr } from "../i18n";
import { droppedMaterials } from "../materialUploads";
import { m } from "../paraglide/messages.js";
import {
  beginPendingFlight,
  hasPendingFlight,
  pendingJournal,
  pendingKey,
  pendingOwner,
  pendingScope,
  recoveredSettings,
  rescopePendingSignature,
  samePendingComposer,
  subscribePendingFlights,
  PendingConflictError,
  type PendingSubmission,
} from "../pendingSubmissions";
import { useOptionalAuthSession } from "../product/AuthSession";
import { getChatMessagesQuery, listChatSessionsQuery } from "../queries/chat";
import { useChatState } from "../queries/chatStore";
import {
  deletedSessionIds,
  getWorkspaceGeneration,
  getWorkspaceIdentity,
  isCurrentScope,
  queryClient,
  setScopedQueryData,
  workspaceKey,
} from "../queries/client";
import { markLiveUpdate } from "../queries/live";
import { getHarnessesQuery } from "../queries/settings";
import { getUiStateQuery } from "../queries/projects";
import { researchModes } from "../research";
import { researchConversationStatus } from "../researchConversationStatus";
import { expertSessionContext, mainSessionId } from "../researchSessions";
import { expertTimelineEntries, researchTimelineActive, type ExpertTimelineEntry } from "../researchTimeline";
import { composerDraftEvent, takeComposerHandoff } from "../workflow/conversation";
import { takePendingWorkflowUse } from "../workflow/pendingUse";
import { ChatLoadingShell } from "./ChatLoadingShell";
import { ChatImageScope } from "./Md";
import { McpProposalCards } from "./McpProposalCards";
import { defaultSelection, usePopover, type ModelSelection } from "./ModelPicker";
import { ModelQuotaCard } from "./ModelQuotaCard";
import { type SessionFilter } from "./NativeSidebarRows";
import { PlanStrip } from "./PlanStrip";
import { useReadOnlyWorkspace } from "./ReadOnlyWorkspace";
import { ExpertSpeechRow, ResearchConversation } from "./ResearchConversation";
import { ComposerSkillChips } from "./SkillChips";
import { Button, IconButton, LoadingRow, showAlert, Spinner } from "./ui";
import { type WorkMode } from "./WorkModeSwitch";
import {
  CHAT_ANNOTATION_HIGHLIGHT_NAME,
  SIDE_CHAT_ANNOTATION_HIGHLIGHT_NAME,
  useAnnotationHighlights,
  useTranscriptSelection,
  type SelectionAction,
} from "./chat/annotations";
import { ChatHeader, ChatPaneFallback } from "./chat/ChatHeader";
import { ChatRail } from "./chat/ChatRail";
import { ComposerActionBar } from "./chat/ComposerActionBar";
import { ComposerBoxBanners, DemoComposerHint } from "./chat/ComposerBanners";
import { firstPendingPermission, renderParts } from "./chat/MessageParts";
import { DockedPromptsContext, PromptCard } from "./chat/PromptCard";
import { QueuedMessagesBar } from "./chat/QueuedMessagesBar";
import { MaterialScopeContext } from "../materialNavigation";
import { Transcript } from "./chat/Transcript";
import { type ChatPanelProps } from "./chat/types";
import { useChatComposerControls } from "./chat/useChatComposerControls";
import { useChatSessionOps } from "./chat/useChatSessionOps";

export { DockedPromptsContext, PromptCard } from "./chat/PromptCard";
export {
  findPartById,
  Message,
  spawnRowTitle,
  startsTurn,
  SubagentTranscript,
} from "./chat/MessageParts";
export { Transcript } from "./chat/Transcript";
export type { ChatPanelProps } from "./chat/types";

const NO_MESSAGES: ChatMessage[] = [];
const EMPTY_SESSIONS: ChatSession[] = [];
const EMPTY_GUESTS: TranscriptGuest[] = [];
const EMPTY_RECOVERY_OVERRIDES = {};
const EMPTY_HARNESSES: Harness[] = [];

/** Reconcile the settings attached to a selected model without treating the
 * catalog as an allowlist. The picker deliberately accepts free-form ids, so
 * a user preference must never be overwritten with `defaultModel` just because
 * the provider hasn't surfaced that id; only its service tier and reasoning
 * variant are clamped to what the active harness/model accepts. */
export function deriveComposerSelection(
  rawSelection: ModelSelection | null,
  activeHarness: Harness | undefined,
): ModelSelection | null {
  if (!rawSelection) return null;
  const model = rawSelection.model ?? null;
  return {
    ...rawSelection,
    model,
    serviceTier: reconcileServiceTier(activeHarness, model, rawSelection.serviceTier),
    reasoningLevel: reconcileReasoning(activeHarness, model, rawSelection.reasoningLevel),
  };
}

export function ChatPanel({
  onOpenResearch,
  onOpenWorkflow,
  onInspectInWorkflow,
  focusGuest,
  projectId,
  projectName,
  contentLoading = false,
  contentError = null,
  onRetryContent,
  onCollapseRail,
  railOpen,
  railWidth,
  onShowRail,
  onNewProject,
  mainView,
  onSelectMainView: _onSelectMainView,
  onOpenFile,
  onOpenRun,
  runExperimentName,
  onOpenExperiment,
  experimentName,
  onOpenPlan,
  onOpenSubagent,
  runtime,
  onOpenDemoWelcome,
  composerFocusNonce = 0,
  activeSessionId,
  onActiveSessionChange,
  preferredAgent,
  onPreferredAgentChange,
  preferredAutonomy,
  onPreferredAutonomyChange,
  embedded = false,
  sideParentSessionId,
  onOpenSideChat,
  onRunSetup,
  children,
}: ChatPanelProps) {
  const readOnly = useReadOnlyWorkspace();
  const setChatSessionAutonomyMutation = useMutation({
    mutationFn: (args: Parameters<typeof setChatSessionAutonomy>) => setChatSessionAutonomy(...args),
  });
  const openSideChatMutation = useMutation({ mutationFn: openSideChat });
  const createChatSessionMutation = useMutation({
    mutationFn: (args: Parameters<typeof createChatSession>) => createChatSession(...args),
  });

  const sessionsOptions = useMemo(() => listChatSessionsQuery(projectId), [projectId]);
  const { data: sessions = EMPTY_SESSIONS } = useQuery(sessionsOptions);
  const setSessions = useCallback((value: React.SetStateAction<ChatSession[]>) => {
    setScopedQueryData(sessionsOptions.queryKey, (current) => {
      if (!current) return undefined;
      const next = typeof value === "function" ? value(current) : value;
      const previous = new Map(current.map((row) => [row.id, row]));
      for (const row of next) {
        if (previous.get(row.id) !== row) markLiveUpdate(queryClient, sessionsOptions.queryKey, row.id);
        previous.delete(row.id);
      }
      for (const id of previous.keys()) markLiveUpdate(queryClient, sessionsOptions.queryKey, id);
      return next;
    });
  }, [sessionsOptions]);

  const activeId = activeSessionId;
  const onActiveSessionChangeRef = useRef(onActiveSessionChange);
  onActiveSessionChangeRef.current = onActiveSessionChange;
  const projectVisitRef = useRef({ projectId });
  if (projectVisitRef.current.projectId !== projectId) projectVisitRef.current = { projectId };

  const [sessionFilter, setSessionFilter] = useState<SessionFilter>("active");
  const [draft, setDraft] = useState("");
  const [researchMode, setResearchMode] = useState<WorkMode>("normal");
  // 新会话预选绑定的保存工作流；发送时随会话创建一起落库并锁定。
  const [workflowDraftId, setWorkflowDraftId] = useState<string | null>(null);
  const [demoHintDismissed, setDemoHintDismissed] = useState(false);
  const [annotations, setAnnotations] = useState<ComposerAnnotation[]>([]);
  const annotationId = useRef(0);
  const composerScopeRef = useRef({ projectId, activeId, mainView });
  if (
    composerScopeRef.current.projectId !== projectId ||
    composerScopeRef.current.activeId !== activeId ||
    composerScopeRef.current.mainView !== mainView
  ) {
    composerScopeRef.current = { projectId, activeId, mainView };
  }

  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [uploadingMaterials, setUploadingMaterials] = useState(false);
  const uploadingMaterialsRef = useRef(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [imageRefusedFor, setImageRefusedFor] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);

  const stashKey = activeId ?? `${projectId}:new`;
  const composerStashRef = useRef(getComposerStashStore(getWorkspaceGeneration()));
  const researchSubmissions = getResearchSubmissionStore(getWorkspaceGeneration());
  const homeSubmission = researchSubmissions.get(stashKey);
  const [startingHomeSubmission, setStartingHomeSubmission] = useState<string | null>(null);
  const composerLiveRef = useRef(EMPTY_COMPOSER_STASH);
  composerLiveRef.current = { draft, attachments, annotations, workMode: researchMode, workflowDraftId };

  const composerPrefillOffer =
    projectId === DEMO_PROJECT_ID && !embedded &&
      sessions.length > 0 &&
      sessions.every((session) => session.sideParentSessionId || DEMO_SEEDED_LEAF_IDS[session.id] === session.activeLeafId)
      ? DEMO_RUN_EXPERIMENT_PROMPT
      : null;
  const prefillScopeRef = useRef<string | null>(null);
  if (composerPrefillOffer !== null && prefillScopeRef.current === null && activeId !== null) {
    prefillScopeRef.current = stashKey;
  }
  const composerPrefill = stashKey === prefillScopeRef.current ? composerPrefillOffer : null;

  useLayoutEffect(() => {
    const restored = restoreComposerStash(getWorkspaceGeneration(), stashKey);
    composerLiveRef.current = restored;
    setDraft(restored.draft);
    setResearchMode(restored.workMode ?? "normal");
    setWorkflowDraftId(restored.workflowDraftId ?? null);
    setAttachments(restored.attachments);
    setAnnotations(restored.annotations);
    setImageRefusedFor(null);
    return () => {
      const stashed = composerStashContent(composerLiveRef.current, composerPrefill);
      if (stashed) {
        composerStashRef.current.set(stashKey, stashed);
        persistComposerDraft(stashKey, {
          draft: stashed.draft,
          workMode: stashed.workMode,
          workflowDraftId: stashed.workflowDraftId,
        }, true);
      } else {
        composerStashRef.current.delete(stashKey);
        clearPersistedComposerDraft(stashKey);
      }
    };
  }, [stashKey, composerPrefill]);

  useEffect(() => {
    const hasOwnDraft = draft !== "" && draft !== composerPrefill;
    if (hasOwnDraft || workflowDraftId) {
      persistComposerDraft(stashKey, {
        draft: draft === composerPrefill ? "" : draft,
        workMode: researchMode,
        workflowDraftId,
      });
    } else {
      clearPersistedComposerDraft(stashKey);
    }
  }, [stashKey, draft, researchMode, workflowDraftId, composerPrefill]);

  useEffect(() => {
    if (embedded || readOnly || mainView !== "chat") return;
    const request = takeComposerHandoff(projectId, activeId);
    if (!request) return;
    const current = composerLiveRef.current;
    const next = current.draft.startsWith(request) ? current.draft : request + current.draft;
    composerLiveRef.current = { ...current, draft: next };
    setDraft(next);
    window.requestAnimationFrame(() => composerRef.current?.focus());
  }, [projectId, activeId, mainView, embedded, readOnly]);

  useEffect(() => {
    if (embedded || readOnly || mainView !== "chat") return;
    const applyDraft = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId: string; sessionId: string | null }>).detail;
      if (detail.projectId !== projectId || detail.sessionId !== activeId) return;
      const request = takeComposerHandoff(projectId, activeId);
      if (!request) return;
      const current = composerLiveRef.current;
      const next = current.draft.startsWith(request) ? current.draft : request + current.draft;
      composerLiveRef.current = { ...current, draft: next };
      setDraft(next);
      window.requestAnimationFrame(() => composerRef.current?.focus());
    };
    window.addEventListener(composerDraftEvent, applyDraft);
    return () => window.removeEventListener(composerDraftEvent, applyDraft);
  }, [projectId, activeId, mainView, embedded, readOnly]);

  useEffect(() => {
    if (embedded || readOnly || mainView !== "chat" || activeId !== null) return;
    const pending = takePendingWorkflowUse();
    if (!pending) return;
    setResearchMode("workflow");
    setWorkflowDraftId(pending.draftId);
  }, [projectId, activeId, mainView, embedded, readOnly]);

  const researchState = useQuery({
    queryKey: workspaceKey("researchStudy", activeId),
    queryFn: ({ signal }) => getResearchStudy(activeId!, signal),
    enabled: Boolean(activeId) && !embedded,
    refetchInterval: (query) =>
      ["active", "paused"].includes(query.state.data?.study?.status ?? "") ? 2500 : false,
  });
  const expertContext = expertSessionContext(sessions.find((session) => session.id === activeId), researchState.data?.study);
  const sidebarActiveId = mainSessionId(activeId, sessions);
  const workflowBound = Boolean(researchState.data?.study?.plans.at(-1)?.workflowSource);
  const currentWorkMode: WorkMode = activeId
    ? (workflowBound ? "workflow" : researchState.data?.study?.mode ?? "normal")
    : researchMode;
  // 工作流入口按对话模式隔离：只在普通对话（或尚无会话）时出现，研究/工作流模式下隐藏。
  const workflowChooserAllowed = (!activeId || Boolean(researchState.data)) && currentWorkMode === "normal";

  const settingsMutationTail = useRef<Promise<void>>(Promise.resolve());
  const settingsMutationSeq = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const [state, dispatch, historyQuery] = useChatState(projectId, mainView === "chat" ? activeId : null);
  const harnessesQuery = useQuery(getHarnessesQuery());
  const uiStateQuery = useQuery(getUiStateQuery());
  const { data: harnesses = EMPTY_HARNESSES } = harnessesQuery;
  const [selection, setSelection] = useState<ModelSelection | null>(preferredAgent);
  useEffect(() => setSelection(preferredAgent), [preferredAgent]);
  const [sessionOverride, setSessionOverride] = useState<Partial<ModelSelection>>({});
  const [sideDraftAutonomy, setSideDraftAutonomy] = useState<Autonomy | null>(null);
  useEffect(() => setSideDraftAutonomy(null), [sideParentSessionId]);
  const [recoveryOverrides, setRecoveryOverrides] = useState<
    Partial<ModelSelection> & { planMode?: boolean }
  >(EMPTY_RECOVERY_OVERRIDES);
  const activeLeafRef = useRef<string | null>(null);
  const preparingSend = useRef(false);
  const pendingClientTurn = useRef<{ signature: string; id: string; sessionId: string | null; mode?: "steer" } | null>(null);
  const pendingAuth = useOptionalAuthSession();
  const pendingActor = pendingAuth?.user ? pendingOwner(pendingAuth.accountUrl, pendingAuth.user.id) : null;
  const runtimeIdentity = getWorkspaceIdentity();
  const pendingStorageScope = !readOnly && pendingActor && runtimeIdentity
    ? pendingScope(pendingActor, appBasePath, runtimeIdentity, projectId)
    : null;
  const [pendingRecovery, setPendingRecovery] = useState<PendingSubmission | null>(null);
  const [pendingLoading, setPendingLoading] = useState(false);
  const [pendingRefresh, setPendingRefresh] = useState(0);

  const threadRef = useRef<HTMLDivElement>(null);
  const threadInnerRef = useRef<HTMLDivElement>(null);
  const scrollToEndRef = useRef<(() => void) | null>(null);
  const stickToBottom = useRef(true);
  const programmaticScroll = useRef<number | null>(null);
  const lastTranscriptTop = useRef(0);
  const [transcriptAtBottom, setTranscriptAtBottom] = useState(true);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const dataSources = usePopover();

  const addTranscriptSelection = useCallback((sel: Pick<SelectionAction, "text" | "range">) => {
    annotationId.current += 1;
    setAnnotations((current) => [
      ...current,
      { id: `annotation-${annotationId.current}`, ...sel },
    ]);
    composerRef.current?.focus();
  }, []);
  const transcriptSelection = useTranscriptSelection(threadInnerRef, addTranscriptSelection);
  useAnnotationHighlights(annotations, embedded ? SIDE_CHAT_ANNOTATION_HIGHLIGHT_NAME : CHAT_ANNOTATION_HIGHLIGHT_NAME);

  useEffect(() => {
    transcriptSelection.dismiss();
  }, [activeId, projectId, transcriptSelection.dismiss]);

  const openSession = sessions.find((s) => s.id === activeId);
  const savedSelection = defaultSelection(harnesses, selection);
  const rawSelection: ModelSelection | null = openSession
    ? {
      harness: openSession.harness,
      model: sessionOverride.model !== undefined ? sessionOverride.model : openSession.model,
      serviceTier:
        sessionOverride.serviceTier !== undefined
          ? sessionOverride.serviceTier
          : openSession.serviceTier,
      permissionMode: sessionOverride.permissionMode ?? openSession.permissionMode,
      reasoningLevel: sessionOverride.reasoningLevel ?? openSession.reasoningLevel,
    }
    : savedSelection
      ? { ...savedSelection, ...sessionOverride }
      : null;
  const activeHarness = rawSelection ? harnesses.find((h) => h.id === rawSelection.harness) : undefined;
  const opts = activeHarness?.options;
  const composerSelection = deriveComposerSelection(rawSelection, activeHarness);

  const queueSessionMutation = useCallback(<T,>(mutation: () => Promise<T>): Promise<T> => {
    const result = settingsMutationTail.current.catch(() => {}).then(() => {
      if (!isCurrentScope(sessionsOptions.queryKey)) throw new DOMException("Workspace changed", "AbortError");
      return mutation();
    });
    settingsMutationTail.current = result.then(
      () => {},
      () => {},
    );
    return result;
  }, [sessionsOptions]);

  const setAutonomy = (autonomy: Autonomy) => {
    if (!openSession) {
      if (sideParentSessionId) setSideDraftAutonomy(autonomy);
      else onPreferredAutonomyChange(autonomy);
      return;
    }
    const sessionId = openSession.id;
    const previous = openSession.autonomy;
    const mutation = ++settingsMutationSeq.current;
    const replace = (session: ChatSession) =>
      setSessions((current) => current.map((row) => (row.id === session.id ? session : row)));
    replace({ ...openSession, autonomy });
    setSettingsError(null);
    void queueSessionMutation(() => setChatSessionAutonomyMutation.mutateAsync([sessionId, autonomy]))
      .then((session) => {
        replace(session);
        onPreferredAutonomyChange(session.autonomy);
      })
      .catch(() => {
        setSessions((current) =>
          current.map((row) =>
            row.id === sessionId && row.autonomy === autonomy ? { ...row, autonomy: previous } : row,
          ),
        );
        if (settingsMutationSeq.current === mutation) setSettingsError(m.chat_update_autonomy_failed());
      });
  };

  const updateTranscriptBottom = useCallback((el: HTMLDivElement) => {
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance < 60;
    const programmatic = programmaticScroll.current !== null && Math.abs(el.scrollTop - programmaticScroll.current) <= 1;
    const movedUp = el.scrollTop < lastTranscriptTop.current;
    programmaticScroll.current = null;
    lastTranscriptTop.current = el.scrollTop;
    if (!programmatic) stickToBottom.current = distance <= 1 || (atBottom && !movedUp);
    setTranscriptAtBottom(atBottom);
  }, []);

  const pinTranscriptToBottom = useCallback(() => {
    stickToBottom.current = true;
    setTranscriptAtBottom(true);
    scrollToEndRef.current?.();
  }, []);

  const scrollToTranscriptBottom = useCallback((event: ReactMouseEvent<HTMLButtonElement>) => {
    event.currentTarget.blur();
    pinTranscriptToBottom();
  }, [pinTranscriptToBottom]);

  const respond = useCallback(
    (answer: PromptAnswer): Promise<boolean> => {
      if (!activeId) return Promise.resolve(false);
      const sid = activeId;
      dispatch({ type: "busy", sessionId: sid, busy: true });
      return queueSessionMutation(() => respondChat(sid, answer))
        .then(() => true)
        .catch(() => false)
        .finally(() => {
          if (!isCurrentScope(sessionsOptions.queryKey)) return;
          void queryClient.fetchQuery({ ...getChatMessagesQuery(sid), staleTime: 0 }).catch(() => {});
          void queryClient.fetchQuery({ ...listChatSessionsQuery(projectId), staleTime: 0 }).catch(() => {});
        });
    },
    [activeId, projectId, queueSessionMutation, sessionsOptions],
  );

  const startNewTask = useCallback(() => {
    setSessionFilter("active");
    onActiveSessionChange(null);
  }, [onActiveSessionChange]);

  const openSpawnedSession = useCallback(
    async (sessionId: string) => {
      const visit = projectVisitRef.current;
      const scope = composerScopeRef.current;
      try {
        const session = await getChatSession(sessionId);
        if (projectVisitRef.current !== visit || composerScopeRef.current !== scope) return;
        setSessionFilter("all");
        onActiveSessionChange(sessionId, { projectId: session.projectId, preservePane: true });
      } catch (error) {
        if (projectVisitRef.current !== visit || composerScopeRef.current !== scope) return;
        showAlert(error instanceof Error ? error.message : String(error), "error");
      }
    },
    [onActiveSessionChange],
  );

  const allMessages = activeId ? (state.messagesBySession[activeId] ?? NO_MESSAGES) : NO_MESSAGES;
  const activeLeafId = activeId ? (state.activeLeafBySession[activeId] ?? null) : null;
  activeLeafRef.current = activeLeafId;
  const messages = useMemo(() => activePath(allMessages, activeLeafId), [allMessages, activeLeafId]);
  const busy = activeId ? state.busySessions.has(activeId) : false;

  const sessionOps = useChatSessionOps({
    projectId,
    activeId,
    mainView,
    embedded,
    busy,
    sessionsOptions,
    activeHarnessReady: !!activeHarness?.agentReady,
    activeLeafRef,
    projectVisitRef,
    composerScopeRef,
    onActiveSessionChangeRef,
    pendingStorageScope,
    composerStashRef,
    prefillScopeRef,
    composerRef,
    recoveryOverrides,
    setRecoveryOverrides,
    emptyRecoveryOverrides: EMPTY_RECOVERY_OVERRIDES,
    dispatch,
    queueSessionMutation,
    pinTranscriptToBottom,
    setDraft,
    setAttachments,
    setAnnotations,
    setDemoHintDismissed,
    setSettingsError,
    startNewTask,
  });
  const {
    unreadSessionIds,
    setUnreadSessionIds,
    titleReveals,
    stopRequests,
    stopping,
    recoveringTurnId,
    retryingQueuedId,
    syncSessionList,
    reseedSession,
    stop,
    recoverFailedTurn,
    forkTurn,
    selectBranch,
    cancelQueued,
    editQueued,
    retryQueued,
    setArchived,
    rename,
    removeSession,
  } = sessionOps;

  useEffect(() => {
    setRecoveryOverrides(EMPTY_RECOVERY_OVERRIDES);
    if (pendingClientTurn.current?.sessionId !== activeId) pendingClientTurn.current = null;
  }, [activeId]);

  useEffect(() => subscribePendingFlights((key) => {
    if (activeId && pendingStorageScope && key === pendingKey(pendingStorageScope, activeId)) {
      setPendingRefresh((value) => value + 1);
    }
  }), [activeId, pendingStorageScope]);

  useEffect(() => {
    if (!activeId || mainView !== "chat" || !pendingStorageScope) { setPendingRecovery(null); setPendingLoading(false); return; }
    let current = true;
    const sid = activeId;
    const entryComposer = composerLiveRef.current;
    setPendingLoading(true);
    if (hasPendingFlight(pendingKey(pendingStorageScope, sid))) return () => { current = false; };
    void (async () => {
      const row = await pendingJournal.read(pendingStorageScope, sid);
      if (!current || !isCurrentScope(sessionsOptions.queryKey) || deletedSessionIds.has(sid)) return;
      if (!row) { setPendingRecovery(null); return; }
      const resolution = await reconcileSubmission({
        sessionId: sid,
        clientTurnId: row.id,
        rejected: false,
        isCurrent: () => current && isCurrentScope(sessionsOptions.queryKey) && !deletedSessionIds.has(sid),
        lookup: (signal) => getChatSubmission(sid, row.id, signal),
      });
      if (resolution === "retired" || hasPendingFlight(pendingKey(pendingStorageScope, sid))) return;
      if (pendingClientTurn.current?.sessionId === sid && pendingClientTurn.current.id !== row.id) return;
      if (resolution === "accepted") {
        await pendingJournal.remove(pendingStorageScope, sid, row.id).catch(() => undefined);
        if (current) {
          if (pendingClientTurn.current?.id === row.id) pendingClientTurn.current = null;
          setPendingRecovery(null);
          setAttachError((value) => value?.startsWith("发送结果尚未确认") || value === "上次发送仍未确认，请先核实结果或放弃本地记录。" ? null : value);
          if (samePendingComposer(entryComposer, row.composer) && samePendingComposer(composerLiveRef.current, entryComposer)) {
            composerLiveRef.current = { ...entryComposer, draft: "", attachments: [], annotations: [] };
            setDraft(""); setAttachments([]); setAnnotations([]);
          }
          void reseedSession(sid);
        }
        return;
      }
      if (!current) return;
      pendingClientTurn.current = { ...row, signature: rescopePendingSignature(row.signature, sessionsOptions.queryKey) };
      setPendingRecovery(row);
      const live = composerLiveRef.current;
      if (!live.draft && !live.attachments.length && !live.annotations.length) {
        composerLiveRef.current = row.composer;
        setDraft(row.composer.draft);
        setAttachments(row.composer.attachments);
        setAnnotations(row.composer.annotations);
        setResearchMode(row.composer.workMode ?? "normal");
      }
    })().catch((error) => { if (current) setAttachError(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (current) setPendingLoading(false); });
    return () => { current = false; };
  }, [activeId, mainView, pendingStorageScope, pendingRefresh, sessionsOptions]);

  function restorePendingRecovery() {
    const row = pendingRecovery;
    if (!row || row.scope !== pendingStorageScope || composerScopeRef.current.activeId !== row.sessionId || hasPendingFlight(row.key)) return;
    const live = composerLiveRef.current;
    if ((live.draft || live.attachments.length || live.annotations.length) && !samePendingComposer(live, row.composer)) {
      setAttachError("编辑区已有内容，请先保留或清空后恢复上次草稿。");
      return;
    }
    composerLiveRef.current = row.composer;
    setDraft(row.composer.draft);
    setAttachments(row.composer.attachments);
    setAnnotations(row.composer.annotations);
    setResearchMode(row.composer.workMode ?? "normal");
    const settings = recoveredSettings(row.signature);
    if (settings) {
      const { planMode, ...sel } = settings;
      setSessionOverride(sel);
      setPlanModeOverride(planMode ?? null);
      planModeOverrideRef.current = planMode ?? null;
    }
  }

  async function discardPendingRecovery() {
    const row = pendingRecovery;
    if (!row || !pendingStorageScope || row.scope !== pendingStorageScope || hasPendingFlight(row.key)) return;
    const finish = beginPendingFlight(row.key, `discard:${row.id}`);
    try {
      await pendingJournal.remove(pendingStorageScope, row.sessionId, row.id);
      if (composerScopeRef.current.activeId !== row.sessionId) return;
      if (pendingClientTurn.current?.id === row.id) pendingClientTurn.current = null;
      setPendingRecovery(null);
      setAttachError(null);
    } catch (error) {
      setAttachError(error instanceof Error ? error.message : String(error));
    } finally {
      finish();
    }
  }

  /** Create the session a first message (or `!` command) lands in and open it. */
  async function openNewSession(selectionArg: ModelSelection, planMode: boolean | undefined, objective = draft, mode: WorkMode = researchMode) {
    if (mode === "workflow" && !workflowDraftId) throw new Error("请先选择一条工作流，再开始。");
    const scope = composerScopeRef.current;
    const visit = projectVisitRef.current;
    const researchOption = mode === "workflow"
      ? { mode: "team" as const, objective: objective.trim() || "工作流研究", workflowDraftId }
      : mode === "normal"
        ? null
        : { mode, objective: objective.trim() || researchModes[mode], workflowDraftId };
    let session = sideParentSessionId
      ? await openSideChatMutation.mutateAsync(sideParentSessionId)
      : await createChatSessionMutation.mutateAsync([projectId, selectionArg.harness, {
        model: selectionArg.model,
        serviceTier: selectionArg.serviceTier,
        permissionMode: selectionArg.permissionMode,
        planMode,
        reasoningLevel: selectionArg.reasoningLevel,
        autonomy: preferredAutonomy,
        ...(researchOption ? { research: researchOption } : {}),
      }]);
    if (sideParentSessionId && sideDraftAutonomy !== null && session.autonomy !== sideDraftAutonomy) {
      session = await setChatSessionAutonomyMutation.mutateAsync([session.id, sideDraftAutonomy]);
    }
    if (isCurrentScope(sessionsOptions.queryKey) && projectVisitRef.current === visit) {
      setSessions((cur) => [session, ...cur.filter((row) => row.id !== session.id)]);
      if (!queryClient.getQueryData(sessionsOptions.queryKey)) void syncSessionList(true);
    }
    if (isCurrentScope(sessionsOptions.queryKey) && projectVisitRef.current === visit && composerScopeRef.current === scope) {
      if (preparingSend.current && pendingClientTurn.current?.sessionId === null) pendingClientTurn.current.sessionId = session.id;
      onActiveSessionChangeRef.current(session.id, { replace: true });
      composerScopeRef.current = { ...scope, activeId: session.id };
    }
    return session;
  }

  const previousBusySessions = useRef({ projectId, ids: state.busySessions });
  useEffect(() => {
    const previous = previousBusySessions.current;
    previousBusySessions.current = { projectId, ids: state.busySessions };
    if (previous.projectId !== projectId) return;
    setUnreadSessionIds((current) => unreadAfterBusyChange(
      current, previous.ids, state.busySessions, sessions, mainView === "chat" ? activeId : null,
    ));
  }, [projectId, state.busySessions, sessions, activeId, mainView]);

  const queued = activeId ? (state.queuedBySession[activeId] ?? []) : [];
  const hasRetryingQueue = queued.some((item) => item.dispatchState === "retrying");
  const firstBlockedQueueIndex = queued.findIndex((item) => item.dispatchState === "blocked");
  const nextQueueRetryAt = queued.reduce<number | null>((latest, item) => {
    if (item.dispatchState !== "retrying" || typeof item.nextRetryAt !== "number") return latest;
    return latest === null ? item.nextRetryAt : Math.min(latest, item.nextRetryAt);
  }, null);
  const queueClock = useClock(1000, hasRetryingQueue && nextQueueRetryAt !== null);

  const pendingPlan = useMemo(() => pendingPlanForTurn(messages), [messages]);
  const pendingQuestion = useMemo(
    () => activeId ? pendingQuestionId(messages, openSession?.harness, state.busySessions.has(activeId)) : null,
    [messages, openSession?.harness, activeId, state.busySessions],
  );

  const composerControls = useChatComposerControls({
    projectId,
    activeId,
    embedded,
    sideParentSessionId,
    draft,
    setDraft,
    attachments,
    setAttachments,
    setAttachError,
    imageRefusedFor,
    setImageRefusedFor,
    setSettingsError,
    openSession,
    rawSelection,
    activeHarness,
    composerSelection,
    setSelection,
    onPreferredAgentChange,
    setSessionOverride,
    setRecoveryOverrides,
    messages,
    busy,
    pendingQuestion,
    queued,
    researchMode,
    workflowDraftId,
    composerRef,
    uploadingMaterialsRef,
    setUploadingMaterials,
    composerScopeRef,
    projectVisitRef,
    stopRequests,
    settingsMutationSeq,
    queueSessionMutation,
    setSessions,
    sessionFilter,
    setSessionFilter,
    onActiveSessionChange,
    onOpenSideChat,
    onRunSetup,
    startNewTask,
    openNewSession,
    pinTranscriptToBottom,
    dispatch,
  });
  const {
    composingRef,
    setSkillIdx,
    setMentionIdx,
    setSkillMenuDismissed,
    modelPickerRequest,
    resumeOpen,
    setResumeOpen,
    setComposerCursor,
    planModeOverrideRef,
    queuedPlanOverrideSeen,
    setPlanModeOverride,
    planMutationSeq,
    setupPath,
    commands,
    shellCommand,
    bashActive,
    slashContext,
    skillMatches,
    skillMenuOpen,
    activeSkillIdx,
    mentionQuery,
    mentionMatches,
    mentionMenuOpen,
    activeMentionIdx,
    reasoning,
    imageInputBlocked,
    imageInputError,
    sessionGoal,
    planActive,
    knownCommand,
    transcriptSkills,
    pickSkill,
    pickFileMention,
    deleteCommandBehindCaret,
    uploadSendMaterials,
    addMaterialEntries,
    addFiles,
    onComposerPaste,
    selectModel,
    setPermissionMode,
    setReasoningLevel,
    setIndependentPlanMode,
    exitPlanMode,
    runComposerCommand,
    importChat,
    setGoal,
    activateComposerCommand,
    exitBashMode,
    runShell,
  } = composerControls;

  // Drop any unsent composer tweak when switching sessions.
  useEffect(() => {
    settingsMutationSeq.current += 1;
    planMutationSeq.current += 1;
    const queuedMode = (activeId ? state.queuedBySession[activeId] ?? [] : []).reduce<
      boolean | undefined
    >((mode, item) => item.planMode ?? mode, undefined);
    queuedPlanOverrideSeen.current = queuedMode !== undefined;
    planModeOverrideRef.current = queuedMode ?? null;
    setPlanModeOverride(queuedMode ?? null);
    setSessionOverride({});
    setSettingsError(null);
  }, [activeId]);

  const canFork = !readOnly && !busy && !!activeHarness?.agentReady;
  const hasPendingTailTool = busy && streamTailTool(messages) != null;
  const hasStreamingText = busy && streamTailIsText(messages);
  const historyLoading = !!activeId && historyQuery.isPending;

  const waitingSessions = useMemo(() => {
    const waiting = new Set<string>();
    for (const id of state.busySessions) {
      if (
        (state.messagesBySession[id] ?? []).some((part) =>
          part.parts.some(
            (p) => p.type === "prompt" && p.prompt && !p.prompt.resolved && p.prompt.nativeId,
          ),
        )
      ) {
        waiting.add(id);
      }
    }
    return waiting;
  }, [state.busySessions, state.messagesBySession]);
  const awaitingInput = activeId ? waitingSessions.has(activeId) : false;
  const activeSession = openSession;
  const activeTitleReveal = activeSession ? titleReveals.get(activeSession.id) : undefined;

  const [revising, setRevising] = useState<{ sessionId: string; promptId: string } | null>(null);
  const revisingPlan = revising && revising.sessionId === activeId ? revising : null;
  useEffect(() => {
    if (!revising) return;
    const stillBusy = state.busySessions.has(revising.sessionId);
    const replaced =
      revising.sessionId === activeId && pendingPlan && pendingPlan.promptId !== revising.promptId;
    if (!stillBusy || replaced) setRevising(null);
  }, [revising, pendingPlan, state.busySessions, activeId]);

  const pendingPermission = useMemo(() => firstPendingPermission(messages), [messages]);
  const conversationStudy = !embedded && researchState.data?.study?.sessionId === activeId ? researchState.data.study : null;
  const conversationStatus = conversationStudy
    ? researchConversationStatus(conversationStudy, {
      busy,
      stopping,
      waitingForInput: Boolean(pendingQuestion || pendingPermission || pendingPlan),
      busySessions: state.busySessions,
      runs: researchState.data?.runs ?? [],
      unavailable: Boolean(researchState.error),
    })
    : null;
  const researchBound = Boolean(conversationStudy);
  // 群聊时间线：已绑定工作流的对话把专家发言按时间插进主对话；只读案例页、专家团对话和普通对话保持原样。
  const timelineStudy = !readOnly && researchTimelineActive(conversationStudy) ? conversationStudy : null;
  // 材料范围以当前计划登记时的清单为准；后上传的材料在 MaterialChip 上当场提示范围外。
  const materialScope = useMemo(
    () => (conversationStudy ? { registeredIds: conversationStudy.plans.at(-1)?.materialIds ?? undefined } : null),
    [conversationStudy],
  );
  // 专家消息的渲染选项每次都取最新闭包，对外保持同一个函数引用：时间线按引用判断要不要重渲染，打字不该惊动它。
  const renderExpertMessageRef = useRef<(message: ChatMessage, sessionId: string, running: boolean) => ReturnType<typeof renderParts>>(() => []);
  renderExpertMessageRef.current = (message, sessionId, running) => renderParts(message.parts, {
    activePermissionId: firstPendingPermission([message])?.id ?? null,
    onOpenFile: onOpenFile ? (path, line, exp, ref, intent) => onOpenFile(path, sessionId, line, exp, ref, intent) : undefined,
    onOpenRun,
    onOpenExperiment,
    runExperimentName,
    experimentName,
    onRespond: readOnly ? undefined : (answer) => {
      void respondChat(sessionId, answer)
        .finally(() => { void queryClient.invalidateQueries({ queryKey: getChatMessagesQuery(sessionId).queryKey }); })
        .catch((error) => showAlert(`专家请求回复失败：${error instanceof Error ? error.message : String(error)}`, "error"));
    },
    predictTextTail: running,
  });
  const renderExpertMessage = useCallback((message: ChatMessage, sessionId: string, running: boolean) => renderExpertMessageRef.current(message, sessionId, running), []);
  const timelineTasks = useMemo(() => new Map((timelineStudy?.plans.at(-1)?.tasks ?? []).map((task) => [task.id, task])), [timelineStudy]);
  const timelineGuests = useMemo<TranscriptGuest[]>(() => (timelineStudy ? expertTimelineEntries(timelineStudy, sessions) : EMPTY_GUESTS), [timelineStudy, sessions]);
  const openExpertSessionRef = useRef(openSpawnedSession);
  openExpertSessionRef.current = openSpawnedSession;
  const openExpertSession = useCallback((id: string) => { void openExpertSessionRef.current(id); }, []);
  const inspectInWorkflowRef = useRef(onInspectInWorkflow);
  inspectInWorkflowRef.current = onInspectInWorkflow;
  const inspectInWorkflow = useCallback((taskId: string) => inspectInWorkflowRef.current?.(taskId), []);
  const renderTimelineGuest = useCallback((guest: TranscriptGuest) => {
    const entry = guest as ExpertTimelineEntry;
    const task = timelineTasks.get(entry.taskId);
    // 任务重试换了会话或计划换了版本后，这一行会随发言列表更新；这里只兜底，不渲染旧会话。
    if (!timelineStudy || !task || task.sessionId !== entry.sessionId) return null;
    return <ExpertSpeechRow projectId={projectId} study={timelineStudy} task={task} renderMessage={renderExpertMessage} onOpenSession={openExpertSession} onInspectInWorkflow={inspectInWorkflow} startedAt={entry.at} />;
  }, [projectId, timelineStudy, timelineTasks, renderExpertMessage, openExpertSession, inspectInWorkflow]);
  const dockedPromptIds = useMemo(() => {
    const ids = new Set<string>();
    if (researchBound) {
      if (pendingQuestion) ids.add(pendingQuestion);
      if (pendingPermission) ids.add(pendingPermission.id);
    }
    return ids;
  }, [researchBound, pendingQuestion, pendingPermission]);
  const dockedPrompts = useMemo(
    () => (dockedPromptIds.size ? promptPartsById(messages, dockedPromptIds) : []),
    [messages, dockedPromptIds],
  );
  const dockedPartIds = useMemo(
    () => new Set(dockedPrompts.map((part) => part.id)),
    [dockedPrompts],
  );
  const steering =
    busy &&
    !!activeHarness?.supportsSteering &&
    !!activeHarness?.agentReady &&
    !pendingPlan &&
    !pendingQuestion &&
    !pendingPermission &&
    attachments.length === 0 &&
    annotations.length === 0;

  const openPlan = useMemo(
    () =>
      onOpenPlan && activeId
        ? (plan: string, promptId: string, intent: import("../tabPreview").TabOpenIntent) =>
          onOpenPlan(plan, activeId, promptId, intent)
        : undefined,
    [onOpenPlan, activeId],
  );

  const openSubagent = useMemo(
    () =>
      onOpenSubagent && activeId
        ? (spawnPartId: string, label: string | undefined, intent: import("../tabPreview").TabOpenIntent) =>
          onOpenSubagent(activeId, spawnPartId, label, intent)
        : undefined,
    [onOpenSubagent, activeId],
  );

  const openFileInSession = useMemo(
    () =>
      onOpenFile &&
      ((
        path: string,
        line: number | undefined,
        exp: string | undefined,
        ref: string | undefined,
        intent: import("../tabPreview").TabOpenIntent,
      ) => onOpenFile(path, activeId ?? undefined, line, exp, ref, intent)),
    [onOpenFile, activeId],
  );

  const threadMounted = mainView === "chat" && (messages.length > 0 || busy || !!conversationStudy);
  const historyError = !historyQuery.data ? historyQuery.error : null;
  const layoutPending = isChatLayoutPending({
    mainView,
    embedded,
    hasMessages: messages.length > 0,
    busy,
    contentLoading,
    historyLoading,
  });
  const homeSubmissionPending = Boolean(homeSubmission) || startingHomeSubmission === projectId;

  useEffect(() => {
    if (!composerPrefill) return;
    setDraft((current) => current || composerPrefill);
    setSkillMenuDismissed(false);
    setComposerCursor(composerPrefill.length);
  }, [composerPrefill]);

  useEffect(() => {
    if (composerFocusNonce === 0) return;
    const frame = window.requestAnimationFrame(() => {
      const el = composerRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
      el.scrollIntoView({ block: "nearest" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [composerFocusNonce]);

  const demoHintId = useId();
  const demoHintVisible =
    projectId === DEMO_PROJECT_ID && draft === DEMO_RUN_EXPERIMENT_PROMPT && !demoHintDismissed;

  useEffect(() => {
    const el = threadRef.current;
    const inner = threadInnerRef.current;
    if (!el || !inner) return;
    const observer = new ResizeObserver(() => {
      if (stickToBottom.current) scrollToEndRef.current?.();
      else setTranscriptAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < 60);
    });
    observer.observe(el);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [threadMounted]);

  async function send({ queue = false }: { queue?: boolean } = {}) {
    if (pendingLoading || (activeId && pendingStorageScope && hasPendingFlight(pendingKey(pendingStorageScope, activeId)))) return;
    if (activeId && stopRequests.current.has(activeId)) return;
    if (!activeId && researchMode === "workflow" && !workflowDraftId) {
      setAttachError("请先在上方选择一条工作流，再发送。");
      return;
    }
    const originalText = draft.trim();
    const replayingPending = pendingRecovery?.sessionId === activeId
      && pendingRecovery.scope === pendingStorageScope && samePendingComposer(composerLiveRef.current, pendingRecovery.composer) ? pendingRecovery : null;
    const composerCommand = !replayingPending && !pendingQuestion
      ? parseComposerCommand(originalText, opts?.planActivation)
      : null;
    if (composerCommand && composerCommand.name !== "plan") {
      setDraft(takesArgument(composerCommand.name) ? "" : composerCommand.prompt);
      setSkillMenuDismissed(false);
      runComposerCommand(composerCommand.name, composerCommand.prompt);
      return;
    }
    if (imageInputBlocked) return;
    if (preparingSend.current || uploadingMaterialsRef.current) return;
    const planRequested = !!composerCommand;
    const toggledPlanMode = !planActive;
    const independentPlanMode = replayingPending
      ? recoveredSettings(replayingPending.signature)?.planMode
      : effectiveCommandPlanMode(
        opts?.planActivation,
        planRequested ? toggledPlanMode : undefined,
        planModeOverrideRef.current,
      );
    const planPermissionMode = undefined;
    const text = replayingPending ? JSON.parse(replayingPending.signature).text as string : composerCommand ? composerCommand.prompt : originalText;
    const pending = attachments;
    const pendingAnnotations = annotations;
    const wireAnnotations = pendingAnnotations.map((annotation) => ({ text: annotation.text }));
    const sourceProjectId = projectId;
    const sourceView = mainView;
    let sourceSessionId = activeId;
    const inSourceScope = () => {
      const current = composerScopeRef.current;
      return isCurrentScope(sessionsOptions.queryKey) && current.projectId === sourceProjectId
        && current.activeId === sourceSessionId
        && current.mainView === sourceView;
    };
    const restoreComposer = () => {
      if (!inSourceScope()) return;
      setDraft((current) => current || originalText);
      setAttachments((current) => (current.length ? current : pending));
      setAnnotations((current) => (current.length ? current : pendingAnnotations));
    };
    if (planRequested && !text && pending.length === 0 && pendingAnnotations.length === 0) {
      setDraft("");
      setSkillMenuDismissed(false);
      try {
        if (opts?.planActivation === "command") {
          await setIndependentPlanMode(toggledPlanMode);
        } else {
          throw new Error(m.chat_selected_harness_unavailable());
        }
      } catch {
        setSettingsError(m.chat_toggle_plan_failed());
        restoreComposer();
      }
      return;
    }
    const effective = composerSelection
      ? {
        ...composerSelection,
        ...(planPermissionMode ? { permissionMode: planPermissionMode } : {}),
      }
      : null;
    if (planPermissionMode) setPermissionMode(planPermissionMode);
    let planCommandMutation: number | null = null;
    const previousPlanModeOverride = planModeOverrideRef.current;
    if (planRequested && opts?.planActivation === "command") {
      planCommandMutation = ++planMutationSeq.current;
      planModeOverrideRef.current = toggledPlanMode;
      setPlanModeOverride(toggledPlanMode);
    }
    const clearFailedPlanCommand = () => {
      if (!inSourceScope() || planCommandMutation === null
        || planMutationSeq.current !== planCommandMutation) return;
      planModeOverrideRef.current = previousPlanModeOverride;
      setPlanModeOverride(previousPlanModeOverride);
    };
    if (!text && pending.length === 0 && pendingAnnotations.length === 0) return;
    if ((text || pendingAnnotations.length > 0) && pendingQuestion && pending.length === 0) {
      setDraft("");
      setAnnotations([]);
      void respond({
        promptId: pendingQuestion,
        answers: [],
        note: text || undefined,
        annotations: wireAnnotations,
      }).then((ok) => {
        if (!ok) restoreComposer();
      });
      return;
    }
    const signatureFor = (sessionId: string | null) => JSON.stringify({
      sessionId,
      workspace: sessionsOptions.queryKey,
      text,
      images: pending.map((attachment) => ({
        mediaType: attachment.mediaType,
        name: attachment.name,
        dataUrl: attachment.dataUrl,
        size: attachment.size,
        lastModified: attachment.file?.lastModified,
      })),
      annotations: wireAnnotations,
      settings: effective
        ? {
          model: effective.model,
          serviceTier: effective.serviceTier,
          permissionMode: effective.permissionMode,
          planMode: independentPlanMode,
          reasoningLevel: effective.reasoningLevel,
        }
        : null,
    });
    const turnSignature = signatureFor(sourceSessionId);
    if (
      pendingClientTurn.current?.sessionId === sourceSessionId &&
      JSON.stringify(JSON.parse(pendingClientTurn.current.signature).workspace) === JSON.stringify(sessionsOptions.queryKey) &&
      pendingClientTurn.current.signature !== turnSignature
    ) {
      setAttachError("上次发送仍未确认，请先核实结果或放弃本地记录。");
      return;
    }
    const retryingSubmission = pendingClientTurn.current?.signature === turnSignature ? pendingClientTurn.current : null;
    const submissionMode = retryingSubmission ? retryingSubmission.mode : busy && steering && !queue && !planRequested ? "steer" : undefined;
    const clientTurnId = pendingClientTurn.current?.signature === turnSignature
      ? pendingClientTurn.current.id
      : createClientTurnId();
    pendingClientTurn.current = { signature: turnSignature, id: clientTurnId, sessionId: sourceSessionId, mode: submissionMode };
    let pendingSaved: PendingSubmission | null = null;
    const retryWire = pendingRecovery?.id === clientTurnId && pendingRecovery.scope === pendingStorageScope
      && pendingRecovery.sessionId === sourceSessionId ? pendingRecovery.wire : null;
    let endPendingFlight: (() => void) | undefined;
    const savePendingSubmission = async (sid: string, images: ChatImageAttachment[], options: import("../api").TurnOptions) => {
      if (!pendingStorageScope || !pendingActor) return;
      if (!endPendingFlight) endPendingFlight = beginPendingFlight(pendingKey(pendingStorageScope, sid), clientTurnId);
      const row: PendingSubmission = {
        wire: { images, options, annotations: wireAnnotations },
        key: pendingKey(pendingStorageScope, sid),
        scope: pendingStorageScope,
        owner: pendingActor,
        id: clientTurnId,
        sessionId: sid,
        mode: submissionMode,
        signature: signatureFor(sid),
        composer: {
          draft: originalText,
          workMode: researchMode,
          attachments: pending,
          annotations: pendingAnnotations.map(({ range: _range, ...annotation }) => annotation),
        },
      };
      const persisted = await pendingJournal.save(row);
      pendingSaved = row;
      if (inSourceScope()) {
        if (!persisted) setAttachError("浏览器无法持久保存恢复记录；本次仅在当前页面保留，请勿刷新。");
      }
    };
    const finishPendingSubmission = async (sid: string) => {
      if (pendingStorageScope) await pendingJournal.remove(pendingStorageScope, sid, clientTurnId).catch(() => undefined);
      if (inSourceScope() && pendingClientTurn.current?.id === clientTurnId) pendingClientTurn.current = null;
      if (inSourceScope()) {
        setPendingRecovery((current) => current?.id === clientTurnId ? null : current);
        setAttachError((current) => current === "浏览器无法持久保存恢复记录；本次仅在当前页面保留，请勿刷新。" ? null : current);
      }
    };
    let deliveryAttempted = false;
    const resolveSubmissionFailure = async (error: unknown, sessionId: string) => {
      if (!inSourceScope() || deletedSessionIds.has(sessionId)) return "retired";
      if (!deliveryAttempted) return "rejected";
      return reconcileSubmission({
        sessionId,
        clientTurnId,
        isCurrent: () => inSourceScope() && !deletedSessionIds.has(sessionId),
        lookup: (signal) => getChatSubmission(sessionId, clientTurnId, signal),
        rejected: error instanceof HttpResponseError && [401, 403, 404, 409, 413, 415, 422, 429].includes(error.status),
      });
    };
    try {
      if (pendingStorageScope && sourceSessionId) endPendingFlight = beginPendingFlight(pendingKey(pendingStorageScope, sourceSessionId), clientTurnId);
      if (busy) {
        if (!activeId || !activeHarness?.agentReady) {
          clearFailedPlanCommand();
          return;
        }
        const sid = activeId;
        setDraft("");
        setAttachments([]);
        setAnnotations([]);
        setAttachError(null);
        setImageRefusedFor(null);
        const turnOpts = retryWire?.options ?? (effective
          ? {
            model: effective.model,
            serviceTier: effective.serviceTier,
            permissionMode: effective.permissionMode,
            planMode:
              opts?.planActivation === "command"
                ? (independentPlanMode ?? openSession?.planMode)
                : independentPlanMode,
            reasoningLevel: effective.reasoningLevel,
          }
          : {});
        if (inSourceScope()) setSessionOverride({});
        try {
          const images: ChatImageAttachment[] = (retryWire?.images ?? await uploadSendMaterials(pending));
          const sendBusy = async () => {
            await savePendingSubmission(sid, images, turnOpts);
            if (!isCurrentScope(sessionsOptions.queryKey) || deletedSessionIds.has(sid)) throw new DOMException("Workspace changed", "AbortError");
            deliveryAttempted = true;
            return sendChatMessage(
              sid,
              text,
              turnOpts,
              images.length ? images : undefined,
              wireAnnotations,
              clientTurnId,
              submissionMode,
            );
          };
          const response = await queueSessionMutation(sendBusy);
          if (response.turn?.existing) await reseedSession(sid);
          if (inSourceScope()) setRecoveryOverrides(EMPTY_RECOVERY_OVERRIDES);
          await finishPendingSubmission(sid!);
        } catch (error) {
          const resolution = await resolveSubmissionFailure(error, sid);
          if (resolution === "retired" || !inSourceScope() || deletedSessionIds.has(sid)) return;
          if (resolution === "accepted") {
            await finishPendingSubmission(sid!);
            await reseedSession(sid);
            return;
          }
          if (resolution === "rejected") await finishPendingSubmission(sid);
          if (error instanceof PendingConflictError) setPendingRefresh((value) => value + 1);
          if (resolution === "unknown" && pendingSaved) setPendingRecovery(pendingSaved);
          setAttachError(resolution === "unknown" ? "发送结果尚未确认，请先检查对话与排队消息，避免重复提交。" : error instanceof Error ? error.message : String(error));
          clearFailedPlanCommand();
          restoreComposer();
        }
        return;
      }
      if (!activeHarness?.agentReady) {
        clearFailedPlanCommand();
        return;
      }
      if (!effective) {
        clearFailedPlanCommand();
        return;
      }
      let sid = activeId;
      try {
        setDraft((current) => current === draft ? "" : current);
        setAttachments((current) => current === pending ? [] : current);
        setAnnotations((current) => (current === pendingAnnotations ? [] : current));
        setAttachError(null);
        setImageRefusedFor(null);
        preparingSend.current = true;
        try {
          if (!sid) {
            const session = await openNewSession(effective, independentPlanMode, text);
            sid = session.id;
            sourceSessionId = session.id;
            if (pendingClientTurn.current?.id === clientTurnId) {
              pendingClientTurn.current.signature = signatureFor(session.id);
              pendingClientTurn.current.sessionId = session.id;
            }
          }
          if (!isCurrentScope(sessionsOptions.queryKey)) return;
          const historySid = sid;
          const history = getChatMessagesQuery(historySid);
          let cancelledHistory = false;
          for (;;) {
            if (!isCurrentScope(sessionsOptions.queryKey) || deletedSessionIds.has(historySid)) return;
            try {
              await queryClient.fetchQuery({
                ...history,
                ...(cancelledHistory || queryClient.getQueryState(history.queryKey)?.fetchStatus === "fetching" ? { staleTime: 0 } : {}),
              });
              break;
            } catch (cause) {
              if (!(cause instanceof CancelledError)) throw cause;
              if (!isCurrentScope(sessionsOptions.queryKey) || deletedSessionIds.has(historySid)) return;
              cancelledHistory = true;
              await new Promise<void>((resolve) => setTimeout(resolve, 0));
            }
          }
        } finally {
          preparingSend.current = false;
        }
        if (!isCurrentScope(sessionsOptions.queryKey) || deletedSessionIds.has(sid)) return;
        dispatch({
          type: "optimisticUser",
          sessionId: sid,
          text: text || m.chat_asked_about_selection(),
          attachments: pending.map((a) => ({ url: a.file ? "" : a.dataUrl, mediaType: a.mediaType, name: a.name })),
          annotations: pendingAnnotations,
        });
        dispatch({ type: "busy", sessionId: sid, busy: true });
        if (inSourceScope()) pinTranscriptToBottom();
        if (inSourceScope() && sessionFilter === "archived") setSessionFilter("active");
        const turnOpts = retryWire?.options ?? (effective
          ? {
            model: effective.model,
            serviceTier: effective.serviceTier,
            permissionMode: effective.permissionMode,
            planMode: independentPlanMode,
            reasoningLevel: effective.reasoningLevel,
          }
          : {});
        if (inSourceScope()) setSessionOverride({});
        const images: ChatImageAttachment[] = (retryWire?.images ?? await uploadSendMaterials(pending));
        const targetSessionId = sid;
        if (!targetSessionId) throw new Error(m.chat_session_not_created());
        const sendTurn = async () => {
          await savePendingSubmission(targetSessionId, images, turnOpts);
          if (!isCurrentScope(sessionsOptions.queryKey) || deletedSessionIds.has(targetSessionId)) throw new DOMException("Workspace changed", "AbortError");
          deliveryAttempted = true;
          return sendChatMessage(
            targetSessionId,
            text,
            turnOpts,
            images.length ? images : undefined,
            wireAnnotations,
            clientTurnId,
            submissionMode,
          );
        };
        const response = await queueSessionMutation(sendTurn);
        if (response.turn?.existing) await reseedSession(targetSessionId);
        if (inSourceScope()) setRecoveryOverrides(EMPTY_RECOVERY_OVERRIDES);
        await finishPendingSubmission(sid!);
      } catch (err) {
        if (!isCurrentScope(sessionsOptions.queryKey)) return;
        const resolution = sid ? await resolveSubmissionFailure(err, sid) : "rejected";
        if (resolution === "retired" || !inSourceScope() || (sid && deletedSessionIds.has(sid))) return;
        if (resolution === "accepted") {
          await finishPendingSubmission(sid!);
          await reseedSession(sid!);
          return;
        }
        if (resolution === "rejected" && sid) await finishPendingSubmission(sid);
        if (err instanceof PendingConflictError) setPendingRefresh((value) => value + 1);
        restoreComposer();
        clearFailedPlanCommand();
        if (!sid) return;
        if (resolution === "unknown") {
          if (pendingSaved) setPendingRecovery(pendingSaved);
          if (inSourceScope()) setAttachError("发送结果尚未确认，请检查对话与排队消息后再重试。");
          await reseedSession(sid);
          return;
        }
        const msg = err instanceof Error ? err.message : String(err);
        await reseedSession(sid);
        if (!inSourceScope() || deletedSessionIds.has(sid)) return;
        dispatch({ type: "localError", sessionId: sid, text: m.chat_message_not_sent({ error: ltr(msg) }) });
      }
    } finally {
      endPendingFlight?.();
    }
  }

  useEffect(() => {
    if (!homeSubmission || !activeId || mainView !== "chat" || embedded || readOnly
      || contentLoading || contentError || historyLoading || historyError || !openSession || pendingLoading || harnessesQuery.isPending) return;
    if (researchSubmissions.get(stashKey) !== homeSubmission) return;
    if (draft !== homeSubmission.draft || attachments !== homeSubmission.attachments
      || annotations.length !== homeSubmission.annotations.length
      || annotations.some((item, index) => item.id !== homeSubmission.annotations[index].id || item.text !== homeSubmission.annotations[index].text)
      || researchMode !== (homeSubmission.workMode ?? "normal")) return;
    if (!activeHarness?.agentReady || !composerSelection || imageInputBlocked) {
      researchSubmissions.delete(stashKey);
      setAttachError(harnessesQuery.error?.message ?? m.chat_selected_harness_unavailable());
      return;
    }
    researchSubmissions.delete(stashKey);
    setStartingHomeSubmission(projectId);
    void (bashActive ? runShell() : send()).finally(() => setStartingHomeSubmission(null));
  });

  const isApple = /Mac|iPhone|iPad/.test(navigator.platform);
  const queueChord = isApple ? "⌘ Enter" : "Ctrl + Enter";

  const rail = (
    <ChatRail
      readOnly={Boolean(readOnly)}
      embedded={embedded}
      railOpen={railOpen}
      railWidth={railWidth}
      mainView={mainView}
      projectId={projectId}
      activeId={activeId}
      sidebarActiveId={sidebarActiveId}
      sessions={sessions}
      busySessions={state.busySessions}
      waitingSessions={waitingSessions}
      unreadSessionIds={unreadSessionIds}
      titleReveals={titleReveals}
      runtime={runtime}
      sessionFilter={sessionFilter}
      onSessionFilterChange={setSessionFilter}
      onCollapseRail={onCollapseRail}
      onShowRail={onShowRail}
      onNewProject={onNewProject}
      onActiveSessionChange={onActiveSessionChange}
      onRename={rename}
      onSetArchived={setArchived}
      onRemoveSession={(session) => void removeSession(session)}
    />
  );

  const headerClass = `chat-header flex items-center gap-2 py-0 px-4 bg-background shrink-0 ${expertContext ? "min-h-12" : "h-12"} relative z-4 w-full max-w-readable my-0 mx-auto [&::after]:content-[''] [&::after]:absolute [&::after]:top-full [&::after]:start-0 [&::after]:end-0 [&::after]:h-6 [&::after]:bg-[linear-gradient(to_bottom,_var(--base),_transparent)] [&::after]:pointer-events-none`;

  if (mainView !== "chat") {
    return (
      <>
        {!embedded && rail}
        <section className="chat-pane flex-1 min-w-0 flex flex-col bg-background min-h-0">
          <div key={mainView} className="settings-view-scroll flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable_both-edges]">
            {contentError ? (
              <div role="alert" className="p-6 text-subtext">{contentError}<Button onClick={onRetryContent}>{m.app_retry()}</Button></div>
            ) : contentLoading ? (
              <LoadingRow className="p-6"><Spinner />{m.chat_panel_loading_conversation()}</LoadingRow>
            ) : (
              children
            )}
          </div>
        </section>
      </>
    );
  }

  if ((layoutPending || (homeSubmissionPending && !threadMounted)) && !contentError && !historyError) {
    return <>{!embedded && rail}<ChatLoadingShell label={m.chat_panel_loading_conversation()} /></>;
  }

  return (
    <>
      {!embedded && rail}
      <section data-side-chat={embedded || undefined} className={`chat-pane flex-1 min-w-0 flex flex-col bg-background min-h-0 ${embedded ? "" : "mt-5"}`}>
        <ChatHeader
          embedded={embedded}
          headerClass={headerClass}
          expertContext={expertContext}
          activeSession={activeSession}
          activeTitleReveal={activeTitleReveal}
          busy={busy}
          projectName={projectName}
          readOnly={Boolean(readOnly)}
          activeId={activeId}
          sessions={sessions}
          onActiveSessionChange={onActiveSessionChange}
          onOpenDemoWelcome={onOpenDemoWelcome}
          onRemoveSession={(session) => void removeSession(session)}
        />

        {contentError || historyError || contentLoading || historyLoading || !threadMounted ? (
          <ChatPaneFallback
            contentError={contentError}
            onRetryContent={onRetryContent}
            historyError={historyError}
            onRetryHistory={() => void historyQuery.refetch()}
            loading={contentLoading || historyLoading}
            expertContext={Boolean(expertContext)}
            isSideChat={Boolean(activeSession?.sideParentSessionId || sideParentSessionId)}
            readOnly={Boolean(readOnly)}
          />
        ) : (
          <div
            className="chat-thread flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable_both-edges]"
            ref={threadRef}
            tabIndex={0}
            role="region"
            aria-label={activeSession?.title?.trim() || m.chat_untitled()}
            onScroll={(event) => {
              updateTranscriptBottom(event.currentTarget);
              transcriptSelection.dismiss();
            }}
          >
            <div className="chat-thread-inner max-w-readable my-0 mx-auto pt-4 px-4 pb-8 flex flex-col gap-4" ref={threadInnerRef}>
              <ChatImageScope projectId={projectId} sessionId={activeId}>
                <MaterialScopeContext.Provider value={materialScope}>
                <DockedPromptsContext.Provider value={dockedPartIds}>
                  <Transcript
                    key={activeId}
                    sessionKey={activeId ?? undefined}
                    speaker={conversationStudy ? "研究负责人" : null}
                    guests={timelineGuests}
                    renderGuest={renderTimelineGuest}
                    scrollRef={threadRef}
                    scrollToEndRef={scrollToEndRef}
                    stickToBottom={stickToBottom}
                    programmaticScroll={programmaticScroll}
                    onPinToBottom={pinTranscriptToBottom}
                    messages={messages}
                    allMessages={allMessages}
                    canFork={canFork}
                    onFork={forkTurn}
                    onSelectFork={selectBranch}
                    busy={busy}
                    onOpenFile={openFileInSession}
                    onOpenRun={onOpenRun}
                    onOpenSpawnedSession={openSpawnedSession}
                    runExperimentName={runExperimentName}
                    onOpenExperiment={onOpenExperiment}
                    experimentName={experimentName}
                    onRespond={readOnly ? undefined : respond}
                    onOpenPlan={openPlan}
                    onOpenSubagent={openSubagent}
                    recoveringTurnId={recoveringTurnId}
                    onRecover={readOnly ? undefined : recoverFailedTurn}
                    skills={transcriptSkills}
                    focusGuest={focusGuest}
                  />
                </DockedPromptsContext.Provider>
                </MaterialScopeContext.Provider>
                {conversationStudy && conversationStatus?.kind !== "complete" && (
                  <ResearchConversation
                    key={conversationStudy.id}
                    projectId={projectId}
                    study={conversationStudy}
                    onInspect={() => { stickToBottom.current = false; setTranscriptAtBottom(false); }}
                    onOpenArtifactFile={onOpenFile ? (path, intent) => onOpenFile(path, conversationStudy.sessionId, undefined, undefined, undefined, intent) : undefined}
                    renderMessage={renderExpertMessage}
                  />
                )}
              </ChatImageScope>
              {busy && awaitingInput && (
                <div className="flex items-center gap-2 text-subtext text-sm pt-0.5 px-0 pb-2 italic">{m.chat_panel_waiting_for_your_input()}</div>
              )}
              {busy && !awaitingInput && !hasPendingTailTool && !hasStreamingText && (
                <div className="text-base pt-0.5 px-1 pb-2">
                  <span className="tool-running-shimmer">{m.chat_thinking()}</span>
                </div>
              )}
            </div>
          </div>
        )}

        {transcriptSelection.action && (
          <Button
            type="button"
            size="small"
            className="chat-selection-action fixed z-50 shadow-control"
            style={{
              left: transcriptSelection.action.x,
              top: transcriptSelection.action.top,
              transform: "translateX(-50%)",
            }}
            onMouseDown={(event) => event.preventDefault()}
            onClick={transcriptSelection.add}
          >
            <MessageSquareQuote size={14} />
            {m.chat_panel_ask_about_this()}
          </Button>
        )}

        <div
          inert={contentLoading || Boolean(contentError) || historyLoading}
          className="composer px-3 pb-5 max-w-readable shrink-0 relative z-4 bg-background w-full my-0 mx-auto [&_textarea]:border-0 [&_textarea]:bg-none [&_textarea]:bg-transparent [&_textarea]:resize-none [&_textarea]:pt-2.5 [&_textarea]:px-3 [&_textarea]:pb-1 [&_textarea]:text-base [&_textarea]:field-sizing-content [&_textarea]:min-h-18 [&_textarea]:max-h-45"
        >
          {threadMounted && (
            <IconButton
              className={`absolute bottom-full left-1/2 z-5 mb-6 h-9 w-9 -translate-x-1/2 rounded-full border border-border bg-background shadow-control transition-opacity duration-150 ease-standard ${transcriptAtBottom ? "opacity-0" : "opacity-100"}`}
              title={m.chat_scroll_to_bottom()}
              aria-label={m.chat_scroll_to_bottom()}
              inert={transcriptAtBottom}
              onClick={scrollToTranscriptBottom}
            >
              {busy && !awaitingInput ? <MoreHorizontal size={18} className="tool-running-shimmer-icon" /> : <ArrowDown size={16} />}
            </IconButton>
          )}
          {!embedded && !readOnly && activeId && researchState.data?.study?.sessionId === activeId && (
            <ModelQuotaCard
              study={researchState.data.study}
              session={sessions.find((session) => session.id === researchState.data?.study?.sessionId)}
              onSwitched={(sel) => void onPreferredAgentChange(sel)}
            />
          )}
          {activeId && <McpProposalCards sessionId={activeId} />}
          {pendingPlan && !(revisingPlan && pendingPlan.promptId === revisingPlan.promptId) && (
            <PlanStrip
              synthesized={pendingPlan.synthesized}
              agentLabel={activeSession ? "科研助手" : m.chat_the_agent()}
              showResumeModes={false}
              onView={(intent) => openPlan?.(pendingPlan.plan, pendingPlan.promptId, intent)}
              onApprove={(resumeMode) =>
                respond({
                  promptId: pendingPlan.promptId,
                  approve: true,
                  ...(resumeMode ? { resumeMode } : {}),
                })
              }
              onReject={() => respond({ promptId: pendingPlan.promptId, approve: false })}
              onRevise={(note) => {
                if (activeId) setRevising({ sessionId: activeId, promptId: pendingPlan.promptId });
                respond({ promptId: pendingPlan.promptId, approve: false, note });
              }}
            />
          )}
          {dockedPrompts.length > 0 && (
            <div className="prompt-dock mb-2.5 flex flex-col gap-2.5">
              {dockedPrompts.map((part) => (
                <PromptCard key={part.id} part={part} docked onRespond={readOnly ? undefined : respond} />
              ))}
            </div>
          )}
          <QueuedMessagesBar
            queued={queued}
            firstBlockedQueueIndex={firstBlockedQueueIndex}
            queueClock={queueClock}
            retryingQueuedId={retryingQueuedId}
            onRetryQueued={(id) => void retryQueued(id)}
            onCancelQueued={cancelQueued}
            onEditQueued={readOnly ? undefined : editQueued}
          />
          {demoHintVisible && (
            <DemoComposerHint
              id={demoHintId}
              onDismiss={() => {
                setDemoHintDismissed(true);
                composerRef.current?.focus();
              }}
            />
          )}
          {!readOnly && (
            <fieldset className="contents">
              <div className={`composer-box relative flex flex-col border ${bashActive ? "border-accent-amber" : "border-border"} rounded-lg bg-background shadow-elevated`} data-onboarding="composer">
              <ComposerBoxBanners
                activeHarness={activeHarness}
                setupPath={setupPath}
                onRunSetup={onRunSetup}
                skillMenuOpen={skillMenuOpen}
                skillMatches={skillMatches}
                activeSkillIdx={activeSkillIdx}
                onPickSkill={pickSkill}
                onHoverSkill={setSkillIdx}
                mentionMenuOpen={mentionMenuOpen}
                mentionMatches={mentionMatches}
                activeMentionIdx={activeMentionIdx}
                onPickMention={pickFileMention}
                onHoverMention={setMentionIdx}
                resumeOpen={resumeOpen}
                activeId={activeId}
                onCloseResume={() => setResumeOpen(false)}
                onResumeSession={(session) => {
                  setResumeOpen(false);
                  setSessionFilter("all");
                  onActiveSessionChange(session.id, { projectId: session.projectId });
                }}
                onImportChat={(chat) => {
                  setResumeOpen(false);
                  void importChat(chat);
                }}
                annotations={annotations}
                onClearAnnotations={() => {
                  setAnnotations([]);
                  window.requestAnimationFrame(() => composerRef.current?.focus());
                }}
                onRemoveAnnotation={(id) => {
                  const remaining = annotations.filter((annotation) => annotation.id !== id);
                  setAnnotations(remaining);
                  if (remaining.length === 0) window.requestAnimationFrame(() => composerRef.current?.focus());
                }}
                attachments={attachments}
                onRemoveAttachment={(index) => setAttachments((cur) => cur.filter((_, j) => j !== index))}
                uploadingMaterials={uploadingMaterials}
                errorText={imageInputError ?? attachError}
                pendingLoading={pendingLoading}
                pendingRecovery={pendingRecovery}
                pendingStorageScope={pendingStorageScope}
                onRefreshPending={() => setPendingRefresh((value) => value + 1)}
                onRestorePendingRecovery={restorePendingRecovery}
                onDiscardPendingRecovery={() => void discardPendingRecovery()}
                settingsError={settingsError}
                embedded={embedded}
                projectId={projectId}
                researchStudy={researchState.data?.study}
                researchLoaded={Boolean(researchState.data)}
                currentWorkMode={currentWorkMode}
                onResearchModeChange={setResearchMode}
                workflowDraftId={workflowDraftId}
                onWorkflowDraftChange={setWorkflowDraftId}
                conversationStatus={conversationStatus}
                workflowBound={workflowBound}
                onOpenWorkflow={onOpenWorkflow}
                onOpenResearch={onOpenResearch}
                stopping={stopping}
              />
              <div className={`composer-input relative flex overflow-hidden [&_textarea]:flex-1 ${bashActive ? "[&_textarea]:font-mono [&_textarea]:text-sm" : ""}`}>
                <textarea
                  dir="auto"
                  ref={composerRef}
                  aria-describedby={demoHintVisible ? demoHintId : undefined}
                  className="relative z-1 bg-transparent"
                  value={draft}
                  placeholder={
                    pendingQuestion
                      ? m.chat_type_custom_answer()
                      : steering && activeHarness
                        ? m.chat_steer_placeholder({ harness: "科研助手", shortcut: ltr(queueChord) })
                        : composerSelection && !activeHarness?.agentReady
                          ? m.chat_harness_unavailable({ harness: "模型服务" })
                          : conversationStatus?.placeholder ?? (conversationStudy ? "向研究负责人补充要求或提问" : "请输入您的研究内容，输入/使用命令和技能")
                  }
                  rows={2}
                  onPaste={onComposerPaste}
                  onDragOver={(e) => {
                    if (e.dataTransfer.types.includes("Files")) e.preventDefault();
                  }}
                  onDrop={(e) => {
                    if (e.dataTransfer.files.length === 0) return;
                    e.preventDefault();
                    const scope = composerScopeRef.current;
                    void droppedMaterials(e.dataTransfer).then((entries) => {
                      if (composerScopeRef.current.projectId === scope.projectId && composerScopeRef.current.activeId === scope.activeId) addMaterialEntries(entries);
                      else setAttachError("会话已切换，请在目标会话重新选择材料。");
                    }).catch((error) => setAttachError(String(error)));
                  }}
                  onChange={(e) => {
                    const v = e.target.value;
                    const cursor = e.target.selectionStart;
                    setComposerCursor(cursor);
                    const completedCommand =
                      cursor > 0 && /\s/.test(v[cursor - 1]) && !pendingQuestion && !composingRef.current && bashCommand(v) === null
                        ? slashCommandContext(v, cursor - 1)
                        : null;
                    const completedName = completedCommand && resolveComposerCommand(completedCommand.query);
                    const restOfDraft = completedCommand
                      ? (v.slice(0, completedCommand.start) + v.slice(completedCommand.end)).trim()
                      : "";
                    if (
                      completedCommand && completedName
                      && (completedName === "plan" || (!takesArgument(completedName) && !restOfDraft))
                      && commands.some((command) => command.name === completedName)
                    ) {
                      activateComposerCommand(completedName, v, completedCommand);
                      return;
                    }
                    setDraft(v);
                    setSkillMenuDismissed(false);
                  }}
                  onSelect={(e) => setComposerCursor(e.currentTarget.selectionStart)}
                  onCompositionStart={() => {
                    composingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false;
                  }}
                  onKeyDown={(e) => {
                    if (composingRef.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) {
                      e.stopPropagation();
                      return;
                    }
                    if (skillMenuOpen) {
                      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        e.preventDefault();
                        const delta = e.key === "ArrowDown" ? 1 : -1;
                        setSkillIdx(
                          (activeSkillIdx + delta + skillMatches.length) % skillMatches.length,
                        );
                        return;
                      }
                      if (e.key === "Tab" || e.key === "Enter") {
                        e.preventDefault();
                        pickSkill(skillMatches[activeSkillIdx]);
                        return;
                      }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setSkillMenuDismissed(true);
                        return;
                      }
                    }
                    if (mentionMenuOpen) {
                      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                        e.preventDefault();
                        const delta = e.key === "ArrowDown" ? 1 : -1;
                        setMentionIdx(
                          (activeMentionIdx + delta + mentionMatches.length) % mentionMatches.length,
                        );
                        return;
                      }
                      if (
                        e.key === "Tab"
                        || (e.key === "Enter" && mentionQuery !== "" && !e.shiftKey && !e.metaKey && !e.ctrlKey)
                      ) {
                        e.preventDefault();
                        pickFileMention(mentionMatches[activeMentionIdx]);
                        return;
                      }
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setSkillMenuDismissed(true);
                        return;
                      }
                    }
                    if (e.key === "Backspace" && deleteCommandBehindCaret(e.currentTarget)) {
                      e.preventDefault();
                      return;
                    }
                    if (e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      if (bashActive) {
                        void runShell();
                        return;
                      }
                      void send({ queue: e.metaKey || e.ctrlKey });
                    }
                  }}
                />
                <ComposerSkillChips
                  text={draft}
                  editingTokenEnd={slashContext?.end}
                  isCommand={knownCommand}
                  skills={commands}
                  projectId={projectId}
                  textareaRef={composerRef}
                />
              </div>

              {busy && steering && !bashActive && !pendingQuestion && draft.trim().length > 0 && (
                <div className="px-3 pb-1 text-xs text-muted">
                  Enter 实时纠偏 · {queueChord} 加入队列
                </div>
              )}

              <ComposerActionBar
                embedded={embedded}
                readOnly={Boolean(readOnly)}
                expertContext={Boolean(expertContext)}
                workflowBound={workflowBound}
                workflowDraftId={workflowDraftId}
                workflowChooserAllowed={workflowChooserAllowed}
                busy={busy}
                onChooseWorkflow={(request) => {
                  setDraft((current) => request + current);
                  setSkillMenuDismissed(false);
                  composerRef.current?.focus();
                }}
                dataSources={dataSources}
                fileInputRef={fileInputRef}
                folderInputRef={folderInputRef}
                onAddFiles={addFiles}
                sessionGoal={sessionGoal}
                onClearGoal={() => void setGoal("clear")}
                planActive={planActive}
                onExitPlanMode={() => void exitPlanMode()}
                bashActive={bashActive}
                onExitBashMode={exitBashMode}
                composerSelection={composerSelection}
                activeHarness={activeHarness}
                opencodeReviewModel={uiStateQuery.data?.opencodeReviewModel}
                opts={opts}
                reasoningChoices={activeHarness?.agentReady ? reasoning.choices : []}
                defaultReasoningId={reasoning.defaultId}
                autonomy={openSession?.autonomy ?? sideDraftAutonomy ?? preferredAutonomy}
                lockHarness={!!openSession || !!sideParentSessionId}
                modelPickerRequest={modelPickerRequest}
                onSelectModel={selectModel}
                onSelectPermission={setPermissionMode}
                onSelectReasoning={setReasoningLevel}
                onSelectAutonomy={setAutonomy}
                contextUsage={openSession?.contextUsage}
                projectId={projectId}
                researchStudy={researchState.data?.study}
                stopping={stopping}
                pendingQuestion={pendingQuestion}
                onStop={stop}
                demoHintVisible={demoHintVisible}
                onSendOrRunShell={() => void (bashActive ? runShell() : send())}
                sendDisabled={
                  bashActive
                    ? !shellCommand || (!activeId && !activeHarness?.agentReady)
                    : !activeHarness?.agentReady ||
                      uploadingMaterials || (!draft.trim() && attachments.length === 0 && annotations.length === 0)
                }
              />
            </div>
          </fieldset>
          )}
        </div>
      </section>
    </>
  );
}
