import { useMutation, useQuery } from "@tanstack/react-query";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  compactChatSession,
  harnessModelLabel,
  importNativeChat,
  reasoningFor,
  runShellCommand,
  setChatSessionGoal,
  setChatSessionPermissionMode,
  setChatSessionPlanMode,
  type ChatMessage,
  type ChatSession,
  type Harness,
  type NativeChat,
  type SkillInfo,
} from "../../api";
import { bashCommand, withoutBashPrefix } from "../../bashCommand";
import { lastResponseText, transcriptFileName, transcriptMarkdown } from "../../chatRendering";
import {
  canonicalSkillName,
  commandMatchesQuery,
  commandsForHarness,
  effectiveCommandPlanMode,
  insertSlashCommand,
  isComposerCommand,
  removeSlashCommand,
  resolveComposerCommand,
  slashCommandContext,
  takesArgument,
  type ComposerCommandName,
  type SlashCommandContext,
} from "../../composerCommands";
import { type ComposerAttachment } from "../../composerStash";
import {
  fileMentionContext,
  insertFileMention,
  matchFileMentions,
  mentionCandidates,
  type FileMentionMatch,
} from "../../fileMentions";
import { harnessSetupPath } from "../../harnessSetupPath";
import { autoDir, ltr } from "../../i18n";
import { loadMaterialLimits, pendingMaterials, prepareMaterialAttachments, validateMaterialFiles } from "../../materialUploads";
import { m } from "../../paraglide/messages.js";
import { listNativeChatsQuery } from "../../queries/chat";
import { LOCAL_PREFIX, type Action } from "../../queries/chatState";
import { queryClient } from "../../queries/client";
import { getCodeTreeQuery } from "../../queries/files";
import { getHarnessSetupCommandsQuery, getSkillsQuery } from "../../queries/settings";
import { type ModelSelection } from "../ModelPicker";
import { type SessionFilter } from "../NativeSidebarRows";
import { skillMarginSpaces } from "../SkillChips";
import { type WorkMode } from "../WorkModeSwitch";
import { showAlert } from "../ui";
import { copyToClipboard, downloadMarkdown } from "./MessageParts";

const EMPTY_SKILLS: SkillInfo[] = [];

export function useChatComposerControls({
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
  setSettingsError,
  openSession,
  rawSelection,
  activeHarness,
  composerSelection,
  setSelection,
  onPreferredAgentChange,
  setSessionOverride,
  setRecoveryOverrides,
  setImageRefusedFor,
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
}: {
  projectId: string;
  activeId: string | null;
  embedded: boolean;
  sideParentSessionId?: string;
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  attachments: ComposerAttachment[];
  setAttachments: Dispatch<SetStateAction<ComposerAttachment[]>>;
  setAttachError: Dispatch<SetStateAction<string | null>>;
  imageRefusedFor: string | null;
  setSettingsError: Dispatch<SetStateAction<string | null>>;
  openSession: ChatSession | undefined;
  rawSelection: ModelSelection | null;
  activeHarness: Harness | undefined;
  composerSelection: ModelSelection | null;
  setSelection: Dispatch<SetStateAction<ModelSelection | null>>;
  onPreferredAgentChange: (selection: ModelSelection) => Promise<void>;
  setSessionOverride: Dispatch<SetStateAction<Partial<ModelSelection>>>;
  setRecoveryOverrides: Dispatch<SetStateAction<Partial<ModelSelection> & { planMode?: boolean }>>;
  setImageRefusedFor: Dispatch<SetStateAction<string | null>>;
  messages: ChatMessage[];
  busy: boolean;
  pendingQuestion: string | null;
  queued: { planMode?: boolean }[];
  researchMode: WorkMode;
  workflowDraftId: string | null;
  composerRef: RefObject<HTMLTextAreaElement | null>;
  uploadingMaterialsRef: MutableRefObject<boolean>;
  setUploadingMaterials: Dispatch<SetStateAction<boolean>>;
  composerScopeRef: MutableRefObject<{ projectId: string; activeId: string | null; mainView: string }>;
  projectVisitRef: MutableRefObject<{ projectId: string }>;
  stopRequests: MutableRefObject<Set<string>>;
  settingsMutationSeq: MutableRefObject<number>;
  queueSessionMutation: <T>(mutation: () => Promise<T>) => Promise<T>;
  setSessions: Dispatch<SetStateAction<ChatSession[]>>;
  sessionFilter: SessionFilter;
  setSessionFilter: Dispatch<SetStateAction<SessionFilter>>;
  onActiveSessionChange: (
    sessionId: string | null,
    options?: { replace?: boolean; projectId?: string; preservePane?: boolean },
  ) => void;
  onOpenSideChat?: (parentSessionId: string, question: string) => void;
  onRunSetup?: (command: string, path: string) => void;
  startNewTask: () => void;
  openNewSession: (
    selection: ModelSelection,
    planMode: boolean | undefined,
    objective?: string,
    mode?: WorkMode,
  ) => Promise<ChatSession>;
  pinTranscriptToBottom: () => void;
  dispatch: Dispatch<Action>;
}) {
  const setChatSessionPermissionModeMutation = useMutation({
    mutationFn: (args: Parameters<typeof setChatSessionPermissionMode>) => setChatSessionPermissionMode(...args),
  });
  const setChatSessionPlanModeMutation = useMutation({
    mutationFn: (args: Parameters<typeof setChatSessionPlanMode>) => setChatSessionPlanMode(...args),
  });
  const setChatSessionGoalMutation = useMutation({
    mutationFn: (args: Parameters<typeof setChatSessionGoal>) => setChatSessionGoal(...args),
  });
  const importNativeChatMutation = useMutation({
    mutationFn: (args: Parameters<typeof importNativeChat>) => importNativeChat(...args),
  });

  const composingRef = useRef(false);
  const [skillIdx, setSkillIdx] = useState(0);
  const [mentionIdx, setMentionIdx] = useState(0);
  const [skillMenuDismissed, setSkillMenuDismissed] = useState(false);
  const [modelPickerRequest, setModelPickerRequest] = useState(0);
  const [resumeOpen, setResumeOpen] = useState(false);
  const [composerCursor, setComposerCursor] = useState(0);

  useEffect(() => {
    void loadMaterialLimits();
  }, []);

  useEffect(() => {
    setResumeOpen(false);
  }, [activeId, projectId]);

  const planMutationSeq = useRef(0);
  const [planModeOverride, setPlanModeOverride] = useState<boolean | null>(null);
  const planModeOverrideRef = useRef<boolean | null>(null);
  const queuedPlanOverrideSeen = useRef(false);

  const opts = activeHarness?.options;
  const { data: skills = EMPTY_SKILLS } = useQuery(getSkillsQuery(rawSelection?.harness, projectId));
  const { data: setupCommands } = useQuery({ ...getHarnessSetupCommandsQuery(), enabled: !!onRunSetup });
  const setupPath = (command: string) => {
    if (!activeHarness) return undefined;
    const setup = setupCommands?.[activeHarness.id];
    if (activeHarness.id === "claude-code" && command === setup?.login && !activeHarness.loginEligible) return undefined;
    return harnessSetupPath(activeHarness, setup, command);
  };

  const commands = useMemo(
    () => commandsForHarness(skills, opts?.planActivation),
    [skills, opts?.planActivation],
  );
  const shellCommand = bashCommand(draft);
  const bashMode = shellCommand !== null;
  const bashActive = bashMode && !pendingQuestion;
  const slashContext = slashCommandContext(draft, composerCursor);
  const slashToken = slashContext?.query ?? null;
  const completions =
    slashToken === null
      ? []
      : commands.filter((command) => commandMatchesQuery(command, slashToken));
  const typingCommand =
    !bashMode &&
    slashToken !== null &&
    slashContext?.end === composerCursor &&
    completions.length > 0;
  const skillMatches = typingCommand && !skillMenuDismissed ? completions : [];
  const skillMenuOpen = skillMatches.length > 0;
  const activeSkillIdx = Math.min(skillIdx, Math.max(0, skillMatches.length - 1));
  useEffect(() => setSkillIdx(0), [slashToken]);

  const mentionContext = bashMode ? null : fileMentionContext(draft, composerCursor);
  const mentionQuery = mentionContext?.end === composerCursor ? mentionContext.query : null;
  const mentionTree = useQuery({
    ...getCodeTreeQuery(projectId, activeId ? { sessionId: activeId } : {}),
    enabled: mentionQuery !== null,
  });
  const mentionEntries = mentionTree.data?.entries;
  const mentionPool = useMemo(() => mentionCandidates(mentionEntries ?? []), [mentionEntries]);
  const mentionMatches = useMemo(
    () => (mentionQuery !== null && !skillMenuDismissed ? matchFileMentions(mentionPool, mentionQuery) : []),
    [mentionPool, mentionQuery, skillMenuDismissed],
  );
  const mentionMenuOpen = mentionMatches.length > 0;
  const activeMentionIdx = Math.min(mentionIdx, Math.max(0, mentionMatches.length - 1));
  useEffect(() => setMentionIdx(0), [mentionQuery]);

  const reasoning = reasoningFor(activeHarness, composerSelection?.model);
  const selectedModel = activeHarness?.models.find((model) => model.id === composerSelection?.model);
  const visionFallbackModel = selectedModel?.imageInput === false
    ? (activeHarness?.models.find((model) => {
        const provider = selectedModel.id.includes("/") ? selectedModel.id.split("/")[0] : null;
        return model.imageInput === true && (!provider || model.id.startsWith(`${provider}/`));
      }) ?? activeHarness?.models.find((model) => model.imageInput === true))
    : undefined;
  const noImageInputError = selectedModel?.imageInput === false && !visionFallbackModel
    ? m.chat_model_no_image_input({ model: ltr(harnessModelLabel(selectedModel)) })
    : null;
  const imageInputBlocked =
    !!noImageInputError && attachments.some((a) => a.mediaType.startsWith("image/"));
  const imageRefused = !!selectedModel && imageRefusedFor === selectedModel.id;
  const imageInputError = imageInputBlocked || imageRefused ? noImageInputError : null;
  useEffect(() => setImageRefusedFor(null), [selectedModel?.id]);

  useEffect(() => {
    const queuedMode = queued.reduce<boolean | undefined>(
      (mode, item) => item.planMode ?? mode,
      undefined,
    );
    if (queuedMode !== undefined) {
      queuedPlanOverrideSeen.current = true;
      planModeOverrideRef.current = queuedMode;
      setPlanModeOverride(queuedMode);
    } else if (queuedPlanOverrideSeen.current) {
      queuedPlanOverrideSeen.current = false;
      planModeOverrideRef.current = null;
      setPlanModeOverride(null);
    }
  }, [queued]);

  const sessionGoal = openSession?.goal?.trim() || "";
  const planActive = composerSelection?.harness === "claude-code"
    ? composerSelection.permissionMode === "plan"
    : opts?.planActivation === "command"
      ? planModeOverride ?? openSession?.planMode ?? false
      : false;

  useEffect(() => {
    if (planModeOverride === null || openSession?.planMode !== planModeOverride) return;
    planModeOverrideRef.current = null;
    setPlanModeOverride(null);
  }, [openSession?.planMode, planModeOverride]);

  const knownCommand = (name: string) => {
    if (pendingQuestion || bashMode) return false;
    const resolved = resolveComposerCommand(name);
    const command = commands.find((candidate) => candidate.name === canonicalSkillName(resolved ?? name));
    if (!command || command.source !== "command") return !!command;
    if (resolved && takesArgument(resolved)) {
      return resolved === "plan" || draft.trim().toLowerCase().startsWith(`/${name}`);
    }
    return draft.trim().toLowerCase() === `/${name}`;
  };

  const transcriptSkills = useMemo(
    () => commands.filter((command) => command.source !== "command"),
    [commands],
  );

  function pickSkill(skill: SkillInfo) {
    if (!slashContext) return;
    if (
      !pendingQuestion && skill.source === "command" && isComposerCommand(skill.name) &&
      skill.name !== "goal"
    ) {
      activateComposerCommand(skill.name, draft, slashContext);
      return;
    }
    const tokenName = skill.name.replace(/@u$/, "^").replace(/@p$/, "~");
    const marginSpaces = skill.source === "command" ? 1 : skillMarginSpaces(tokenName, composerRef.current);
    const next = insertSlashCommand(draft, slashContext, tokenName, marginSpaces);
    setDraft(next.text);
    window.requestAnimationFrame(() => {
      composerRef.current?.focus();
      composerRef.current?.setSelectionRange(next.cursor, next.cursor);
      setComposerCursor(next.cursor);
    });
  }

  function pickFileMention(match: FileMentionMatch) {
    if (!mentionContext) return;
    const next = insertFileMention(draft, mentionContext, match);
    setDraft(next.text);
    window.requestAnimationFrame(() => {
      composerRef.current?.focus();
      composerRef.current?.setSelectionRange(next.cursor, next.cursor);
      setComposerCursor(next.cursor);
    });
  }

  function deleteCommandBehindCaret(textarea: HTMLTextAreaElement): boolean {
    if (typingCommand) return false;
    const cursor = textarea.selectionStart;
    if (composingRef.current || cursor !== textarea.selectionEnd) return false;
    const tokenEnd = draft.slice(0, cursor).replace(/[ \t]+$/, "").length;
    const context = slashCommandContext(draft, tokenEnd);
    if (!context || context.end !== tokenEnd) return false;
    if (!knownCommand(context.query)) return false;
    if (cursor > tokenEnd && cursor - tokenEnd !== skillMarginSpaces(context.query, textarea)) return false;
    const next = removeSlashCommand(draft, { ...context, end: cursor });
    setDraft(next.text);
    setComposerCursor(next.cursor);
    window.requestAnimationFrame(() => textarea.setSelectionRange(next.cursor, next.cursor));
    return true;
  }

  async function uploadSendMaterials(pending: ComposerAttachment[]) {
    if (uploadingMaterialsRef.current) throw new Error("材料正在上传，请稍候。");
    uploadingMaterialsRef.current = true;
    setUploadingMaterials(pending.some((a) => a.file));
    try {
      return await prepareMaterialAttachments(projectId, pending);
    } finally {
      uploadingMaterialsRef.current = false;
      setUploadingMaterials(false);
    }
  }

  function addMaterialEntries(entries: ComposerAttachment[]) {
    setAttachError(null);
    setAttachments((current) => {
      try {
        validateMaterialFiles(entries.map((a) => ({ name: a.name || "file", size: a.size })), current);
        return [...current, ...entries];
      } catch (error) {
        setAttachError(error instanceof Error ? error.message : String(error));
        return current;
      }
    });
  }

  function addFiles(files: File[]) {
    try {
      addMaterialEntries(pendingMaterials(files));
    } catch (error) {
      setAttachError(error instanceof Error ? error.message : String(error));
    }
  }

  function onComposerPaste(e: React.ClipboardEvent) {
    const files = Array.from(e.clipboardData.items)
      .filter(
        (item) =>
          item.kind === "file" &&
          (item.type.startsWith("image/") || item.type === "application/pdf"),
      )
      .map((item) => item.getAsFile())
      .filter((f): f is File => f !== null);
    if (files.length > 0) {
      e.preventDefault();
      addFiles(files);
    }
  }

  const selectModel = (next: Partial<ModelSelection>) => {
    if (!composerSelection) return;
    const merged = { ...composerSelection, ...next };
    const changed: Partial<ModelSelection> = {};
    if (next.model !== undefined && next.model !== composerSelection.model) changed.model = next.model;
    if (next.serviceTier !== undefined && next.serviceTier !== composerSelection.serviceTier) {
      changed.serviceTier = next.serviceTier;
    }
    if (next.permissionMode !== undefined && next.permissionMode !== composerSelection.permissionMode) {
      changed.permissionMode = next.permissionMode;
    }
    if (next.reasoningLevel !== undefined && next.reasoningLevel !== composerSelection.reasoningLevel) {
      changed.reasoningLevel = next.reasoningLevel;
    }
    setRecoveryOverrides((current) => ({ ...current, ...changed }));
    setSelection(merged);
    void onPreferredAgentChange(merged).catch(() => {});
    if (openSession) {
      setSessionOverride((cur) => ({ ...cur, ...next }));
    } else if (next.harness && next.harness !== composerSelection.harness) {
      setSessionOverride({});
    }
  };

  const setPermissionMode = (id: string) => {
    if (id === "plan" && activeHarness?.id === "claude-code") {
      setRecoveryOverrides((current) => ({ ...current, permissionMode: id }));
      setSessionOverride((current) => ({ ...current, permissionMode: id }));
    } else {
      setSessionOverride((current) => {
        const next = { ...current };
        delete next.permissionMode;
        return next;
      });
      selectModel({ permissionMode: id });
    }
    if (!openSession) return;
    const sessionId = openSession.id;
    const mutation = ++settingsMutationSeq.current;
    setSettingsError(null);
    void queueSessionMutation(() => setChatSessionPermissionModeMutation.mutateAsync([sessionId, id]))
      .then((session) => {
        setSessions((current) =>
          current.map((candidate) => (candidate.id === session.id ? session : candidate)),
        );
        if (settingsMutationSeq.current === mutation) {
          setSessionOverride((current) => {
            const next = { ...current };
            delete next.permissionMode;
            return next;
          });
        }
      })
      .catch(() => {
        if (settingsMutationSeq.current !== mutation) return;
        setSessionOverride((current) => {
          const next = { ...current };
          delete next.permissionMode;
          return next;
        });
        setSettingsError(m.chat_update_permissions_failed());
      });
  };

  const setReasoningLevel = (id: string) => selectModel({ reasoningLevel: id });

  async function setIndependentPlanMode(planMode: boolean) {
    setRecoveryOverrides((current) => ({ ...current, planMode }));
    planModeOverrideRef.current = planMode;
    setPlanModeOverride(planMode);
    if (!openSession) return;
    const sessionId = openSession.id;
    const mutation = ++planMutationSeq.current;
    setSettingsError(null);
    try {
      const session = await queueSessionMutation(() => setChatSessionPlanModeMutation.mutateAsync([sessionId, planMode]));
      setSessions((current) =>
        current.map((candidate) => (candidate.id === session.id ? session : candidate)),
      );
      if (planMutationSeq.current === mutation) {
        planModeOverrideRef.current = null;
        setPlanModeOverride(null);
        setSettingsError(null);
      }
    } catch (error) {
      if (planMutationSeq.current === mutation) {
        planModeOverrideRef.current = null;
        setPlanModeOverride(null);
      }
      throw error;
    }
  }

  async function exitPlanMode() {
    if (composerSelection?.harness === "claude-code") {
      setPermissionMode("auto");
      return;
    }
    if (!openSession) return;
    try {
      await setIndependentPlanMode(false);
    } catch {
      setSettingsError(m.chat_exit_plan_failed());
    }
  }

  async function togglePlanMode() {
    const nextPlanMode = !planActive;
    try {
      if (composerSelection?.harness === "claude-code") {
        setPermissionMode(nextPlanMode ? "plan" : "auto");
      } else if (opts?.planActivation === "command") {
        await setIndependentPlanMode(nextPlanMode);
      } else {
        throw new Error(m.chat_selected_harness_unavailable());
      }
    } catch {
      setSettingsError(m.chat_toggle_plan_failed());
    }
  }

  function runComposerCommand(name: ComposerCommandName, argument = ""): boolean {
    switch (name) {
      case "plan":
        void togglePlanMode();
        return false;
      case "new":
        if (embedded) {
          const parent = openSession?.sideParentSessionId ?? sideParentSessionId;
          if (parent) onOpenSideChat?.(parent, "");
        } else {
          startNewTask();
        }
        return false;
      case "resume":
        setResumeOpen(true);
        return true;
      case "model":
        setModelPickerRequest((request) => request + 1);
        return true;
      case "compact":
        void compactSession();
        return false;
      case "goal":
        void setGoal(argument);
        return false;
      case "side":
        openSide(argument);
        return false;
      case "copy": {
        const tail = messages.at(-1);
        const streamingTail = busy && tail?.role === "assistant" && !tail.completedAt;
        const text = lastResponseText(streamingTail ? messages.slice(0, -1) : messages);
        if (text) void copyToClipboard(text);
        else showAlert(m.chat_nothing_to_copy(), "info");
        return false;
      }
      case "export": {
        const title = openSession?.title?.trim() || m.chat_untitled();
        const markdown = openSession
          ? transcriptMarkdown(title, messages, {
            user: m.chat_export_you(),
            assistant: "MobileSci",
          })
          : null;
        if (markdown) downloadMarkdown(transcriptFileName(title), markdown);
        else showAlert(m.chat_nothing_to_export(), "info");
        return false;
      }
    }
  }

  function openSide(question: string) {
    if (embedded) showAlert(m.side_chat_nested(), "info");
    else if (!openSession || !onOpenSideChat) showAlert(m.side_chat_needs_a_chat(), "info");
    else onOpenSideChat(openSession.id, question);
  }

  async function importChat(chat: NativeChat) {
    setSettingsError(null);
    const visit = projectVisitRef.current;
    try {
      const session = await importNativeChatMutation.mutateAsync([projectId, chat]);
      void queryClient.invalidateQueries({ queryKey: listNativeChatsQuery().queryKey });
      if (projectVisitRef.current !== visit) return;
      setSessions((current) => [session, ...current.filter((row) => row.id !== session.id)]);
      setSessionFilter("all");
      onActiveSessionChange(session.id, { projectId: session.projectId });
    } catch (err) {
      if (projectVisitRef.current !== visit) return;
      setSettingsError(m.chat_import_failed({ error: ltr(err instanceof Error ? err.message : String(err)) }));
    }
  }

  async function setGoal(argument: string) {
    const wanted = argument.trim();
    if (!wanted) {
      const goal = openSession?.goal?.trim();
      showAlert(goal ? m.chat_goal_current({ goal: autoDir(goal) }) : m.chat_goal_none(), "info");
      return;
    }
    const sourceScope = composerScopeRef.current;
    const inSourceScope = () => composerScopeRef.current.activeId === sourceScope.activeId;
    setSettingsError(null);
    let sessionId = activeId;
    if (!sessionId) {
      if (!activeHarness?.agentReady || !composerSelection) {
        setSettingsError(m.chat_selected_harness_unavailable());
        return;
      }
      try {
        sessionId = (await openNewSession(
          composerSelection,
          effectiveCommandPlanMode(opts?.planActivation, undefined, planModeOverrideRef.current),
        )).id;
      } catch (err) {
        setSettingsError(m.chat_goal_failed({ error: ltr(err instanceof Error ? err.message : String(err)) }));
        return;
      }
    }
    const clearing = /^(clear|none|off)$/i.test(wanted);
    try {
      const session = await queueSessionMutation(() =>
        setChatSessionGoalMutation.mutateAsync([sessionId, clearing ? null : wanted]),
      );
      setSessions((current) => current.map((candidate) => (candidate.id === session.id ? session : candidate)));
      showAlert(clearing ? m.chat_goal_cleared() : m.chat_goal_set(), "success");
    } catch (err) {
      if (!inSourceScope()) return;
      setSettingsError(m.chat_goal_failed({ error: ltr(err instanceof Error ? err.message : String(err)) }));
    }
  }

  async function compactSession() {
    const sessionId = activeId;
    if (!sessionId) {
      showAlert(m.chat_nothing_to_compact(), "info");
      return;
    }
    if (busy) {
      setSettingsError(m.chat_compact_busy());
      return;
    }
    setSettingsError(null);
    if (sessionFilter === "archived") setSessionFilter("active");
    const sourceScope = composerScopeRef.current;
    try {
      const { message } = await compactChatSession(sessionId);
      dispatch({ type: "upsertMessage", sessionId, message, onlyIfMissing: true });
    } catch (err) {
      if (composerScopeRef.current.activeId !== sourceScope.activeId) return;
      setSettingsError(m.chat_compact_failed({ error: ltr(err instanceof Error ? err.message : String(err)) }));
    }
  }

  function activateComposerCommand(name: ComposerCommandName, text: string, context: SlashCommandContext) {
    const next = removeSlashCommand(text, context);
    setDraft(next.text);
    setSkillMenuDismissed(true);
    if (runComposerCommand(name)) return;
    window.requestAnimationFrame(() => {
      composerRef.current?.focus();
      composerRef.current?.setSelectionRange(next.cursor, next.cursor);
      setComposerCursor(next.cursor);
    });
  }

  function exitBashMode() {
    const next = withoutBashPrefix(draft);
    setDraft(next);
    window.requestAnimationFrame(() => {
      composerRef.current?.focus();
      composerRef.current?.setSelectionRange(next.length, next.length);
      setComposerCursor(next.length);
    });
  }

  async function runShell() {
    if (activeId && stopRequests.current.has(activeId)) return;
    const command = shellCommand;
    if (!command) return;
    if (!activeId && researchMode === "workflow" && !workflowDraftId) {
      setSettingsError("请先选择一条工作流，再运行命令。");
      return;
    }
    setSettingsError(null);
    if (busy) {
      setSettingsError(m.chat_bash_busy());
      return;
    }
    const originalDraft = draft;
    const sourceScope = composerScopeRef.current;
    let sourceSessionId = activeId;
    const inSourceScope = () => {
      const current = composerScopeRef.current;
      return current.projectId === sourceScope.projectId &&
        current.activeId === sourceSessionId &&
        current.mainView === sourceScope.mainView;
    };
    const restoreDraft = () => {
      if (!inSourceScope()) return;
      setDraft((value) => value || originalDraft);
    };
    setDraft("");
    setSkillMenuDismissed(false);
    let sid = activeId;
    if (!sid) {
      if (!activeHarness?.agentReady || !composerSelection) {
        restoreDraft();
        setSettingsError(m.chat_selected_harness_unavailable());
        return;
      }
      try {
        const planMode = effectiveCommandPlanMode(
          opts?.planActivation,
          undefined,
          planModeOverrideRef.current,
        );
        sid = (await openNewSession(composerSelection, planMode)).id;
        sourceSessionId = sid;
        if (inSourceScope()) setSessionOverride({});
      } catch (err) {
        restoreDraft();
        const detail = err instanceof Error ? err.message : String(err);
        if (inSourceScope()) setSettingsError(m.chat_bash_failed({ error: ltr(detail) }));
        return;
      }
    }
    if (inSourceScope() && sessionFilter === "archived") setSessionFilter("active");
    const localId = `${LOCAL_PREFIX}shell-${Date.now()}`;
    dispatch({ type: "localShell", sessionId: sid, id: localId, command });
    if (inSourceScope()) pinTranscriptToBottom();
    try {
      const { message } = await runShellCommand(sid, command);
      dispatch({ type: "upsertMessage", sessionId: sid, message });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      dispatch({
        type: "localShell",
        sessionId: sid,
        id: localId,
        command,
        error: m.chat_bash_failed({ error: ltr(detail) }),
      });
    }
  }

  return {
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
    togglePlanMode,
    runComposerCommand,
    importChat,
    setGoal,
    activateComposerCommand,
    exitBashMode,
    runShell,
  };
}
