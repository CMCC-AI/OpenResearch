import { Link, useSearch } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowUpRight,
  Check,
  ChevronDown,
  CornerDownLeft,
  Cpu,
  FolderOpen,
  Network,
  Package,
  Plus,
  ShieldCheck,
  Square,
  X,
} from "lucide-react";
import {
  createProject,
  getChatSession,
  interruptChat,
  isQuickChatProject,
  listProjects,
  reasoningFor,
  respondChat,
  sendChatMessage,
  updateUiState,
  withAutoReviewer,
  type ChatMessage,
  type Project,
  type ProjectActivity,
  type SkillInfo,
} from "../api";
import {
  cancelAi4NetJob,
  dispatchAi4NetSession,
  enqueueAi4NetJob,
  getAi4NetEnvironment,
  getAi4NetWorkspace,
  listAi4NetJobs,
  listAi4NetTools,
  runAi4NetTool,
  type Ai4NetArtifactItem,
} from "../api/ai4net";
import ai4netCover from "../assets/disciplines/ai4net-workbench.svg";
import { streamTailTool } from "../chatRendering";
import { ChatImageScope } from "../components/Md";
import { ModelPicker, defaultSelection, usePopover } from "../components/ModelPicker";
import { SkillMenu } from "../components/SkillMenu";
import {
  firstPendingPermission,
  Message,
  messageHasVisibleContent,
} from "../components/chat/MessageParts";
import { Button, IconButton, MenuItem, Spinner, showAlert } from "../components/ui";
import {
  commandsForHarness,
  commandMatchesQuery,
  insertSlashCommand,
  removeSlashCommand,
  slashCommandContext,
} from "../composerCommands";
import { useChatState } from "../queries/chatStore";
import { setScopedQueryData, workspaceKey } from "../queries/client";
import { getUiStateQuery, listProjectActivityQuery } from "../queries/projects";
import { getHarnessesQuery, getSkillsQuery } from "../queries/settings";
import { Ai4NetDrawer } from "./Ai4NetDrawer";
import { useOptionalAuthSession } from "./AuthSession";
import { PlatformFrame } from "./ProductNav";
import { AI4NET_CATEGORIES, type Ai4NetDrawerTab } from "./ai4netCatalog";

const AI4NET_PROJECT_STORAGE_KEY = "orx-ai4net-project-id";

function storageKeyForUser(userId?: string | null): string {
  const trimmed = userId?.trim();
  return trimmed ? `${AI4NET_PROJECT_STORAGE_KEY}:${trimmed}` : `${AI4NET_PROJECT_STORAGE_KEY}:anonymous`;
}

function readStoredProjectId(userId?: string | null): string {
  try {
    return localStorage.getItem(storageKeyForUser(userId)) ?? "";
  } catch {
    return "";
  }
}

function writeStoredProjectId(projectId: string, userId?: string | null): void {
  try {
    if (projectId) localStorage.setItem(storageKeyForUser(userId), projectId);
    else localStorage.removeItem(storageKeyForUser(userId));
  } catch {
    /* ignore */
  }
}

function normalizeTarget(raw: string, repoPath?: string, outputRoot?: string): string | null {
  let target = raw.trim();
  if (!target) return null;
  try {
    target = decodeURIComponent(target.replace(/%(?![0-9a-f]{2})/gi, "%25"));
  } catch {
    return null;
  }
  target = target.replace(/\\/g, "/");
  if (!target || target.includes("\0")) return null;
  const strip = (val: string, base?: string): string | null => {
    const clean = base?.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!clean) return null;
    if (val.toLowerCase().startsWith(`${clean.toLowerCase()}/`)) {
      return val.slice(clean.length + 1);
    }
    return null;
  };
  const underOut = strip(target, outputRoot);
  if (underOut) return underOut.startsWith("outputs/") ? underOut : `outputs/${underOut}`;
  const underRepo = strip(target, repoPath);
  if (underRepo) return underRepo;
  return target.replace(/^\.\//, "");
}

function ProjectSelector({
  projects,
  activity,
  projectId,
  creating,
  onSelect,
  onNewProject,
}: {
  projects: Project[];
  activity: ProjectActivity[];
  projectId: string;
  creating: boolean;
  onSelect: (id: string) => void;
  onNewProject: () => void;
}) {
  const { open, setOpen, ref } = usePopover();
  const active = projects.find((p) => p.id === projectId);
  const lastAct = new Map(activity.map((r) => [r.projectId, r.lastActivityAt]));
  const sorted = [...projects].sort(
    (a, b) =>
      Number(b.id === projectId) - Number(a.id === projectId) ||
      Number(Boolean(b.hasAi4NetWorkspace)) - Number(Boolean(a.hasAi4NetWorkspace)) ||
      Math.max(lastAct.get(b.id) ?? 0, b.updatedAt) - Math.max(lastAct.get(a.id) ?? 0, a.updatedAt),
  );

  return (
    <div ref={ref} className="relative w-fit max-w-full">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex h-7 max-w-60 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs text-subtext transition-colors hover:bg-surface hover:text-text"
      >
        <FolderOpen size={13} className="shrink-0" aria-hidden="true" />
        <span className="truncate">{active ? active.name : "自动创建智算网络项目"}</span>
        <ChevronDown size={12} className="shrink-0 text-muted" aria-hidden="true" />
      </button>
      {open && (
        <div
          role="menu"
          aria-label="选择智算网络项目"
          className="absolute bottom-full start-0 z-50 mb-2 w-64 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-background p-1.5 shadow-menu"
        >
          <div className="px-2 py-1 text-xs font-medium text-muted">归属研究项目</div>
          <div className="max-h-56 overflow-y-auto pb-1">
            {sorted.length === 0 ? (
              <div className="px-2 py-2 text-xs text-subtext">暂无研究项目，发送指令时将自动新建</div>
            ) : (
              sorted.map((p) => (
                <MenuItem
                  key={p.id}
                  role="menuitemradio"
                  aria-checked={p.id === projectId}
                  size="compact"
                  className="text-xs"
                  onClick={() => {
                    setOpen(false);
                    onSelect(p.id);
                  }}
                >
                  <span className="truncate">{p.name}</span>
                  {p.id === projectId && <Check size={13} className="shrink-0" />}
                </MenuItem>
              ))
            )}
          </div>
          <div className="my-1 border-t border-border-variant" />
          <MenuItem
            role="menuitem"
            size="compact"
            className="text-xs"
            disabled={creating}
            onClick={() => {
              setOpen(false);
              onNewProject();
            }}
          >
            <span className="flex items-center gap-1.5">
              <Plus size={13} />
              新建智算网络科研项目
            </span>
          </MenuItem>
        </div>
      )}
    </div>
  );
}

export function Ai4NetWorkbench() {
  const qc = useQueryClient();
  const auth = useOptionalAuthSession();
  const activeUserId = auth?.user?.id ?? null;
  const routeSearch = useSearch({ from: "/apps/ai4net" });

  const explicitUrlProjectId = useMemo(() => {
    if (routeSearch.project) return routeSearch.project;
    try {
      return new URLSearchParams(window.location.search).get("project") ?? "";
    } catch {
      return "";
    }
  }, [routeSearch.project]);

  const explicitUrlSessionId = useMemo(() => {
    if (routeSearch.session) return routeSearch.session;
    try {
      return new URLSearchParams(window.location.search).get("session") ?? "";
    } catch {
      return "";
    }
  }, [routeSearch.session]);

  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    () => explicitUrlProjectId || readStoredProjectId(activeUserId),
  );
  const [activeSessionOverride, setActiveSessionOverride] = useState<string | null>(null);
  const [activeCategoryId, setActiveCategoryId] = useState<string>(AI4NET_CATEGORIES[0].id);
  const [selectedChipId, setSelectedChipId] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<Ai4NetDrawerTab | null>("experiment");
  const [selectedArtifact, setSelectedArtifact] = useState<Ai4NetArtifactItem | null>(null);
  const [creatingProject, setCreatingProject] = useState(false);
  const [runningToolName, setRunningToolName] = useState<string | null>(null);

  const [promptInput, setPromptInput] = useState("");
  const [sending, setSending] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [activeSkillIdx, setActiveSkillIdx] = useState(0);
  const draftRef = useRef<HTMLTextAreaElement>(null);
  const transcriptEndRef = useRef<HTMLDivElement>(null);

  const projectsQuery = useQuery({
    queryKey: workspaceKey("listProjects"),
    queryFn: ({ signal }) => listProjects(signal),
    staleTime: 15_000,
  });
  const activityQuery = useQuery(listProjectActivityQuery());
  const harnessesQuery = useQuery(getHarnessesQuery());
  const uiStateQuery = useQuery(getUiStateQuery());

  const researchProjects = useMemo(
    () => (projectsQuery.data ?? []).filter((p) => !isQuickChatProject(p)),
    [projectsQuery.data],
  );

  useEffect(() => {
    if (!projectsQuery.isSuccess) return;
    if (explicitUrlProjectId && researchProjects.some((p) => p.id === explicitUrlProjectId)) {
      if (selectedProjectId !== explicitUrlProjectId) setSelectedProjectId(explicitUrlProjectId);
      return;
    }
    if (!researchProjects.length) return;
    if (!selectedProjectId || !researchProjects.some((p) => p.id === selectedProjectId)) {
      const preferred =
        researchProjects.find((p) => p.hasAi4NetWorkspace) ?? researchProjects[0];
      setSelectedProjectId(preferred.id);
    }
  }, [projectsQuery.isSuccess, explicitUrlProjectId, researchProjects, selectedProjectId]);

  useEffect(() => {
    if (selectedProjectId) writeStoredProjectId(selectedProjectId, activeUserId);
  }, [selectedProjectId, activeUserId]);

  const envQuery = useQuery({
    queryKey: ["ai4net", "environment"],
    queryFn: ({ signal }) => getAi4NetEnvironment(signal),
    staleTime: 20_000,
    retry: false,
  });

  const toolsQuery = useQuery({
    queryKey: ["ai4net", "tools"],
    queryFn: ({ signal }) => listAi4NetTools(signal),
    staleTime: 60_000,
    retry: false,
  });

  const workspaceQuery = useQuery({
    queryKey: workspaceKey("ai4netWorkspace", selectedProjectId),
    queryFn: ({ signal }) => getAi4NetWorkspace(selectedProjectId, signal),
    enabled: Boolean(selectedProjectId),
    staleTime: 4_000,
    retry: false,
  });

  const jobsQuery = useQuery({
    queryKey: workspaceKey("ai4netJobs", selectedProjectId),
    queryFn: ({ signal }) => listAi4NetJobs(selectedProjectId, signal),
    enabled: Boolean(selectedProjectId),
    refetchInterval: (q) => {
      const list = q.state.data ?? [];
      return list.some((j) => j.status === "running" || j.status === "queued") ? 3_000 : false;
    },
    staleTime: 3_000,
    retry: false,
  });

  const workspace = workspaceQuery.data;
  const currentProject = researchProjects.find((p) => p.id === selectedProjectId);
  const sessionId =
    activeSessionOverride !== null
      ? activeSessionOverride || null
      : explicitUrlSessionId || workspace?.sessionId || null;

  const [chatState, , messagesQuery] = useChatState(selectedProjectId || "__none__", sessionId);
  const sessionQuery = useQuery({
    queryKey: workspaceKey("ai4netSession", sessionId ?? ""),
    queryFn: () => getChatSession(sessionId!),
    enabled: Boolean(sessionId),
    refetchIntervalInBackground: false,
    refetchInterval: 4_000,
  });

  const messages: ChatMessage[] = useMemo(
    () => (sessionId ? chatState.messagesBySession[sessionId] ?? messagesQuery.data?.messages ?? [] : []),
    [sessionId, chatState.messagesBySession, messagesQuery.data],
  );
  const activePermissionId = useMemo(() => firstPendingPermission(messages)?.id ?? null, [messages]);
  const visibleMessages = useMemo(
    () => messages.filter((m) => messageHasVisibleContent(m, activePermissionId)),
    [messages, activePermissionId],
  );
  const sessionBusy = Boolean(
    sessionId && (chatState.busySessions.has(sessionId) || sessionQuery.data?.busy),
  );
  const hasConversation = visibleMessages.length > 0 || sessionBusy;
  const pendingTailTool = useMemo(() => (sessionBusy ? streamTailTool(messages) : null), [sessionBusy, messages]);

  useEffect(() => {
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [visibleMessages.length]);

  // Model selection & slash commands
  const uiState = uiStateQuery.data;
  const harnesses = harnessesQuery.data ?? [];
  const selection = defaultSelection(harnesses, uiState?.preferredAgent ?? null);
  const harness = harnesses.find((h) => h.id === selection?.harness) ?? harnesses[0];
  const skillsQuery = useQuery(getSkillsQuery(selection?.harness, selectedProjectId || undefined));
  const reasoning = reasoningFor(harness, selection?.model);
  const saveSelection = useMutation({
    mutationFn: updateUiState,
    onSuccess: (next) => setScopedQueryData(getUiStateQuery().queryKey, next),
  });

  const slashCtx = useMemo(() => slashCommandContext(promptInput, cursor), [promptInput, cursor]);
  const allCommands = useMemo<SkillInfo[]>(
    () => commandsForHarness(skillsQuery.data ?? [], harness?.options.planActivation),
    [skillsQuery.data, harness?.options.planActivation],
  );
  const matchedSkills = useMemo(() => {
    if (!slashCtx || menuDismissed) return [];
    return allCommands.filter((s) => commandMatchesQuery(s, slashCtx.query)).slice(0, 8);
  }, [allCommands, slashCtx, menuDismissed]);
  const selectedSkillIndex = matchedSkills.length ? activeSkillIdx % matchedSkills.length : 0;

  const pickCommand = (skill: SkillInfo) => {
    if (!slashCtx) return;
    const next = insertSlashCommand(promptInput, slashCtx, skill.name);
    setPromptInput(next.text);
    setCursor(next.cursor);
    setMenuDismissed(true);
    requestAnimationFrame(() => {
      draftRef.current?.focus();
      draftRef.current?.setSelectionRange(next.cursor, next.cursor);
    });
  };

  const createDedicatedProject = async (label?: string): Promise<string | null> => {
    if (creatingProject) return null;
    setCreatingProject(true);
    try {
      const ts = new Date().toISOString().slice(0, 10);
      const stamp = Date.now().toString(36);
      const name = label?.trim() || `智算网络研究-${ts}`;
      const created = await createProject({
        name,
        path: `~/MobileSci/ai4net-${stamp}`,
        creationMode: "blank",
        createFolder: true,
        initializeGit: true,
      });
      await qc.invalidateQueries({ queryKey: workspaceKey("listProjects") });
      setSelectedProjectId(created.project.id);
      setActiveSessionOverride("");
      showAlert(`已新建智算网络科研项目：${created.project.name}`, "success");
      return created.project.id;
    } catch (cause) {
      showAlert(`新建项目失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
      return null;
    } finally {
      setCreatingProject(false);
    }
  };

  const ensureProject = async (): Promise<string | null> => {
    if (selectedProjectId) return selectedProjectId;
    return createDedicatedProject();
  };

  const handleSendPrompt = async () => {
    const trimmed = promptInput.trim();
    if (!trimmed || sending || sessionBusy) return;
    setSending(true);
    try {
      const targetId = await ensureProject();
      if (!targetId) return;
      if (sessionId) {
        await sendChatMessage(sessionId, trimmed, {
          model: selection?.model,
          permissionMode: selection?.permissionMode,
          reasoningLevel: selection?.reasoningLevel,
        });
      } else {
        const res = await dispatchAi4NetSession(targetId, {
          harness: selection?.harness,
          model: selection?.model ?? undefined,
          prompt: trimmed,
        });
        setActiveSessionOverride(res.session.id);
        if (res.dispatchError) {
          showAlert(`指令派发异常：${res.dispatchError}`, "error");
        }
        await qc.invalidateQueries({ queryKey: workspaceKey("ai4netWorkspace", targetId) });
      }
      setPromptInput("");
      setSelectedChipId(null);
    } catch (cause) {
      showAlert(`发送指令失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
    } finally {
      setSending(false);
    }
  };

  const handleNewTask = async () => {
    if (!selectedProjectId || sending) return;
    setSending(true);
    try {
      const res = await dispatchAi4NetSession(selectedProjectId, {
        harness: selection?.harness,
        model: selection?.model ?? undefined,
        forceNew: true,
      });
      setActiveSessionOverride(res.session.id);
      await qc.invalidateQueries({ queryKey: workspaceKey("ai4netWorkspace", selectedProjectId) });
      showAlert("已新建智算网络科研对话任务", "success");
    } catch (cause) {
      showAlert(`新建任务失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
    } finally {
      setSending(false);
    }
  };

  const handleRunQuickExperiment = async (
    tool: string,
    args: Record<string, unknown>,
    longRunning: boolean,
  ) => {
    const targetId = await ensureProject();
    if (!targetId) return;
    setRunningToolName(tool);
    try {
      if (longRunning) {
        const job = await enqueueAi4NetJob(targetId, tool, args);
        await qc.invalidateQueries({ queryKey: workspaceKey("ai4netJobs", targetId) });
        showAlert(`仿真任务已入队：${job.toolName} (${job.id})`, "success");
      } else {
        const res = await runAi4NetTool(targetId, tool, args);
        await qc.invalidateQueries({ queryKey: workspaceKey("ai4netWorkspace", targetId) });
        const msg = typeof res.message === "string" ? res.message : `${tool} 执行完成`;
        showAlert(msg, "success");
      }
    } catch (cause) {
      showAlert(`执行 ${tool} 失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
    } finally {
      setRunningToolName(null);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    if (!selectedProjectId) return;
    try {
      await cancelAi4NetJob(selectedProjectId, jobId);
      await qc.invalidateQueries({ queryKey: workspaceKey("ai4netJobs", selectedProjectId) });
      showAlert("已终止仿真任务进程树", "info");
    } catch (cause) {
      showAlert(`取消任务失败：${cause instanceof Error ? cause.message : String(cause)}`, "error");
    }
  };

  const resolveWorkbenchTarget = (raw: string) =>
    normalizeTarget(raw, workspace?.repoPath || currentProject?.repoPath, workspace?.outputRoot);

  const handleOpenWorkbenchFile = (rawPath: string) => {
    if (!selectedProjectId) return;
    const norm = resolveWorkbenchTarget(rawPath);
    if (!norm) return;
    if (norm.startsWith("outputs/")) {
      const existing = workspace?.artifacts.find((a) => a.path === norm);
      const name = norm.split("/").pop() || norm;
      const dot = name.lastIndexOf(".");
      setSelectedArtifact(
        existing ?? {
          id: `link:${norm}`,
          name,
          path: norm,
          category: norm.split("/")[1] || "outputs",
          extension: dot >= 0 ? name.slice(dot).toLowerCase() : "",
          size: 0,
          updatedAt: Date.now(),
        },
      );
      setDrawerTab("artifacts");
    }
  };

  const pendingReviewsCount = workspace?.pendingReviewCount ?? 0;
  const runningJobsCount = useMemo(
    () => (jobsQuery.data ?? []).filter((j) => j.status === "running" || j.status === "queued").length,
    [jobsQuery.data],
  );
  const activeCategory =
    AI4NET_CATEGORIES.find((c) => c.id === activeCategoryId) ?? AI4NET_CATEGORIES[0];
  const toggleDrawer = (tab: Ai4NetDrawerTab) =>
    setDrawerTab((cur) => (cur === tab ? null : tab));

  const renderComposer = (compact: boolean) => (
    <div className="w-full">
      {!compact && (
        <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
          {activeCategory.chips.map((chip) => {
            const Icon = chip.icon;
            const selected = selectedChipId === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                title={chip.description}
                onClick={() => {
                  setSelectedChipId(chip.id);
                  setPromptInput(chip.prompt);
                  requestAnimationFrame(() => draftRef.current?.focus());
                }}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${
                  selected
                    ? "border-primary bg-primary-subtle text-primary"
                    : "border-border-variant bg-background text-text hover:border-border-strong"
                }`}
              >
                <Icon size={13} aria-hidden="true" className={selected ? "text-primary" : "text-subtext"} />
                <span>{chip.label}</span>
              </button>
            );
          })}
        </div>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void handleSendPrompt();
        }}
        className="@container research-home-composer !m-0 !max-w-none !w-full"
      >
        <div className="composer-box research-start-composer relative rounded-2xl border border-border-variant bg-background px-4 pt-3.5 pb-2.5">
          {matchedSkills.length > 0 && (
            <SkillMenu
              skills={matchedSkills}
              activeIndex={selectedSkillIndex}
              onPick={pickCommand}
              onHover={setActiveSkillIdx}
            />
          )}
          <textarea
            ref={draftRef}
            value={promptInput}
            disabled={sending}
            onChange={(e) => {
              setPromptInput(e.target.value);
              setCursor(e.target.selectionStart);
              setMenuDismissed(false);
            }}
            onSelect={(e) => setCursor(e.currentTarget.selectionStart)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (matchedSkills.length) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  setActiveSkillIdx(
                    (selectedSkillIndex + (e.key === "ArrowDown" ? 1 : -1) + matchedSkills.length) %
                      matchedSkills.length,
                  );
                  return;
                }
                if (e.key === "Enter" || e.key === "Tab") {
                  e.preventDefault();
                  pickCommand(matchedSkills[selectedSkillIndex]);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setMenuDismissed(true);
                  return;
                }
              }
              if (e.key === "Backspace" && slashCtx) {
                const removed = removeSlashCommand(promptInput, slashCtx);
                if (removed) {
                  e.preventDefault();
                  setPromptInput(removed.text);
                  setCursor(removed.cursor);
                  return;
                }
              }
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (!sending && !sessionBusy && promptInput.trim()) {
                  void handleSendPrompt();
                }
              }
            }}
            placeholder={
              compact
                ? "继续描述拓扑、拥塞控制参数、Multi-QP 诊断或 RSI 知识蒸馏指令（输入 / 调用技能）"
                : "欢迎使用智算网络 AI 科研工作台（SimAI/ns-3 · CCL / CC / LB / RSI），请输入科研需求…"
            }
            className={`block w-full resize-none border-0 bg-transparent p-0 text-sm text-text focus:border-0 focus:outline-none ${
              compact ? "min-h-14" : "min-h-24 text-base"
            }`}
          />

          <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-border-variant/60 pt-2">
            <button
              type="button"
              onClick={() => toggleDrawer("experiment")}
              className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg border border-border-variant bg-surface px-2.5 text-xs font-medium text-text hover:border-primary"
            >
              <Network size={13} className="text-primary" aria-hidden="true" />
              <span>orx-ai4net · {toolsQuery.data?.length ?? 15} 工具</span>
            </button>

            <div className="min-w-0 flex-1" />

            <ModelPicker
              value={selection}
              onSelect={(preferredAgent) => saveSelection.mutate({ preferredAgent })}
              permissionChoices={withAutoReviewer(
                harness?.options.permissionModes ?? [],
                harness,
                uiState?.opencodeReviewModel,
                selection?.model,
              )}
              defaultPermissionId={harness?.options.defaultPermissionMode}
              onSelectPermission={(permissionMode) => {
                if (selection) saveSelection.mutate({ preferredAgent: { ...selection, permissionMode } });
              }}
              reasoningChoices={reasoning.choices}
              defaultReasoningId={reasoning.defaultId}
              onSelectReasoning={(reasoningLevel) => {
                if (selection) saveSelection.mutate({ preferredAgent: { ...selection, reasoningLevel } });
              }}
              autonomy={uiState?.preferredAutonomy ?? undefined}
              onSelectAutonomy={(preferredAutonomy) => saveSelection.mutate({ preferredAutonomy })}
            />

            {sessionBusy && sessionId ? (
              <IconButton
                type="button"
                variant="default"
                title="停止当前执行"
                aria-label="停止当前执行"
                onClick={() => void interruptChat(sessionId)}
              >
                <Square size={14} />
              </IconButton>
            ) : (
              <IconButton
                type="submit"
                variant="primary"
                className="send-btn"
                title="发送指令"
                aria-label="发送指令"
                disabled={sending || !promptInput.trim()}
              >
                {sending ? <Spinner /> : <CornerDownLeft size={16} />}
              </IconButton>
            )}
          </div>
        </div>
      </form>

      {/* Context bar below composer */}
      <div className="mt-2 flex flex-wrap items-center gap-2 px-1">
        <ProjectSelector
          projects={researchProjects}
          activity={activityQuery.data ?? []}
          projectId={selectedProjectId}
          creating={creatingProject}
          onSelect={(id) => {
            setSelectedProjectId(id);
            setActiveSessionOverride(null);
          }}
          onNewProject={() => void createDedicatedProject()}
        />
        <span className="h-3.5 w-px bg-border-variant" aria-hidden="true" />
        <button
          type="button"
          onClick={() => toggleDrawer("env")}
          className={`inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs transition-colors ${
            envQuery.data?.sidecar?.ok
              ? "text-emerald-400 hover:bg-surface"
              : "text-amber-400 hover:bg-surface"
          }`}
        >
          <Cpu size={13} aria-hidden="true" />
          <span>
            {envQuery.data?.sidecar?.ok
              ? "SimAI / ns-3 侧车在线 · 5 CC + 开源求解器就绪"
              : "检查 SimAI / ns-3 仿真引擎状态"}
          </span>
        </button>

        {pendingReviewsCount > 0 && (
          <>
            <span className="h-3.5 w-px bg-border-variant" aria-hidden="true" />
            <button
              type="button"
              onClick={() => setDrawerTab("reviews")}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-accent-amber-subtle px-2.5 text-xs font-medium text-accent-amber"
            >
              <ShieldCheck size={12} aria-hidden="true" />
              <span>待审核知识卡 ({pendingReviewsCount})</span>
            </button>
          </>
        )}
      </div>
    </div>
  );

  return (
    <PlatformFrame projectId={selectedProjectId || undefined}>
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-canvas">
        {/* Top Bar */}
        <header
          className={`flex h-16 shrink-0 items-center justify-between gap-4 bg-canvas px-4 sm:px-6 ${
            hasConversation ? "border-b border-border-variant" : ""
          }`}
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border border-border-variant bg-background px-3 py-1 text-xs font-medium text-text">
              <Network size={14} className="text-primary" aria-hidden="true" />
              <span>智算网络 AI 科研工作台</span>
              <Link
                to="/disciplines"
                title="退出应用，返回学科广场"
                aria-label="退出应用，返回学科广场"
                className="inline-flex h-4 w-4 items-center justify-center rounded-full text-muted no-underline transition-colors hover:bg-surface hover:text-text"
              >
                <X size={12} aria-hidden="true" />
              </Link>
            </span>

            {hasConversation && selectedProjectId && (
              <Button
                size="small"
                variant="default"
                className="shrink-0 whitespace-nowrap"
                disabled={sending}
                onClick={() => void handleNewTask()}
              >
                <Plus size={12} />
                新建任务
              </Button>
            )}
          </div>

          <nav aria-label="工作区工具" className="flex shrink-0 items-center justify-end gap-2">
            {(
              [
                {
                  id: "experiment" as const,
                  label: "实验配置",
                  Icon: Activity,
                  badge: runningJobsCount > 0 ? runningJobsCount : undefined,
                  live: runningJobsCount > 0,
                },
                {
                  id: "reviews" as const,
                  label: "知识卡审核",
                  Icon: ShieldCheck,
                  badge: pendingReviewsCount > 0 ? pendingReviewsCount : undefined,
                  warn: pendingReviewsCount > 0,
                },
                {
                  id: "artifacts" as const,
                  label: "遥测与产物",
                  Icon: Package,
                  badge: workspace?.artifacts.length ? workspace.artifacts.length : undefined,
                },
                {
                  id: "env" as const,
                  label: "仿真引擎",
                  Icon: Cpu,
                },
              ]
            ).map(({ id, label, Icon, live, warn }) => (
              <IconButton
                key={id}
                type="button"
                active={drawerTab === id}
                className="relative text-text [&.active]:text-text"
                title={label}
                aria-label={label}
                aria-pressed={drawerTab === id}
                onClick={() => toggleDrawer(id)}
              >
                <Icon size={15} aria-hidden="true" />
                {(live || warn) && (
                  <span
                    aria-hidden="true"
                    className={`absolute top-1 end-1 h-1.5 w-1.5 rounded-full ${
                      live ? "bg-primary" : "bg-accent-amber"
                    }`}
                  />
                )}
              </IconButton>
            ))}

            {sessionId && selectedProjectId && (
              <Link
                to="/projects/$projectId/tasks/$sessionId"
                params={{ projectId: selectedProjectId, sessionId }}
                title="在通用工作区打开完整会话"
                className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-border-variant bg-background px-2 text-xs text-subtext no-underline transition-colors hover:border-primary hover:text-primary"
              >
                <span>完整会话</span>
                <ArrowUpRight size={13} aria-hidden="true" />
              </Link>
            )}
          </nav>
        </header>

        {/* Main Workspace Split */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {!hasConversation ? (
              <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8">
                <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
                  {/* Hero Intro Banner */}
                  <div className="flex flex-col gap-4 rounded-2xl border border-border-variant bg-surface/50 p-5 sm:flex-row sm:items-center">
                    <img
                      src={ai4netCover}
                      alt="智算网络 AI 科研工作台"
                      className="h-24 w-40 shrink-0 rounded-xl border border-border-variant object-cover"
                    />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <h1 className="m-0 text-lg font-semibold text-text">智算网络 AI 科研工作台</h1>
                        <span className="rounded-full bg-primary-subtle px-2.5 py-0.5 text-xs font-medium text-primary">
                          SimAI / ns-3 · 全开源求解器
                        </span>
                      </div>
                      <p className="m-0 text-xs leading-relaxed text-subtext">
                        覆盖集合通信合成（RSICCL 2D-DAG + LP 理论下界 + HiGHS/CP-SAT/Z3）、5 种 RDMA 拥塞控制协议与 5 维遥测（DCQCN/HPCC/TIMELY/DCTCP/HPCC-PINT）、ECMP 极化与 Multi-QP 负载均衡诊断，以及带 SHA-256 锁的 RSI 知识自进化闭环。
                      </p>
                    </div>
                  </div>

                  {/* Category tabs */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {AI4NET_CATEGORIES.map((cat) => {
                      const active = cat.id === activeCategoryId;
                      return (
                        <button
                          key={cat.id}
                          type="button"
                          onClick={() => {
                            setActiveCategoryId(cat.id);
                            setSelectedChipId(null);
                          }}
                          className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                            active
                              ? "bg-primary text-background"
                              : "bg-surface text-subtext hover:text-text"
                          }`}
                        >
                          {cat.label}
                        </button>
                      );
                    })}
                  </div>

                  {renderComposer(false)}
                </div>
              </div>
            ) : (
              <>
                <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                  <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
                    <ChatImageScope projectId={selectedProjectId} sessionId={sessionId}>
                      {visibleMessages.map((message, idx) => {
                        const isTail = idx === visibleMessages.length - 1;
                        return (
                          <Message
                            key={message.id}
                            message={message}
                            activePermissionId={activePermissionId}
                            pendingTailToolId={
                              pendingTailTool?.messageId === message.id
                                ? pendingTailTool.toolId
                                : null
                            }
                            busy={sessionBusy && isTail}
                            predictTextTail={sessionBusy && isTail && message.role === "assistant"}
                            onOpenFile={handleOpenWorkbenchFile}
                            onRespond={(answer) => {
                              if (sessionId) void respondChat(sessionId, answer);
                            }}
                            forkDisabled
                            branchDisabled
                            onFork={() => {}}
                            onSelectFork={() => {}}
                          />
                        );
                      })}
                    </ChatImageScope>
                    <div ref={transcriptEndRef} />
                  </div>
                </div>
                <div className="shrink-0 border-t border-border-variant bg-canvas px-6 py-3">
                  <div className="mx-auto w-full max-w-3xl">{renderComposer(true)}</div>
                </div>
              </>
            )}
          </main>

          {drawerTab && (
            <Ai4NetDrawer
              tab={drawerTab}
              onChangeTab={setDrawerTab}
              onClose={() => setDrawerTab(null)}
              projectId={selectedProjectId}
              workspace={workspace}
              env={envQuery.data}
              jobs={jobsQuery.data ?? []}
              selectedArtifact={selectedArtifact}
              onSelectArtifact={setSelectedArtifact}
              onRunQuickExperiment={handleRunQuickExperiment}
              onCancelJob={handleCancelJob}
              runningToolName={runningToolName}
            />
          )}
        </div>
      </div>
    </PlatformFrame>
  );
}
