import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  CornerDownLeft,
  Cpu,
  FileText,
  FileUp,
  FlaskConical,
  FolderOpen,
  FolderUp,
  HardDrive,
  Laptop,
  Package,
  Plus,
  ShieldAlert,
  Square,
  X,
} from "lucide-react";
import {
  absoluteFileUrl,
  addAuthorizedRoot,
  artifactUrl,
  createProject,
  getAbsoluteFile,
  getArtifactFileText,
  getChatSession,
  getCloudLocalNodes,
  getLocalServiceManifest,
  getProjectFile,
  interruptChat,
  isQuickChatProject,
  listProjects,
  pickProjectFolder,
  projectFileUrl,
  reasoningFor,
  removeAuthorizedRoot,
  rescanLocalService,
  respondChat,
  sendChatMessage,
  setLocalDatabaseDir,
  setLocalSoftwarePath,
  updateUiState,
  withAutoReviewer,
  type ArtifactEntry,
  type ChatMessage,
  type Project,
  type ProjectActivity,
  type SkillInfo,
} from "../api";
import {
  archiveMetabolomicsSummary,
  cancelMetabolomicsJob,
  dispatchMetabolomicsSession,
  enqueueMetabolomicsJob,
  getMetabolomicsEnvironment,
  getMetabolomicsWorkspace,
  listMetabolomicsJobs,
  listMetabolomicsTools,
  metabolomicsArtifactFileUrl,
  mountMetabolomicsDataset,
  previewMetabolomicsArtifact,
  runMetabolomicsTool,
  scanMetabolomicsDirectory,
  unmountMetabolomicsDataset,
  type MetabolomicsArtifactItem,
  type MetabolomicsArtifactPreview,
  type MetabolomicsScanResult,
} from "../api/metabolomics";
import { appHref } from "../appBasePath";
import { useFloatingMenuPosition } from "../useFloatingMenuPosition";
import { ChatImageScope } from "../components/Md";
import { chatImageTargets, isWindowsDrivePath, type ImageCandidate } from "../markdownTarget";
import { ModelPicker, defaultSelection, usePopover } from "../components/ModelPicker";
import { SkillMenu } from "../components/SkillMenu";
import {
  firstPendingPermission,
  Message,
  messageHasVisibleContent,
} from "../components/chat/MessageParts";
import { streamTailTool } from "../chatRendering";
import { Button, IconButton, MenuItem, Spinner, showAlert } from "../components/ui";
import {
  commandsForHarness,
  commandMatchesQuery,
  insertSlashCommand,
  removeSlashCommand,
  slashCommandContext,
} from "../composerCommands";
import type { ComposerAttachment } from "../composerStash";
import {
  droppedMaterials,
  pendingMaterials,
  prepareMaterialAttachments,
  validateMaterialFiles,
} from "../materialUploads";
import { useChatState } from "../queries/chatStore";
import { setScopedQueryData, workspaceKey } from "../queries/client";
import { getArtifactsQuery } from "../queries/files";
import { getUiStateQuery, listProjectActivityQuery } from "../queries/projects";
import { getHarnessesQuery, getSkillsQuery } from "../queries/settings";
import { MetabolomicsDrawer } from "./MetabolomicsDrawer";
import { LocalEngineBanner } from "../components/LocalEngineBanner";
import { useRuntime } from "../RemoteRuntime";
import { useOptionalAuthSession } from "./AuthSession";
import { isCloudHostEnvironment } from "./CloudWorkspace";
import { PlatformFrame } from "./ProductNav";
import {
  METABOLOMICS_CATEGORIES,
  METABOLOMICS_STARTERS,
  type MetabolomicsDrawerTab,
} from "./metabolomicsCatalog";
import { m } from "../paraglide/messages.js";
import { getLocale } from "../paraglide/runtime.js";

function flattenWorkspaceArtifactEntries(entries: ArtifactEntry[] | undefined): MetabolomicsArtifactItem[] {
  if (!entries?.length) return [];
  const items: MetabolomicsArtifactItem[] = [];
  const walk = (nodes: ArtifactEntry[]) => {
    for (const entry of nodes) {
      const cleanPath = entry.path.replaceAll("\\", "/");
      // Bridge directory exposes curated outputs/ to the generic workspace tab;
      // the workbench drawer already renders outputs/ via workspace.artifacts.
      if (entry.isDir) {
        if (cleanPath === "outputs" || cleanPath.startsWith("outputs/")) continue;
        if (entry.children?.length) walk(entry.children);
        continue;
      }
      if (cleanPath.startsWith("outputs/")) continue;
      const dotAt = entry.name.lastIndexOf(".");
      items.push({
        id: `workspace:${cleanPath}`,
        name: entry.name,
        path: `artifacts/${cleanPath}`,
        extension: dotAt >= 0 ? entry.name.slice(dotAt).toLowerCase() : "",
        size: entry.size,
        updatedAt: entry.modifiedAt,
        source: "workspace",
      });
    }
  };
  walk(entries);
  return items.sort((a, b) => b.updatedAt - a.updatedAt || a.path.localeCompare(b.path));
}

function parseDelimitedRows(text: string, delimiter: "," | "\t", maxRowsNeeded: number): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  const input = text.startsWith("\uFEFF") ? text.slice(1) : text;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === "\"") {
        if (input[i + 1] === "\"") {
          field += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === "\"") {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (rows.length >= maxRowsNeeded) return rows;
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

async function previewWorkspaceArtifactFile(
  projectId: string,
  item: MetabolomicsArtifactItem,
  offset: number,
  limit: number,
  signal?: AbortSignal,
): Promise<MetabolomicsArtifactPreview> {
  const clean = item.path.replaceAll("\\", "/");
  const relPath = clean.startsWith("artifacts/") ? clean.slice("artifacts/".length) : clean;
  const lower = relPath.toLowerCase();
  if (/\.(png|jpe?g|webp|svg|gif)$/i.test(lower)) {
    return { kind: "image", path: clean, name: item.name };
  }
  if (item.size > 20 * 1024 * 1024) {
    return { kind: "download", message: m.meta_wb_preview_too_large(), path: clean };
  }
  if (/\.(csv|tsv)$/i.test(lower)) {
    const res = await getArtifactFileText(projectId, relPath, signal);
    if (!res || res.binary) {
      return { kind: "download", message: m.meta_wb_preview_unsupported(), path: clean };
    }
    const delimiter = lower.endsWith(".tsv") ? "\t" : ",";
    const parsed = parseDelimitedRows(res.content, delimiter, 1 + offset + limit + 1);
    const header = parsed[0] ?? [];
    const dataRows = parsed.slice(1);
    const slice = dataRows.slice(offset, offset + limit);
    return {
      kind: "table",
      columns: header.slice(0, 30),
      rows: slice.map((r) => header.slice(0, 30).map((_, idx) => r[idx] ?? "")),
      truncated: header.length > 30 || res.truncated,
      hasMore: dataRows.length > offset + limit,
      offset,
      limit,
    };
  }
  if (/\.(md|markdown|mdx|json|txt|log|py|r|yaml|yml)$/i.test(lower)) {
    const res = await getArtifactFileText(projectId, relPath, signal);
    if (!res || res.binary) {
      return { kind: "download", message: m.meta_wb_preview_unsupported(), path: clean };
    }
    return {
      kind: "text",
      text: res.content,
      truncated: res.truncated,
      format: /\.(md|markdown|mdx)$/i.test(lower) ? "markdown" : "plain",
    };
  }
  return { kind: "download", message: m.meta_wb_preview_unsupported(), path: clean };
}

function normalizeWorkbenchTarget(
  rawTarget: string,
  repoPath?: string,
  outputRoot?: string,
  artifactsDir?: string,
): string | null {
  let target = rawTarget.trim();
  if (!target) return null;
  try {
    target = decodeURIComponent(target.replace(/%(?![0-9a-f]{2})/gi, "%25"));
  } catch {
    return null;
  }
  target = target.replace(/\\/g, "/");
  if (!target || target.includes("\0")) return null;
  const stripPrefix = (value: string, base?: string): string | null => {
    const cleanBase = base?.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!cleanBase) return null;
    if (value.toLowerCase() === cleanBase.toLowerCase()) return "";
    if (value.toLowerCase().startsWith(`${cleanBase.toLowerCase()}/`)) {
      return value.slice(cleanBase.length + 1);
    }
    return null;
  };
  const underOut = stripPrefix(target, outputRoot);
  if (underOut) return underOut.startsWith("outputs/") ? underOut : `outputs/${underOut}`;
  const underRepo = stripPrefix(target, repoPath);
  if (underRepo) return underRepo;
  const underArtifacts = stripPrefix(target, artifactsDir);
  if (underArtifacts) return `artifacts/${underArtifacts}`;
  const expFilesMatch = target.match(/\/\.local\/share\/(?:mobilesci|openresearch)\/files\/experiment\/(.+)$/i)
    ?? target.match(/\/files\/[^/]+\/(.+)$/);
  if (expFilesMatch && !target.startsWith("outputs/")) {
    return `artifacts/${expFilesMatch[1]}`;
  }
  return target.replace(/^\.\//, "");
}

function ProjectSelectorButton({
  projects,
  activity,
  projectId,
  creating,
  canOpenLocalFolder,
  onSelect,
  onNewProject,
  onOpenLocalFolder,
}: {
  projects: Project[];
  activity: ProjectActivity[];
  projectId: string;
  creating: boolean;
  canOpenLocalFolder: boolean;
  onSelect: (id: string) => void;
  onNewProject: () => void;
  onOpenLocalFolder: () => void;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { open, setOpen, ref } = usePopover(triggerRef);
  const menuPosition = useFloatingMenuPosition(open, triggerRef, { preferredWidth: 256, align: "start" });
  const active = projects.find((p) => p.id === projectId);
  const lastActivity = new Map(activity.map((row) => [row.projectId, row.lastActivityAt]));
  const sorted = [...projects].sort(
    (a, b) =>
      Number(b.id === projectId) - Number(a.id === projectId) ||
      Math.max(lastActivity.get(b.id) ?? 0, b.updatedAt) - Math.max(lastActivity.get(a.id) ?? 0, a.updatedAt),
  );

  return (
    <div className="relative w-fit max-w-full">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="metabolomics-context-btn inline-flex h-9 max-w-64 cursor-pointer items-center gap-1.5 rounded-xl px-3 text-xs font-medium text-text transition-colors"
      >
        <FolderOpen size={14} className="shrink-0 text-subtext" aria-hidden="true" />
        <span className="truncate">{active ? active.name : m.meta_wb_proj_auto()}</span>
        <ChevronDown size={12} className="shrink-0 text-muted" aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <div
            ref={ref}
            style={menuPosition ?? { visibility: "hidden" }}
            role="menu"
            aria-label={m.meta_wb_proj_aria()}
            className="fixed z-1000 overflow-y-auto overscroll-contain rounded-xl border border-border bg-background p-1.5 shadow-dropdown"
          >
            <div className="px-2 py-1 text-xs font-medium text-muted">{m.meta_wb_proj_heading()}</div>
            <div className="max-h-56 overflow-y-auto pb-1">
              {sorted.length === 0 ? (
                <div className="px-2 py-2 text-xs text-subtext">{m.meta_wb_proj_empty()}</div>
              ) : (
                sorted.map((project) => (
                  <MenuItem
                    key={project.id}
                    role="menuitemradio"
                    aria-checked={project.id === projectId}
                    size="compact"
                    className="text-xs"
                    onClick={() => {
                      setOpen(false);
                      onSelect(project.id);
                    }}
                  >
                    <span className="truncate">{project.name}</span>
                    {project.id === projectId && <Check size={13} className="shrink-0" />}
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
                {m.meta_wb_proj_new()}
              </span>
            </MenuItem>
            {canOpenLocalFolder && (
              <MenuItem
                role="menuitem"
                size="compact"
                className="text-xs"
                disabled={creating}
                onClick={() => {
                  setOpen(false);
                  onOpenLocalFolder();
                }}
              >
                <span className="flex items-center gap-1.5">
                  <FolderOpen size={13} />
                  {m.meta_wb_proj_open_local()}
                </span>
              </MenuItem>
            )}
          </div>,
          document.body,
        )}
    </div>
  );
}

const METABOLOMICS_PROJECT_STORAGE_KEY = "orx-metabolomics-project-id";

function metabolomicsProjectStorageKey(userId?: string | null): string {
  const trimmed = userId?.trim();
  return trimmed
    ? `${METABOLOMICS_PROJECT_STORAGE_KEY}:${trimmed}`
    : `${METABOLOMICS_PROJECT_STORAGE_KEY}:anonymous`;
}

function readStoredProjectId(userId?: string | null): string {
  try {
    return localStorage.getItem(metabolomicsProjectStorageKey(userId)) ?? "";
  } catch {
    return "";
  }
}

function clearStoredProjectId(userId?: string | null): void {
  try {
    localStorage.removeItem(metabolomicsProjectStorageKey(userId));
    localStorage.removeItem(METABOLOMICS_PROJECT_STORAGE_KEY);
  } catch {
    /* ignore */
  }
}

export function MetabolomicsWorkbench() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const runtime = useRuntime();
  const auth = useOptionalAuthSession();
  const activeUserId = auth?.user?.id ?? null;
  const isCloudHost = isCloudHostEnvironment(auth?.accountUrl, runtime.version);
  const isDesktopLocal = !isCloudHost && runtime.kind === "local";
  const routeSearch = useSearch({ from: "/apps/metabolomics" });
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
  const [selectedProjectId, setSelectedProjectId] = useState<string>(() => {
    if (explicitUrlProjectId) return explicitUrlProjectId;
    return readStoredProjectId(activeUserId);
  });
  const [activeSessionOverride, setActiveSessionOverride] = useState<string | null>(null);
  const lastExplicitSessionRef = useRef<string>(explicitUrlSessionId);
  useEffect(() => {
    if (explicitUrlSessionId !== lastExplicitSessionRef.current) {
      lastExplicitSessionRef.current = explicitUrlSessionId;
      setActiveSessionOverride(null);
    }
  }, [explicitUrlSessionId]);
  const prevProjectForSessionRef = useRef<string>(selectedProjectId);
  useEffect(() => {
    if (selectedProjectId !== prevProjectForSessionRef.current) {
      const switchedFromOther = Boolean(prevProjectForSessionRef.current);
      prevProjectForSessionRef.current = selectedProjectId;
      if (switchedFromOther) {
        setActiveSessionOverride("");
      }
    }
  }, [selectedProjectId]);
  const prevUserIdRef = useRef<string | null>(activeUserId);
  const [activeCategoryId, setActiveCategoryId] = useState<string>(METABOLOMICS_CATEGORIES[0].id);
  const [selectedChipId, setSelectedChipId] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<MetabolomicsDrawerTab | null>(null);
  const [workspaceWide, setWorkspaceWide] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1448 : true,
  );
  useEffect(() => {
    const onResize = () => setWorkspaceWide(window.innerWidth >= 1448);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const [creatingProject, setCreatingProject] = useState(false);
  const [archivingSummary, setArchivingSummary] = useState(false);
  const [archiveFeedback, setArchiveFeedback] = useState<{
    ok: boolean;
    title?: string;
    message: string;
    archivedAt?: string;
  } | null>(null);
  const [externalArtifact, setExternalArtifact] = useState<{
    name: string;
    path: string;
    rawUrl: string;
    kind: "image" | "markdown" | "text" | "pdf" | "download";
    text?: string;
    loading?: boolean;
    error?: string;
  } | null>(null);

  const projectsQuery = useQuery({
    queryKey: workspaceKey("listProjects"),
    queryFn: ({ signal }) => listProjects(signal),
    staleTime: 15_000,
  });
  const activityQuery = useQuery(listProjectActivityQuery());

  const researchProjects = useMemo(
    () => (projectsQuery.data ?? []).filter((p) => !isQuickChatProject(p)),
    [projectsQuery.data],
  );
  const metabolomicsProjects = useMemo(
    () => researchProjects.filter((p) => Boolean(p.hasMetabolomicsWorkspace)),
    [researchProjects],
  );

  const selectedProjectIsMetabolomics = Boolean(
    selectedProjectId && metabolomicsProjects.some((p) => p.id === selectedProjectId),
  );
  const canQueryWorkspace = Boolean(
    selectedProjectId &&
      (selectedProjectIsMetabolomics ||
        (Boolean(explicitUrlProjectId) && selectedProjectId === explicitUrlProjectId) ||
        projectsQuery.isError),
  );

  useEffect(() => {
    if (prevUserIdRef.current === activeUserId) return;
    prevUserIdRef.current = activeUserId;
    if (explicitUrlProjectId) {
      setSelectedProjectId(explicitUrlProjectId);
    } else {
      setSelectedProjectId(readStoredProjectId(activeUserId));
    }
    void qc.invalidateQueries({ queryKey: workspaceKey("listProjects") });
  }, [activeUserId, explicitUrlProjectId, qc]);

  useEffect(() => {
    if (!projectsQuery.isSuccess) return;
    if (explicitUrlProjectId) {
      if (
        researchProjects.some((p) => p.id === explicitUrlProjectId) &&
        selectedProjectId !== explicitUrlProjectId
      ) {
        setSelectedProjectId(explicitUrlProjectId);
      }
      return;
    }
    if (!metabolomicsProjects.length) {
      if (selectedProjectId) {
        setSelectedProjectId("");
      }
      clearStoredProjectId(activeUserId);
      return;
    }
    if (!selectedProjectId || !metabolomicsProjects.some((p) => p.id === selectedProjectId)) {
      setSelectedProjectId(metabolomicsProjects[0].id);
    }
  }, [
    activeUserId,
    explicitUrlProjectId,
    metabolomicsProjects,
    projectsQuery.isSuccess,
    researchProjects,
    selectedProjectId,
  ]);

  useEffect(() => {
    if (!selectedProjectId) {
      clearStoredProjectId(activeUserId);
      return;
    }
    if (!projectsQuery.isSuccess || !selectedProjectIsMetabolomics) return;
    try {
      localStorage.setItem(metabolomicsProjectStorageKey(activeUserId), selectedProjectId);
      localStorage.removeItem(METABOLOMICS_PROJECT_STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }, [activeUserId, projectsQuery.isSuccess, selectedProjectId, selectedProjectIsMetabolomics]);

  const envQuery = useQuery({
    queryKey: ["metabolomics", "environment"],
    queryFn: ({ signal }) => getMetabolomicsEnvironment(signal),
    staleTime: 60_000,
  });

  const toolsQuery = useQuery({
    queryKey: ["metabolomics", "tools"],
    queryFn: ({ signal }) => listMetabolomicsTools(signal),
    staleTime: 120_000,
  });

  const workspaceQuery = useQuery({
    queryKey: workspaceKey("metabolomicsWorkspace", selectedProjectId),
    queryFn: ({ signal }) => getMetabolomicsWorkspace(selectedProjectId, signal),
    enabled: canQueryWorkspace,
    refetchIntervalInBackground: false,
    refetchInterval: (query) => {
      const hasActive = query.state.data?.activeJobs?.some(
        (j) => j.status === "running" || j.status === "queued",
      );
      return hasActive ? 15_000 : 12_000;
    },
  });

  const projectArtifactsQuery = useQuery({
    ...getArtifactsQuery(selectedProjectId),
    enabled: canQueryWorkspace,
  });

  const workspaceArtifacts = useMemo(
    () => flattenWorkspaceArtifactEntries(projectArtifactsQuery.data?.entries),
    [projectArtifactsQuery.data?.entries],
  );

  const localManifestQuery = useQuery({
    queryKey: ["local-service-manifest"],
    queryFn: ({ signal }) => getLocalServiceManifest(signal),
    enabled: isDesktopLocal,
    staleTime: 15_000,
  });

  const jobsQuery = useQuery({
    queryKey: workspaceKey("metabolomicsJobs", selectedProjectId),
    queryFn: ({ signal }) => listMetabolomicsJobs(selectedProjectId, signal),
    enabled: canQueryWorkspace && isDesktopLocal,
    refetchIntervalInBackground: false,
    refetchInterval: (query) => {
      const hasActive = query.state.data?.some(
        (j) => j.status === "running" || j.status === "queued",
      );
      return hasActive ? 6_000 : 15_000;
    },
  });

  const cloudNodesQuery = useQuery({
    queryKey: ["cloud-local-nodes", auth?.accountUrl ?? ""],
    queryFn: ({ signal }) => getCloudLocalNodes(auth?.accountUrl ?? "", signal),
    enabled: isCloudHost && Boolean(auth?.user),
    refetchInterval: 30_000,
  });

  const workspace = workspaceQuery.data;
  const sessionId =
    activeSessionOverride !== null
      ? activeSessionOverride || workspace?.sessionId || null
      : explicitUrlSessionId || workspace?.sessionId || null;
  const workspaceErrorMessage = workspaceQuery.isError
    ? workspaceQuery.error instanceof Error
      ? workspaceQuery.error.message
      : String(workspaceQuery.error)
    : null;
  const workspaceAuthBlocked = Boolean(
    workspaceErrorMessage &&
      (!auth?.user || /403|\u65e0\u6743\u8bbf\u95ee|\u8bf7\u5148\u767b\u5f55|\u672a\u767b\u5f55|\u5df2\u5931\u6548|\u5df2\u8fc7\u671f|\u5df2\u64a4\u9500|unauthorized|forbidden|sign in|login|expired|revoked/i.test(workspaceErrorMessage)),
  );
  const blockedByOtherOwnerOrEnv = Boolean(
    workspaceAuthBlocked &&
      isDesktopLocal &&
      auth?.user &&
      localManifestQuery.data?.accountConnected,
  );
  const currentProject = useMemo(
    () => researchProjects.find((p) => p.id === selectedProjectId),
    [researchProjects, selectedProjectId],
  );
  const selectorProjects = useMemo(() => {
    if (
      explicitUrlProjectId &&
      currentProject &&
      currentProject.id === explicitUrlProjectId &&
      !metabolomicsProjects.some((p) => p.id === currentProject.id)
    ) {
      return [currentProject, ...metabolomicsProjects];
    }
    return metabolomicsProjects;
  }, [currentProject, explicitUrlProjectId, metabolomicsProjects]);
  const [chatState, , messagesQuery] = useChatState(selectedProjectId || "__none__", sessionId);
  const sessionQuery = useQuery({
    queryKey: workspaceKey("metabolomicsSession", sessionId ?? ""),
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
    () => messages.filter((message) => messageHasVisibleContent(message, activePermissionId)),
    [messages, activePermissionId],
  );
  const sessionBusy = Boolean(
    sessionId && (chatState.busySessions.has(sessionId) || sessionQuery.data?.busy),
  );
  const pendingTailTool = useMemo(() => (sessionBusy ? streamTailTool(messages) : null), [sessionBusy, messages]);
  const hasConversation = messages.length > 0 || sessionBusy;
  const projectsErrorMessage = projectsQuery.isError
    ? projectsQuery.error instanceof Error
      ? projectsQuery.error.message
      : String(projectsQuery.error)
    : null;
  const historyErrorMessage =
    sessionId && messagesQuery.isError && !hasConversation
      ? messagesQuery.error instanceof Error
        ? messagesQuery.error.message
        : String(messagesQuery.error)
      : null;
  const historyLoading = Boolean(
    selectedProjectId &&
      !hasConversation &&
      !workspaceErrorMessage &&
      !historyErrorMessage &&
      (workspaceQuery.isPending || (sessionId && messagesQuery.isPending)),
  );

  // 复刻主对话页的 ModelPicker 与 `/` 技能命令补全。
  const { data: harnesses = [] } = useQuery(getHarnessesQuery());
  const uiOptions = getUiStateQuery();
  const { data: uiState } = useQuery(uiOptions);
  const selection = defaultSelection(harnesses, uiState?.preferredAgent ?? null);
  const harness = harnesses.find((item) => item.id === selection?.harness);
  const { data: skills = [] } = useQuery(getSkillsQuery(selection?.harness, selectedProjectId || undefined));
  const reasoning = reasoningFor(harness, selection?.model);
  const saveSelection = useMutation({
    mutationFn: updateUiState,
    onSuccess: (state) => setScopedQueryData(uiOptions.queryKey, state),
    onError: (err) => showAlert(err instanceof Error ? err.message : String(err), "error"),
  });

  const [promptInput, setPromptInput] = useState("");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const [cursor, setCursor] = useState(0);
  const [activeSkillIdx, setActiveSkillIdx] = useState(0);
  const [menuDismissed, setMenuDismissed] = useState(false);
  const [modelRequest, setModelRequest] = useState(0);

  const [mountPath, setMountPath] = useState("");
  const [mountLabel, setMountLabel] = useState("");
  const [scanning, setScanning] = useState(false);
  const [scanPreview, setScanPreview] = useState<MetabolomicsScanResult | null>(null);
  const [toolBusy, setToolBusy] = useState(false);
  const [selectedTool, setSelectedTool] = useState("prepare_sample_metadata");
  const [toolArgsText, setToolArgsText] = useState(
    JSON.stringify({ input_dir: "", description: "", output_dir: "outputs/metadata" }, null, 2),
  );
  const [toolOutput, setToolOutput] = useState("");
  const [selectedArtifact, setSelectedArtifact] = useState<MetabolomicsArtifactItem | null>(null);
  const [previewOffset, setPreviewOffset] = useState(0);

  const draftRef = useRef<HTMLTextAreaElement>(null);
  const filePickerRef = useRef<HTMLInputElement>(null);
  const folderPickerRef = useRef<HTMLInputElement>(null);
  const transcriptEndRef = useRef<HTMLDivElement>(null);
  const currentAttachments = useRef(attachments);
  currentAttachments.current = attachments;

  useEffect(() => {
    if (hasConversation) {
      transcriptEndRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
    }
  }, [messages.length, sessionBusy, hasConversation]);

  const artifactPreviewQuery = useQuery({
    queryKey: workspaceKey("metabolomicsPreview", selectedProjectId, selectedArtifact?.path ?? "", String(previewOffset)),
    queryFn: ({ signal }) => {
      const target = selectedArtifact!;
      if (target.source === "workspace" || target.path.replaceAll("\\", "/").startsWith("artifacts/")) {
        return previewWorkspaceArtifactFile(selectedProjectId, target, previewOffset, 50, signal);
      }
      return previewMetabolomicsArtifact(selectedProjectId, target.path, previewOffset, 50, signal);
    },
    enabled: Boolean(selectedProjectId && selectedArtifact && drawerTab === "artifacts"),
  });

  const slash = slashCommandContext(promptInput, cursor);
  const commands = commandsForHarness(skills, harness?.options.planActivation).filter(
    (item) => item.source !== "command" || ["model", "new", "plan", "goal"].includes(item.name),
  );
  const matchedSkills =
    !menuDismissed && slash && slash.end === cursor
      ? commands.filter((item) => commandMatchesQuery(item, slash.query))
      : [];
  const selectedSkillIndex = Math.min(activeSkillIdx, Math.max(0, matchedSkills.length - 1));
  useEffect(() => setActiveSkillIdx(0), [slash?.query]);

  function pickCommand(skill: SkillInfo) {
    if (!slash) return;
    const next =
      skill.source === "command" && (skill.name === "model" || skill.name === "new")
        ? removeSlashCommand(promptInput, slash)
        : insertSlashCommand(promptInput, slash, skill.name.replace(/@u$/, "^").replace(/@p$/, "~"));
    setPromptInput(skill.source === "command" && skill.name === "new" ? "" : next.text);
    if (skill.source === "command" && skill.name === "model") setModelRequest((v) => v + 1);
    setMenuDismissed(true);
    setCursor(next.cursor);
    requestAnimationFrame(() => {
      draftRef.current?.focus();
      draftRef.current?.setSelectionRange(next.cursor, next.cursor);
    });
  }

  function addEntries(selected: ComposerAttachment[]) {
    validateMaterialFiles(
      selected.map((file) => ({ name: file.name || "file", size: file.size })),
      currentAttachments.current,
    );
    setAttachments([...currentAttachments.current, ...selected]);
  }

  function addFiles(files: FileList | null) {
    if (!files) return;
    try {
      addEntries(pendingMaterials(Array.from(files)));
    } catch (cause) {
      showAlert(cause instanceof Error ? cause.message : String(cause), "error");
    } finally {
      if (filePickerRef.current) filePickerRef.current.value = "";
    }
  }

  const refreshWorkspace = () => {
    if (!selectedProjectId) return;
    void qc.invalidateQueries({ queryKey: workspaceKey("metabolomicsWorkspace", selectedProjectId) });
    void qc.invalidateQueries({ queryKey: getArtifactsQuery(selectedProjectId).queryKey });
    if (sessionId) {
      void qc.invalidateQueries({ queryKey: workspaceKey("metabolomicsSession", sessionId) });
    }
  };

  const createDedicatedProject = async (customName?: string): Promise<string | null> => {
    setCreatingProject(true);
    try {
      const stamp = Date.now().toString(36);
      const created = await createProject({
        name: customName?.trim() || m.meta_wb_default_proj_name({ date: new Date().toISOString().slice(0, 10) }),
        path: `~/MobileSci/metabolomics-${stamp}`,
        creationMode: "blank",
        createFolder: true,
        initializeGit: true,
        metabolomicsWorkspace: true,
      });
      await qc.invalidateQueries({ queryKey: workspaceKey("listProjects") });
      setSelectedProjectId(created.project.id);
      return created.project.id;
    } catch (cause) {
      showAlert(m.meta_wb_err_create_proj({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
      return null;
    } finally {
      setCreatingProject(false);
    }
  };

  const openLocalFolderProject = async (): Promise<string | null> => {
    setCreatingProject(true);
    try {
      const picked = await pickProjectFolder();
      if (!picked) return null;
      const normalizedPicked = picked.replace(/[\\/]+$/, "");
      const folderName = normalizedPicked.split(/[\\/]/).pop() || m.meta_wb_default_folder_name();
      const asciiSlug = folderName
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32);
      const stamp = Date.now().toString(36);
      const workspaceSlug = asciiSlug ? `meta-${asciiSlug}-${stamp}` : `meta-${stamp}`;
      const created = await createProject({
        name: folderName,
        path: `~/MobileSci/${workspaceSlug}`,
        creationMode: "blank",
        createFolder: true,
        requireNewFolder: true,
        initializeGit: true,
        metabolomicsWorkspace: true,
      });
      const targetProjectId = created.project.id;
      await mountMetabolomicsDataset(targetProjectId, picked, folderName);
      await qc.invalidateQueries({ queryKey: workspaceKey("listProjects") });
      await qc.invalidateQueries({ queryKey: workspaceKey("metabolomicsWorkspace", targetProjectId) });
      setSelectedProjectId(targetProjectId);
      showAlert(m.meta_wb_ok_open_local({ name: folderName }), "success");
      return targetProjectId;
    } catch (cause) {
      showAlert(m.meta_wb_err_open_local({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
      return null;
    } finally {
      setCreatingProject(false);
    }
  };

  const handleNewTask = async () => {
    if (!selectedProjectId || sending) return;
    setSending(true);
    try {
      await dispatchMetabolomicsSession(selectedProjectId, {
        forceNew: true,
        harness: selection?.harness,
        model: selection?.model ?? undefined,
      });
      setActiveSessionOverride("");
      setPromptInput("");
      setAttachments([]);
      setSelectedChipId(null);
      refreshWorkspace();
    } catch (cause) {
      showAlert(m.meta_wb_err_new_task({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    } finally {
      setSending(false);
    }
  };

  const handleSendPrompt = async (textOverride?: string) => {
    const raw = (textOverride ?? promptInput).trim();
    const pendingFiles = textOverride ? [] : attachments;
    if ((!raw && pendingFiles.length === 0) || sending) return;
    setSending(true);
    try {
      let projectId = selectedProjectId;
      if (!projectId) {
        const createdId = await createDedicatedProject();
        if (!createdId) return;
        projectId = createdId;
      }
      const userPrompt = raw || m.meta_wb_default_upload_prompt();

      if (pendingFiles.length > 0) {
        const ensured = await dispatchMetabolomicsSession(projectId, {
          harness: selection?.harness,
          model: selection?.model ?? undefined,
        });
        const uploaded = await prepareMaterialAttachments(projectId, pendingFiles);
        const wrapped = m.meta_wb_wrapped_prompt({ projectId, prompt: userPrompt });
        await sendChatMessage(
          ensured.session.id,
          wrapped,
          {
            model: selection?.model,
            permissionMode: selection?.permissionMode,
            reasoningLevel: selection?.reasoningLevel,
          },
          uploaded,
        );
        if (!textOverride) {
          setPromptInput("");
          setAttachments([]);
        }
        void qc.invalidateQueries({ queryKey: workspaceKey("getChatMessages", ensured.session.id) });
      } else {
        const result = await dispatchMetabolomicsSession(projectId, {
          harness: selection?.harness,
          model: selection?.model ?? undefined,
          prompt: userPrompt,
        });
        if (result.dispatchError) {
          showAlert(m.meta_wb_err_dispatch({ msg: result.dispatchError }), "error");
        } else if (!textOverride) {
          setPromptInput("");
        }
        void qc.invalidateQueries({ queryKey: workspaceKey("getChatMessages", result.session.id) });
      }
      refreshWorkspace();
    } catch (cause) {
      showAlert(m.meta_wb_err_start_engine({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    } finally {
      setSending(false);
    }
  };

  const handleScan = async () => {
    const trimmed = mountPath.trim();
    if (!trimmed) return;
    setScanning(true);
    try {
      const res = await scanMetabolomicsDirectory(trimmed, selectedProjectId || undefined);
      setScanPreview(res);
    } catch (cause) {
      showAlert(m.meta_wb_err_scan({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    } finally {
      setScanning(false);
    }
  };

  const handlePickMountFolder = async () => {
    try {
      const picked = await pickProjectFolder();
      if (!picked) return;
      setMountPath(picked);
      if (!mountLabel.trim()) {
        const folderName = picked.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
        if (folderName) setMountLabel(folderName);
      }
      setScanning(true);
      try {
        const res = await scanMetabolomicsDirectory(picked, selectedProjectId || undefined);
        setScanPreview(res);
      } finally {
        setScanning(false);
      }
    } catch (cause) {
      showAlert(m.meta_wb_err_pick_data({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    }
  };

  const handleMount = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedPath = mountPath.trim();
    if (!trimmedPath) return;
    setScanning(true);
    try {
      let targetProjectId = selectedProjectId;
      const folderName = trimmedPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";
      if (!targetProjectId) {
        const created = await createDedicatedProject(mountLabel.trim() || folderName || undefined);
        if (!created) return;
        targetProjectId = created;
      }
      await mountMetabolomicsDataset(targetProjectId, trimmedPath, mountLabel.trim() || undefined);
      setMountPath("");
      setMountLabel("");
      setScanPreview(null);
      await qc.invalidateQueries({ queryKey: workspaceKey("metabolomicsWorkspace", targetProjectId) });
      refreshWorkspace();
    } catch (cause) {
      showAlert(m.meta_wb_err_mount({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    } finally {
      setScanning(false);
    }
  };

  const handleRunDeterministicTool = async () => {
    if (!selectedProjectId || toolBusy) return;
    setToolBusy(true);
    setToolOutput("");
    try {
      const parsed = JSON.parse(toolArgsText) as Record<string, unknown>;
      if (selectedTool === "convert_raw_data" || selectedTool === "run_msdial_annotation") {
        const job = await enqueueMetabolomicsJob(selectedProjectId, selectedTool, parsed);
        setToolOutput(JSON.stringify(job, null, 2));
        void qc.invalidateQueries({ queryKey: workspaceKey("metabolomicsJobs", selectedProjectId) });
        showAlert(m.meta_wb_ok_job_submitted({ id: job.id }), "info");
      } else {
        const result = await runMetabolomicsTool(selectedProjectId, selectedTool, parsed);
        setToolOutput(JSON.stringify(result, null, 2));
      }
      refreshWorkspace();
    } catch (cause) {
      showAlert(m.meta_wb_err_run_tool({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    } finally {
      setToolBusy(false);
    }
  };

  const handleRescanLocal = async () => {
    try {
      await rescanLocalService();
      await qc.invalidateQueries({ queryKey: ["local-service-manifest"] });
      await qc.invalidateQueries({ queryKey: ["metabolomics", "environment"] });
      showAlert(m.meta_wb_ok_rescan(), "success");
    } catch (cause) {
      showAlert(m.meta_wb_err_rescan({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    }
  };

  const handleSaveSoftwarePath = async (id: string, path: string | null) => {
    try {
      await setLocalSoftwarePath(id, path);
      await qc.invalidateQueries({ queryKey: ["local-service-manifest"] });
      await qc.invalidateQueries({ queryKey: ["metabolomics", "environment"] });
      showAlert(path ? m.meta_wb_ok_sw_saved({ id }) : m.meta_wb_ok_sw_reset({ id }), "success");
    } catch (cause) {
      showAlert(m.meta_wb_err_sw_save({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    }
  };

  const handlePickSoftwareFolder = async (id: string) => {
    try {
      const picked = await pickProjectFolder();
      if (picked) await handleSaveSoftwarePath(id, picked);
    } catch (cause) {
      showAlert(m.meta_wb_err_sw_pick({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    }
  };

  const handleSaveDatabaseDir = async (path: string | null) => {
    try {
      const res = await setLocalDatabaseDir(path);
      await qc.invalidateQueries({ queryKey: ["local-service-manifest"] });
      await qc.invalidateQueries({ queryKey: ["metabolomics", "environment"] });
      showAlert(
        path
          ? m.meta_wb_ok_db_saved({
              present: res.database.presentMspCount,
              required: res.database.requiredMspCount,
            })
          : m.meta_wb_ok_db_reset(),
        "success",
      );
    } catch (cause) {
      showAlert(m.meta_wb_err_db_save({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    }
  };

  const handlePickDatabaseDir = async () => {
    try {
      const picked = await pickProjectFolder();
      if (picked) await handleSaveDatabaseDir(picked);
    } catch (cause) {
      showAlert(m.meta_wb_err_db_pick({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    }
  };

  const handleAddRoot = async (path: string, label?: string) => {
    try {
      await addAuthorizedRoot(path, label);
      await qc.invalidateQueries({ queryKey: ["local-service-manifest"] });
      showAlert(m.meta_wb_ok_root_added(), "success");
    } catch (cause) {
      showAlert(m.meta_wb_err_root_add({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    }
  };

  const handleRemoveRoot = async (id: string) => {
    try {
      await removeAuthorizedRoot(id);
      await qc.invalidateQueries({ queryKey: ["local-service-manifest"] });
    } catch (cause) {
      showAlert(m.meta_wb_err_root_rm({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    }
  };

  const handlePickRootFolder = async () => {
    try {
      const picked = await pickProjectFolder();
      if (picked) await handleAddRoot(picked);
    } catch (cause) {
      showAlert(m.meta_wb_err_root_pick({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    }
  };

  const handleMountDiscoveredDataset = async (path: string, label: string) => {
    let targetId = selectedProjectId;
    if (!targetId) {
      const created = await createDedicatedProject(label);
      if (!created) return;
      targetId = created;
    }
    try {
      await mountMetabolomicsDataset(targetId, path, label);
      await qc.invalidateQueries({ queryKey: workspaceKey("metabolomicsWorkspace", targetId) });
      showAlert(m.meta_wb_ok_mounted_ds({ label }), "success");
    } catch (cause) {
      showAlert(m.meta_wb_err_mount_ds({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    }
  };

  const handleCancelJob = async (jobId: string) => {
    if (!selectedProjectId) return;
    try {
      await cancelMetabolomicsJob(selectedProjectId, jobId);
      await qc.invalidateQueries({ queryKey: workspaceKey("metabolomicsJobs", selectedProjectId) });
      showAlert(m.meta_wb_ok_cancel_job(), "info");
    } catch (cause) {
      showAlert(m.meta_wb_err_cancel_job({ msg: cause instanceof Error ? cause.message : String(cause) }), "error");
    }
  };

  const handleArchiveSummary = async () => {
    if (!selectedProjectId || archivingSummary) return;
    setArchivingSummary(true);
    setArchiveFeedback(null);
    try {
      const archived = await archiveMetabolomicsSummary(selectedProjectId, {
        title: workspace?.projectName,
      });
      setArchiveFeedback({
        ok: true,
        title: archived.title,
        message: m.meta_wb_ok_archived(),
        archivedAt: new Date().toLocaleTimeString(),
      });
      void qc.invalidateQueries({ queryKey: ["cloud-history-index"] });
      showAlert(m.meta_wb_ok_archived(), "success");
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      setArchiveFeedback({
        ok: false,
        message: m.meta_wb_err_archive({ msg }),
      });
      showAlert(m.meta_wb_err_archive({ msg }), "error");
    } finally {
      setArchivingSummary(false);
    }
  };

  const resolveWorkbenchTarget = (raw: string) =>
    normalizeWorkbenchTarget(
      raw,
      workspace?.repoPath || currentProject?.repoPath,
      workspace?.outputRoot,
      currentProject?.artifactsDir || currentProject?.filesDir,
    );

  const resolveWorkbenchImageSrc = (src: string): ImageCandidate[] => {
    if (/^(https?:)?\/\//i.test(src.trim())) {
      return [{ url: src, resolveAsset: () => null }];
    }
    const norm = resolveWorkbenchTarget(src) ?? src;
    if (norm.startsWith("outputs/") && selectedProjectId) {
      return [
        { url: metabolomicsArtifactFileUrl(selectedProjectId, norm), resolveAsset: () => null },
        { url: projectFileUrl(selectedProjectId, norm, { sessionId: sessionId ?? undefined }), resolveAsset: () => null },
      ];
    }
    return chatImageTargets(norm).map((target) => ({
      url:
        (target.source === "absolute"
          ? absoluteFileUrl(target.path)
          : target.source === "artifact" && selectedProjectId
            ? artifactUrl(selectedProjectId, target.path)
            : selectedProjectId
              ? projectFileUrl(selectedProjectId, target.path, { sessionId: sessionId ?? undefined })
              : target.path) + target.hash,
      resolveAsset: () => null,
    }));
  };

  const handleOpenWorkbenchFile = (rawPath: string) => {
    if (!selectedProjectId) return;
    const norm = resolveWorkbenchTarget(rawPath);
    if (!norm) return;
    const lower = norm.toLowerCase();
    if (norm.startsWith("outputs/")) {
      const existing = workspace?.artifacts.find((item) => item.path.replace(/\\/g, "/") === norm);
      const name = norm.split("/").pop() || norm;
      const dotAt = name.lastIndexOf(".");
      setExternalArtifact(null);
      setSelectedArtifact(
        existing ?? {
          id: `link:${norm}`,
          name,
          path: norm,
          extension: dotAt >= 0 ? name.slice(dotAt).toLowerCase() : "",
          size: 0,
          updatedAt: Date.now(),
        },
      );
      setPreviewOffset(0);
      setDrawerTab("artifacts");
      return;
    }

    const name = norm.split("/").pop() || norm;
    const kind: "image" | "markdown" | "text" | "pdf" | "download" =
      /\.(png|jpe?g|webp|svg|gif)$/i.test(lower)
        ? "image"
        : /\.pdf$/i.test(lower)
          ? "pdf"
          : /\.md$/i.test(lower)
            ? "markdown"
            : /\.(txt|csv|tsv|json|log|py|r|yaml|yml)$/i.test(lower)
              ? "text"
              : "download";
    const isAbs = norm.startsWith("/") || isWindowsDrivePath(norm);
    const isArtifact = norm.startsWith("artifacts/");
    if (isArtifact) {
      const existing = workspaceArtifacts.find(
        (item) => item.path.replaceAll("\\", "/").toLowerCase() === norm.toLowerCase(),
      );
      if (existing) {
        setExternalArtifact(null);
        setSelectedArtifact(existing);
        setPreviewOffset(0);
        setDrawerTab("artifacts");
        return;
      }
    }
    const artifactRel = isArtifact ? norm.slice("artifacts/".length) : "";
    const rawUrl = isArtifact
      ? artifactUrl(selectedProjectId, artifactRel)
      : isAbs
        ? absoluteFileUrl(norm)
        : projectFileUrl(selectedProjectId, norm, { sessionId: sessionId ?? undefined });

    setDrawerTab("artifacts");
    setExternalArtifact({
      name,
      path: norm,
      rawUrl,
      kind,
      loading: kind === "markdown" || kind === "text",
    });

    if (kind === "markdown" || kind === "text") {
      const reader = isArtifact
        ? getArtifactFileText(selectedProjectId, artifactRel).then((res) => res?.content ?? null)
        : isAbs
          ? getAbsoluteFile(norm).then((res) => (res.notFound ? null : res.content))
          : getProjectFile(selectedProjectId, norm, { sessionId: sessionId ?? undefined }).then((res) =>
              res.notFound ? null : res.content,
            );
      void reader
        .then((text) => {
          setExternalArtifact((cur) =>
            cur && cur.path === norm
              ? text === null
                ? { ...cur, loading: false, error: m.meta_wb_err_file_missing() }
                : { ...cur, loading: false, text }
              : cur,
          );
        })
        .catch((err) => {
          setExternalArtifact((cur) =>
            cur && cur.path === norm
              ? { ...cur, loading: false, error: err instanceof Error ? err.message : m.meta_wb_err_file_read() }
              : cur,
          );
        });
    }
  };

  const pendingReviewsCount = useMemo(
    () => (workspace?.reviews ?? []).filter((r) => !r.alreadyApproved && r.pendingCount > 0).length,
    [workspace?.reviews],
  );
  const totalArtifactCount = (workspace?.artifacts.length ?? 0) + workspaceArtifacts.length;
  const runningJobsCount = useMemo(
    () => (jobsQuery.data ?? []).filter((j) => j.status === "running" || j.status === "queued").length,
    [jobsQuery.data],
  );
  const mspMissing = Boolean(
    isDesktopLocal && localManifestQuery.data?.database && !localManifestQuery.data.database.mspReady,
  );
  const env = envQuery.data;
  const activeCategory =
    METABOLOMICS_CATEGORIES.find((c) => c.id === activeCategoryId) ?? METABOLOMICS_CATEGORIES[0];
  const toggleDrawer = (tab: MetabolomicsDrawerTab) =>
    setDrawerTab((current) => (current === tab ? null : tab));
  const floatingCardVisible = hasConversation && drawerTab === null && workspaceWide;

  const drawerNavItems: {
    id: MetabolomicsDrawerTab;
    label: string;
    Icon: typeof HardDrive;
    badge?: string | number;
    warn?: boolean;
    live?: boolean;
  }[] = [
    {
      id: "data",
      label: m.meta_wb_nav_data(),
      Icon: HardDrive,
      badge: runningJobsCount > 0 ? m.meta_wb_nav_data_live({ count: runningJobsCount }) : (workspace?.mounts.length ?? 0) > 0 ? workspace!.mounts.length : undefined,
      live: runningJobsCount > 0,
    },
    {
      id: "reviews",
      label: m.meta_wb_nav_reviews(),
      Icon: ShieldAlert,
      badge: pendingReviewsCount > 0 ? pendingReviewsCount : undefined,
      warn: pendingReviewsCount > 0,
    },
    {
      id: "artifacts",
      label: m.meta_wb_nav_artifacts(),
      Icon: Package,
      badge: totalArtifactCount > 0 ? totalArtifactCount : undefined,
    },
    {
      id: "env",
      label: m.meta_wb_nav_env(),
      Icon: Cpu,
      badge: mspMissing ? m.meta_wb_nav_env_msp_warn() : env?.architecture,
      warn: mspMissing,
    },
  ];

  const renderComposer = (compact: boolean) => (
    <div className="w-full">
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void handleSendPrompt();
        }}
        className={compact ? "@container m-0 w-full" : "@container research-home-composer !m-0 !max-w-none !w-full"}
      >
        <div
          className={
            compact
              ? "composer-box relative flex flex-col rounded-xl border border-border bg-background px-3.5 pt-2.5 pb-2 shadow-elevated"
              : "composer-box research-start-composer relative rounded-2xl border border-border-variant bg-background px-4 pt-4 pb-2.5"
          }
        >
          {matchedSkills.length > 0 && (
            <SkillMenu
              skills={matchedSkills}
              activeIndex={selectedSkillIndex}
              onPick={pickCommand}
              onHover={setActiveSkillIdx}
            />
          )}
          <label htmlFor="metabolomics-objective" className="sr-only">
            {m.meta_wb_obj_aria()}
          </label>
          <textarea
            id="metabolomics-objective"
            ref={draftRef}
            rows={compact ? 2 : undefined}
            value={promptInput}
            disabled={sending}
            onPaste={(event) => {
              if (event.clipboardData.files.length) {
                event.preventDefault();
                addFiles(event.clipboardData.files);
              }
            }}
            onDragOver={(event) => {
              if (event.dataTransfer.types.includes("Files")) event.preventDefault();
            }}
            onDrop={(event) => {
              if (event.dataTransfer.files.length) {
                event.preventDefault();
                void droppedMaterials(event.dataTransfer)
                  .then(addEntries)
                  .catch((error) => showAlert(String(error), "error"));
              }
            }}
            onChange={(event) => {
              setPromptInput(event.target.value);
              setCursor(event.target.selectionStart);
              setMenuDismissed(false);
            }}
            onSelect={(event) => setCursor(event.currentTarget.selectionStart)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (matchedSkills.length) {
                if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                  event.preventDefault();
                  setActiveSkillIdx(
                    (selectedSkillIndex + (event.key === "ArrowDown" ? 1 : -1) + matchedSkills.length) %
                      matchedSkills.length,
                  );
                  return;
                }
                if (event.key === "Enter" || event.key === "Tab") {
                  event.preventDefault();
                  pickCommand(matchedSkills[selectedSkillIndex]);
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  setMenuDismissed(true);
                  return;
                }
              }
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                if (!sending && !sessionBusy && (promptInput.trim() || attachments.length > 0)) {
                  void handleSendPrompt();
                }
              }
            }}
            placeholder={
              compact
                ? m.meta_wb_ph_compact()
                : m.meta_wb_ph_full()
            }
            className={
              compact
                ? "block min-h-14 max-h-44 w-full resize-none border-0 bg-transparent p-0 text-base leading-6 text-text field-sizing-content focus:border-0 focus:outline-none"
                : "research-objective block min-h-24 w-full resize-none border-0 bg-transparent p-0 text-base text-text focus:border-0 focus:outline-none"
            }
          />

          {attachments.length > 0 && (
            <ul className="composer-attachments m-0 mb-2.5 flex list-none flex-wrap gap-1.5 p-0">
              {attachments.map((file, index) => (
                <li
                  key={`${file.name}-${index}`}
                  title={file.name}
                  className="attachment-file relative inline-flex max-w-52 items-center gap-1.5 rounded-md border border-border bg-surface px-2.5 py-1.5 text-xs text-text"
                >
                  <FileText size={15} className="shrink-0 text-muted" />
                  <span className="truncate">{file.name}</span>
                  <button
                    type="button"
                    aria-label={m.meta_wb_remove_file_aria({ name: file.name ?? "" })}
                    onClick={() => setAttachments(attachments.filter((_, i) => i !== index))}
                    className="inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-full text-muted hover:text-text"
                  >
                    <X size={11} />
                  </button>
                </li>
              ))}
            </ul>
          )}

          <input
            ref={filePickerRef}
            type="file"
            multiple
            className="hidden"
            aria-label={m.meta_wb_upload_files_aria()}
            onChange={(event) => addFiles(event.target.files)}
          />
          <input
            ref={(element) => {
              folderPickerRef.current = element;
              element?.setAttribute("webkitdirectory", "");
            }}
            type="file"
            multiple
            className="hidden"
            aria-label={m.meta_wb_upload_folder_aria()}
            onChange={(event) => {
              addFiles(event.target.files);
              event.target.value = "";
            }}
          />

          <div
            className={
              compact
                ? "composer-actions flex min-h-11 flex-wrap items-center gap-2 border-t border-border-variant pt-2"
                : "composer-actions research-start-toolbar flex min-h-12.5 flex-wrap items-center gap-2 border-t border-border-variant pt-2.5"
            }
          >
            <IconButton
              type="button"
              title={m.meta_wb_upload_files_aria()}
              aria-label={m.meta_wb_upload_files_aria()}
              onClick={() => filePickerRef.current?.click()}
            >
              <FileUp size={16} />
            </IconButton>
            <IconButton
              type="button"
              title={m.meta_wb_upload_folder_btn()}
              aria-label={m.meta_wb_upload_folder_btn()}
              onClick={() => folderPickerRef.current?.click()}
            >
              <FolderUp size={16} />
            </IconButton>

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
              openRequest={modelRequest}
              autonomy={uiState?.preferredAutonomy ?? undefined}
              onSelectAutonomy={(preferredAutonomy) => saveSelection.mutate({ preferredAutonomy })}
            />

            <button
              type="button"
              onClick={() => toggleDrawer("data")}
              title={m.meta_wb_tools_chip_title()}
              className={
                compact
                  ? "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg bg-surface px-2.5 text-xs font-medium text-text transition-colors hover:bg-hover-subtle"
                  : "inline-flex h-10 shrink-0 cursor-pointer items-center gap-2 rounded-xl bg-surface px-3 text-sm font-medium text-text transition-colors hover:bg-hover-subtle"
              }
            >
              <FlaskConical size={compact ? 13 : 15} className="shrink-0 text-primary" aria-hidden="true" />
              <span className="truncate">{m.meta_wb_tools_chip_label({ count: toolsQuery.data?.length ?? 17 })}</span>
            </button>

            {sessionBusy && sessionId ? (
              <IconButton
                type="button"
                variant="default"
                title={m.meta_wb_stop_aria()}
                aria-label={m.meta_wb_stop_aria()}
                onClick={() => void interruptChat(sessionId)}
              >
                <Square size={14} />
              </IconButton>
            ) : (
              <IconButton
                type="submit"
                variant="primary"
                className="send-btn"
                title={m.meta_wb_send_aria()}
                aria-label={m.meta_wb_send_aria()}
                disabled={sending || (!promptInput.trim() && attachments.length === 0)}
              >
                {sending ? <Spinner /> : <CornerDownLeft size={16} />}
              </IconButton>
            )}
          </div>
        </div>
      </form>

      {/* 对话框下方上下文条：项目选择 + 挂载数据目录状态 + 审核提醒 */}
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <ProjectSelectorButton
          projects={selectorProjects}
          activity={activityQuery.data ?? []}
          projectId={selectedProjectId}
          creating={creatingProject}
          canOpenLocalFolder={isDesktopLocal}
          onSelect={setSelectedProjectId}
          onNewProject={() => void createDedicatedProject()}
          onOpenLocalFolder={() => void openLocalFolderProject()}
        />
        <button
          type="button"
          onClick={() => toggleDrawer("data")}
          className={`inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl px-3 text-xs font-medium transition-colors ${
            workspace?.mounts.length
              ? "metabolomics-context-btn text-text"
              : "metabolomics-context-btn-warn"
          }`}
        >
          <HardDrive size={14} aria-hidden="true" className={workspace?.mounts.length ? "text-subtext" : undefined} />
          <span>
            {workspace?.mounts.length
              ? m.meta_wb_mounted_btn({ count: workspace.mounts.length, label: workspace.mounts[0].label })
              : m.meta_wb_mount_btn()}
          </span>
          <ChevronDown size={12} className="text-muted" aria-hidden="true" />
        </button>

        {pendingReviewsCount > 0 && (
          <button
            type="button"
            onClick={() => setDrawerTab("reviews")}
            className="metabolomics-context-btn-warn inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-xl px-3 text-xs font-medium transition-colors"
          >
            <ShieldAlert size={14} aria-hidden="true" />
            <span>{m.meta_wb_pending_reviews_btn({ count: pendingReviewsCount })}</span>
          </button>
        )}
      </div>
    </div>
  );

  return (
    <PlatformFrame projectId={selectedProjectId || undefined}>
      <div className="research-home relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {/* 顶部栏：与通用会话页头对齐，Windows 无边框窗口预留右侧标题栏按钮安全区 */}
        <header className="product-header flex h-16 shrink-0 items-center justify-between gap-4 border-b border-border-variant px-4 sm:px-6 win-titlebar:pe-38">
          <div className="flex min-w-0 items-center gap-2.5">
            <Link
              to="/disciplines"
              title={m.meta_wb_exit_aria()}
              aria-label={m.meta_wb_exit_aria()}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-sm text-subtext no-underline transition-colors hover:bg-surface hover:text-text"
            >
              <ArrowLeft size={15} aria-hidden="true" />
              <span className="max-sm:hidden">{m.meta_wb_back_disciplines()}</span>
            </Link>
            <span className="h-4 w-px shrink-0 bg-border-variant" aria-hidden="true" />
            <span className="inline-flex min-w-0 items-center gap-2 text-sm font-medium text-text">
              <FlaskConical size={15} className="shrink-0 text-primary" aria-hidden="true" />
              <span className="truncate">{m.meta_wb_app_name()}</span>
            </span>

            {hasConversation && selectedProjectId && (
              <Button size="small" variant="default" className="shrink-0 whitespace-nowrap" disabled={sending} onClick={() => void handleNewTask()}>
                <Plus size={12} />
                {m.meta_wb_new_task()}
              </Button>
            )}
          </div>

          {!floatingCardVisible && (
            <nav aria-label={m.meta_wb_tools_nav_aria()} className="flex shrink-0 items-center justify-end gap-2">
              {drawerNavItems.map(({ id, label, Icon, warn, live }) => (
                <IconButton
                  key={id}
                  type="button"
                  active={drawerTab === id}
                  className="relative text-text [&.active]:text-text"
                  data-tip={label}
                  data-tip-align="end"
                  aria-label={label}
                  aria-pressed={drawerTab === id}
                  onClick={() => toggleDrawer(id)}
                >
                  <Icon size={15} aria-hidden="true" />
                  {(warn || live) && (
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
                  title={m.meta_wb_full_session_title()}
                  aria-label={m.meta_wb_full_session_aria()}
                  className="inline-flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-border-variant bg-background px-2 text-xs text-subtext no-underline transition-colors hover:border-primary hover:text-primary"
                >
                  <span>{m.meta_wb_full_session()}</span>
                  <ArrowUpRight size={13} aria-hidden="true" />
                </Link>
              )}
            </nav>
          )}
        </header>

        <LocalEngineBanner />
        {isCloudHost && auth?.user && (() => {
          const onlineNodes = (cloudNodesQuery.data ?? []).filter((node) => node.online);
          const primaryNode = onlineNodes[0] ?? null;
          const matchedLocalProject =
            selectedProjectId && primaryNode?.projectsSummary.some((p) => p.id === selectedProjectId)
              ? selectedProjectId
              : null;
          const deeplinkHref = matchedLocalProject
            ? `mobilesci://open?app=metabolomics&project=${encodeURIComponent(matchedLocalProject)}`
            : "mobilesci://open?app=metabolomics";
          const totalActiveJobs = onlineNodes.reduce((sum, node) => sum + node.activeJobs.length, 0);
          return (
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border-variant bg-surface px-4 py-2 text-xs text-subtext">
              <div className="flex flex-wrap items-center gap-2">
                <Laptop
                  size={14}
                  className={onlineNodes.length > 0 ? "text-accent-green" : "text-muted"}
                  aria-hidden="true"
                />
                {onlineNodes.length > 0 ? (
                  <>
                    <span className="font-medium text-text">
                      {m.meta_wb_node_online({
                        nodes: onlineNodes.map((n) => `${n.deviceName} (${n.os})`).join(getLocale() === "en" ? ", " : "\u3001"),
                      })}
                    </span>
                    {primaryNode?.capabilities.software
                      ?.filter((sw) => sw.id === "msconvert" || sw.id === "msdial")
                      .map((sw) => (
                        <span
                          key={sw.id}
                          className={`rounded-full px-2 py-0.5 text-xs font-medium ${
                            sw.ready
                              ? "bg-accent-green-subtle text-accent-green"
                              : "border border-border-variant bg-background text-muted"
                          }`}
                        >
                          {sw.name} {sw.ready ? m.meta_wb_node_sw_ready() : m.meta_wb_node_sw_missing()}
                        </span>
                      ))}
                    {totalActiveJobs > 0 && (
                      <span className="rounded-full bg-accent-amber-subtle px-2 py-0.5 text-xs font-medium text-accent-amber">
                        {m.meta_wb_node_jobs({ count: totalActiveJobs })}
                      </span>
                    )}
                  </>
                ) : (
                  <span>
                    {m.meta_wb_cloud_hint()}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2">
                {onlineNodes.length === 0 && (
                  <Link
                    to="/download"
                    className="inline-flex items-center gap-1 rounded-lg bg-primary px-2.5 py-1 text-xs font-medium text-background no-underline transition-colors hover:bg-primary-hover"
                  >
                    <span>{m.meta_wb_dl_desktop()}</span>
                  </Link>
                )}
                <a
                  href={deeplinkHref}
                  className="inline-flex items-center gap-1 rounded-lg border border-border-variant bg-background px-2.5 py-1 text-xs font-medium text-primary no-underline transition-colors hover:border-primary"
                >
                  <span>{m.meta_wb_open_desktop()}</span>
                  <ArrowUpRight size={12} aria-hidden="true" />
                </a>
              </div>
            </div>
          );
        })()}
        {projectsErrorMessage && (
          <div
            role="alert"
            className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-accent-red/30 bg-surface px-4 py-2 text-xs text-text"
          >
            <span className="min-w-0 flex-1">{m.meta_wb_proj_list_err({ msg: projectsErrorMessage })}</span>
            <Button size="small" variant="default" onClick={() => void projectsQuery.refetch()}>
              {m.meta_wb_retry()}
            </Button>
          </div>
        )}

        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          {floatingCardVisible && (
            <div className="workspace-tools absolute end-3.5 top-4 z-30">
              <nav
                aria-label={m.meta_wb_tools_nav_aria()}
                className="workspace-tools-card flex w-60 flex-col gap-0.5 rounded-xl border border-border bg-background px-1.5 py-2 shadow-elevated"
              >
                <h2 className="m-0 px-2 pt-1 pb-2 text-sm font-normal text-subtext">{m.meta_wb_card_workspace()}</h2>
                {drawerNavItems.map(({ id, label, Icon, badge, warn, live }) => (
                  <MenuItem key={id} className="min-h-7 py-1" onClick={() => setDrawerTab(id)}>
                    <span className="flex min-w-0 items-center gap-4">
                      <Icon size={15} className="shrink-0" aria-hidden="true" />
                      <span className="truncate">{label}</span>
                    </span>
                    {badge !== undefined && (
                      <span
                        className={`shrink-0 text-xs tabular-nums ${
                          live ? "text-primary" : warn ? "text-accent-amber" : "text-muted"
                        }`}
                      >
                        {badge}
                      </span>
                    )}
                  </MenuItem>
                ))}
                {sessionId && selectedProjectId && (
                  <div className="mt-2 border-t border-border/50 pt-3">
                    <h2 className="m-0 px-2 pt-1 pb-2 text-sm font-normal text-subtext">{m.meta_wb_card_session()}</h2>
                    <Link
                      to="/projects/$projectId/tasks/$sessionId"
                      params={{ projectId: selectedProjectId, sessionId }}
                      title={m.meta_wb_full_session_title()}
                      className="flex min-h-7 items-center justify-between gap-2 rounded-lg px-2 py-1 text-sm text-text no-underline transition-colors hover:bg-surface"
                    >
                      <span className="flex items-center gap-4">
                        <ArrowUpRight size={15} className="shrink-0" aria-hidden="true" />
                        <span>{m.meta_wb_full_session()}</span>
                      </span>
                    </Link>
                  </div>
                )}
              </nav>
            </div>
          )}

          <main className={`flex min-h-0 flex-1 flex-col overflow-hidden ${floatingCardVisible ? "pe-64" : ""}`}>
            {workspaceErrorMessage ? (
              <div className="flex flex-1 flex-col items-center justify-center px-6 py-10">
                <div
                  role="alert"
                  className="flex w-full max-w-xl flex-col gap-3 rounded-2xl border border-border bg-background p-6"
                >
                  <div className="flex items-start gap-2.5">
                    <ShieldAlert size={18} className="mt-0.5 shrink-0 text-accent-amber" aria-hidden="true" />
                    <div className="min-w-0 flex-1">
                      <h2 className="m-0 text-base font-semibold text-text">
                        {blockedByOtherOwnerOrEnv
                          ? m.meta_wb_ws_err_other_owner()
                          : workspaceAuthBlocked
                            ? m.meta_wb_ws_err_auth()
                            : m.meta_wb_ws_err_load()}
                      </h2>
                      <p className="m-0 mt-1 text-sm text-subtext">{workspaceErrorMessage}</p>
                      {blockedByOtherOwnerOrEnv && (
                        <p className="m-0 mt-1 text-xs text-muted">
                          {m.meta_wb_ws_err_owner_desc()}
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    {blockedByOtherOwnerOrEnv ? (
                      <Button
                        size="small"
                        variant="primary"
                        onClick={() => {
                          setSelectedProjectId("");
                          clearStoredProjectId(activeUserId);
                          void navigate({ to: "/apps/metabolomics", search: {}, replace: true });
                        }}
                      >
                        {m.meta_wb_back_home()}
                      </Button>
                    ) : (
                      workspaceAuthBlocked &&
                      auth?.login && (
                        <Button size="small" variant="primary" onClick={() => auth.login()}>
                          {m.meta_wb_relogin()}
                        </Button>
                      )
                    )}
                    <Button size="small" variant="default" onClick={() => void workspaceQuery.refetch()}>
                      {m.meta_wb_retry()}
                    </Button>
                    {!blockedByOtherOwnerOrEnv && (
                      <Button
                        size="small"
                        variant="default"
                        onClick={() => {
                          setSelectedProjectId("");
                          clearStoredProjectId(activeUserId);
                          void navigate({ to: "/apps/metabolomics", search: {}, replace: true });
                        }}
                      >
                        {m.meta_wb_back_home()}
                      </Button>
                    )}
                    {blockedByOtherOwnerOrEnv && (
                      <Link
                        to="/settings/account"
                        className="inline-flex h-7 items-center rounded-lg px-2 text-xs text-subtext no-underline hover:bg-surface hover:text-text"
                      >
                        {m.meta_wb_acct_settings()}
                      </Link>
                    )}
                  </div>
                </div>
              </div>
            ) : historyErrorMessage ? (
              <div className="flex flex-1 flex-col items-center justify-center px-6 py-10">
                <div
                  role="alert"
                  className="flex w-full max-w-xl flex-col gap-3 rounded-2xl border border-border bg-background p-6"
                >
                  <h2 className="m-0 text-base font-semibold text-text">{m.meta_wb_hist_err_title()}</h2>
                  <p className="m-0 text-sm text-subtext">{historyErrorMessage}</p>
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <Button size="small" variant="primary" onClick={() => void messagesQuery.refetch()}>
                      {m.meta_wb_hist_retry()}
                    </Button>
                    <Button size="small" variant="default" onClick={() => refreshWorkspace()}>
                      {m.meta_wb_hist_refresh()}
                    </Button>
                  </div>
                </div>
              </div>
            ) : historyLoading ? (
              <div
                role="status"
                aria-busy="true"
                className="flex flex-1 items-center justify-center gap-2 px-6 py-10 text-sm text-subtext"
              >
                <Spinner />
                <span>{m.meta_wb_hist_loading()}</span>
              </div>
            ) : !hasConversation ? (
              <div className="home research-home flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable_both-edges]">
                <div className="home-inner research-home-inner max-w-294 my-0 mx-auto pt-10 px-7 pb-16 [@media((max-width:_960px))]:px-5 max-sm:px-4">
                  <section className="research-start mb-12" aria-labelledby="metabolomics-home-title">
                    <header className="research-start-heading mb-8">
                      <div className="flex items-start gap-4">
                        <div className="metabolomics-brand-mark flex shrink-0 items-center justify-center" aria-hidden="true">
                          <FlaskConical size={28} strokeWidth={1.9} />
                        </div>
                        <div className="min-w-0">
                          <h1 id="metabolomics-home-title" className="product-page-title m-0">
                            {m.meta_wb_headline()}
                          </h1>
                          <p className="m-0 mt-1.5 text-base leading-relaxed text-subtext">
                            {m.meta_wb_subtitle()}
                          </p>
                        </div>
                      </div>
                    </header>

                    {renderComposer(false)}
                  </section>

                  <section aria-labelledby="metabolomics-scenarios-title" className="min-w-0">
                    <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
                      <h2 id="metabolomics-scenarios-title" className="product-page-section-title m-0 text-text">
                        {m.meta_wb_scenarios_title()}
                      </h2>
                      <div
                        role="tablist"
                        aria-label={m.meta_wb_cat_aria()}
                        className="inline-flex flex-wrap items-center gap-1 rounded-xl border border-border-variant bg-surface p-1"
                      >
                        {METABOLOMICS_CATEGORIES.map((category) => {
                          const active = category.id === activeCategoryId;
                          return (
                            <button
                              key={category.id}
                              type="button"
                              role="tab"
                              aria-selected={active}
                              onClick={() => {
                                setActiveCategoryId(category.id);
                                setSelectedChipId(null);
                              }}
                              className={`cursor-pointer rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                                active
                                  ? "bg-background text-primary shadow-hairline"
                                  : "text-subtext hover:text-text"
                              }`}
                            >
                              {category.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div
                      className={`grid grid-cols-1 gap-3.5 sm:grid-cols-2 ${
                        activeCategory.chips.length === 5 ? "lg:grid-cols-5" : "lg:grid-cols-4"
                      }`}
                    >
                      {activeCategory.chips.map((chip, index) => {
                        const Icon = chip.icon;
                        const selected = selectedChipId === chip.id;
                        return (
                          <button
                            key={chip.id}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => {
                              setSelectedChipId(chip.id);
                              setPromptInput(chip.prompt);
                              requestAnimationFrame(() => draftRef.current?.focus());
                            }}
                            className={`metabolomics-stage-card group flex min-h-36 cursor-pointer flex-col items-start gap-2.5 rounded-xl border p-4 text-start ${
                              selected ? "is-selected" : ""
                            }`}
                          >
                            <div className="flex w-full items-center justify-between gap-2">
                              <span
                                className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors ${
                                  selected
                                    ? "bg-primary-subtle text-primary"
                                    : "bg-surface text-subtext group-hover:text-primary"
                                }`}
                              >
                                <Icon size={16} aria-hidden="true" />
                              </span>
                              {activeCategory.id === "all" && (
                                <span className="text-xs font-medium tabular-nums text-muted">
                                  {String(index + 1).padStart(2, "0")}
                                </span>
                              )}
                            </div>
                            <span className="text-sm font-medium leading-snug text-text">{chip.label}</span>
                            <span className="line-clamp-3 text-xs leading-relaxed text-subtext">
                              {chip.description}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    <div className="mt-8">
                      <h3 className="m-0 mb-3 text-sm font-medium text-subtext">{m.meta_wb_starters_title()}</h3>
                      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                        {METABOLOMICS_STARTERS.map((starter) => (
                          <button
                            key={starter.label}
                            type="button"
                            disabled={sending}
                            onClick={() => void handleSendPrompt(starter.prompt)}
                            className="metabolomics-stage-card group flex cursor-pointer items-center justify-between gap-3 rounded-xl border px-4 py-3 text-start text-sm text-text disabled:cursor-not-allowed disabled:opacity-60"
                          >
                            <span className="line-clamp-2 min-w-0 leading-snug">{starter.label}</span>
                            <ArrowUpRight
                              size={15}
                              aria-hidden="true"
                              className="shrink-0 text-muted transition-colors group-hover:text-primary"
                            />
                          </button>
                        ))}
                      </div>
                    </div>
                  </section>
                </div>
              </div>
            ) : (
              <>
                <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable_both-edges] px-4 sm:px-6 py-5">
                  <div className="mx-auto flex w-full max-w-readable flex-col gap-4">
                    <ChatImageScope projectId={selectedProjectId} sessionId={sessionId}>
                      {visibleMessages.map((message, index) => {
                        const isTail = index === visibleMessages.length - 1;
                        return (
                          <Message
                            key={message.id}
                            message={message}
                            activePermissionId={activePermissionId}
                            pendingTailToolId={pendingTailTool?.messageId === message.id ? pendingTailTool.toolId : null}
                            busy={sessionBusy && isTail}
                            predictTextTail={sessionBusy && isTail && message.role === "assistant"}
                            onOpenFile={handleOpenWorkbenchFile}
                            resolveFilePath={resolveWorkbenchTarget}
                            resolveImageSrc={resolveWorkbenchImageSrc}
                            onRespond={(answer) => {
                              if (sessionId) {
                                void respondChat(sessionId, answer);
                              }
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

                <div className="shrink-0 border-t border-border-variant px-4 sm:px-6 py-3">
                  <div className="mx-auto w-full max-w-readable">{renderComposer(true)}</div>
                </div>
              </>
            )}
          </main>

          {drawerTab && (
            <MetabolomicsDrawer
              activeTab={drawerTab}
              onSelectTab={setDrawerTab}
              onClose={() => setDrawerTab(null)}
              onRefresh={refreshWorkspace}
              selectedProjectId={selectedProjectId}
              workspace={workspace}
              workspaceArtifacts={workspaceArtifacts}
              env={env}
              tools={toolsQuery.data ?? []}
              pendingReviewsCount={pendingReviewsCount}
              hasSession={Boolean(sessionId)}
              mountPath={mountPath}
              onMountPathChange={setMountPath}
              mountLabel={mountLabel}
              onMountLabelChange={setMountLabel}
              scanning={scanning}
              scanPreview={scanPreview}
              onScan={() => void handleScan()}
              onMount={handleMount}
              onUnmount={(path) => void unmountMetabolomicsDataset(selectedProjectId, path).then(refreshWorkspace)}
              selectedTool={selectedTool}
              onSelectTool={setSelectedTool}
              toolArgsText={toolArgsText}
              onToolArgsTextChange={setToolArgsText}
              toolBusy={toolBusy}
              toolOutput={toolOutput}
              onRunTool={() => void handleRunDeterministicTool()}
              selectedArtifact={selectedArtifact}
              onSelectArtifact={setSelectedArtifact}
              onClearArtifact={() => setSelectedArtifact(null)}
              previewOffset={previewOffset}
              onPreviewOffsetChange={setPreviewOffset}
              artifactPreview={artifactPreviewQuery.data}
              artifactPreviewLoading={artifactPreviewQuery.isLoading}
              artifactPreviewError={artifactPreviewQuery.error}
              isDesktopLocal={isDesktopLocal}
              localManifest={localManifestQuery.data}
              onRescanLocal={() => void handleRescanLocal()}
              onSaveSoftwarePath={handleSaveSoftwarePath}
              onPickSoftwareFolder={handlePickSoftwareFolder}
              onSaveDatabaseDir={handleSaveDatabaseDir}
              onPickDatabaseDir={handlePickDatabaseDir}
              onAddRoot={handleAddRoot}
              onRemoveRoot={handleRemoveRoot}
              onMountDiscoveredDataset={handleMountDiscoveredDataset}
              jobs={jobsQuery.data ?? []}
              onCancelJob={handleCancelJob}
              onArchiveSummary={handleArchiveSummary}
              archivingSummary={archivingSummary}
              archiveFeedback={archiveFeedback}
              historyHref={appHref("/settings/account#cloud-history")}
              externalArtifact={externalArtifact}
              onClearExternalArtifact={() => setExternalArtifact(null)}
              onPickRootFolder={handlePickRootFolder}
              creatingProject={creatingProject}
              onCreateProject={() => void createDedicatedProject()}
              onOpenLocalFolder={() => void openLocalFolderProject()}
              onPickMountFolder={isDesktopLocal ? handlePickMountFolder : undefined}
            />
          )}
        </div>
      </div>
    </PlatformFrame>
  );
}
