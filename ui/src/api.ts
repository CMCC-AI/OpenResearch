export { DEMO_PROJECT_ID, isDemoProjectId, DEMO_MAIN_SESSION_ID, DEMO_FIGURE_SESSION_ID, DEMO_LITERATURE_SESSION_ID, DEMO_EXPERIMENT_LABELS, DEMO_OVERVIEW_ARTIFACT, DEMO_SEEDED_LEAF_IDS, DEMO_RUN_EXPERIMENT_PROMPT } from "./demo";
export { fmtNumber } from "./i18n";

import { fmtNumber } from "./i18n";
import { m } from "./paraglide/messages.js";
import { getLocale } from "./paraglide/runtime.js";
import { isCurrentScope, workspaceScope } from "./queries/client";
import { removeProject } from "./queries/invalidation";
import { withoutResearchLocation, withoutResearchWorkspace, type GlobalWorkspace, type ProjectWorkspace } from "./workspaceState";
import {
  get,
  json,
  patch,
  post,
  writeResponse,
  type Autonomy,
  type DiffPayload,
  type HarnessId,
  type Run,
} from "./api/client";

export {
  FileChangedError,
  HttpResponseError,
  DEFAULT_AUTONOMY,
  checkoutQuery,
  experimentMonitoringError,
  get,
  json,
  patch,
  post,
  put,
  runDisplayStatus,
  runMonitoringError,
  writeResponse,
  type Autonomy,
  type CheckoutRef,
  type CheckoutRoot,
  type DiffPayload,
  type FileAction,
  type FileActionResult,
  type FilePresentation,
  type HarnessId,
  type Run,
  type RunDisplayStatus,
  type RunStatus,
} from "./api/client";
export * from "./api/files";
export * from "./api/overleaf";
export * from "./api/compute";
export * from "./api/harnesses";
export * from "./api/chat";
export * from "./api/researchWorkflow";

export const QUICK_CHAT_PROJECT_ID = "quick-chat";
export const QUICK_CHAT_PROJECT_NAME = "快速对话";

export interface Project {
  id: string;
  name: string;
  slug: string;
  githubOwner: string;
  githubRepo: string;
  baselineBranch: string;
  repoPath: string;
  path: string;
  isQuickChat?: boolean;
  githubEnabled: boolean;
  githubUrl?: string | null;
  /** Absolute path of the project's artifacts directory, non-canonical to
   *  match paths agents inline into chat. */
  artifactsDir: string;
  /** Compatibility alias returned by older/newer mixed local clients. */
  filesDir?: string;
  runCommand?: string | null;
  /** arXiv id the project starts from (versionless). */
  paperId?: string | null;
  createdAt: number;
  updatedAt: number;
}

export function isQuickChatProject(project?: Pick<Project, "id" | "isQuickChat"> | null): boolean {
  return Boolean(project && (project.isQuickChat || project.id === QUICK_CHAT_PROJECT_ID));
}

export interface Experiment {
  id: string;
  projectId: string;
  parentExperimentId?: string | null;
  slug: string;
  branchName: string;
  title?: string | null;
  description?: string | null;
  runCommand: string;
  agentStatus: string;
  createdAt: number;
  updatedAt: number;
  /** Chat session that created this experiment; null for dashboard/legacy rows. */
  chatSessionId?: string | null;
  archived: boolean;
}

export const listProjects = (signal?: AbortSignal, personal = false) =>
  get<{ projects: Project[] }>("/api/projects", signal, personal).then((r) => r.projects);

export const getProject = (projectId: string, signal?: AbortSignal, personal = false) =>
  get<{ project: Project }>(`/api/projects/${encodeURIComponent(projectId)}`, signal, personal).then((r) => r.project);

export interface ProjectActivity {
  projectId: string;
  activeAgents: number;
  /** Lifetime sessions for this project, including archived agents. */
  totalAgents: number;
  runningExperiments: number;
  totalExperiments: number;
  lastMessageAt: number | null;
  lastActivityAt: number;
}

export const listProjectActivity = (signal?: AbortSignal, personal = false) =>
  get<{ activity: ProjectActivity[] }>("/api/projects/activity", signal, personal).then((r) => r.activity);

export interface OnboardingSelection {
  harness: HarnessId;
  model: string | null;
  serviceTier?: string | null;
  permissionMode: string | null;
  reasoningLevel: string | null;
}

export type AgentSelection = OnboardingSelection;

export interface UiState {
  workspace: GlobalWorkspace | null;
  onboardingCompleted: boolean;
  tourCompleted: boolean;
  preferredAgent: AgentSelection | null;
  preferredAutonomy: Autonomy | null;
  /** The `provider/model` that reviews OpenCode's Auto requests; null is the chat's own. */
  opencodeReviewModel?: string | null;
  /** The `provider/model` one-sentence drafts run on; null is the chat's own. */
  draftModel?: string | null;
}

export const getUiState = (signal?: AbortSignal, personal = false) =>
  get<UiState>("/api/settings/ui-state", signal, personal);

export const getProjectUiState = (projectId: string, signal?: AbortSignal, personal = false) =>
  get<ProjectWorkspace | null>(`/api/projects/${encodeURIComponent(projectId)}/ui-state`, signal, personal);

export const saveProjectUiState = async (projectId: string, state: ProjectWorkspace, keepalive = false) => {
  const url = `/api/projects/${encodeURIComponent(projectId)}/ui-state`;
  try {
    return await post<ProjectWorkspace>(url, state, keepalive);
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("unknown variant `research`")) throw error;
    return post<ProjectWorkspace>(url, withoutResearchWorkspace(state), keepalive);
  }
};

export const saveGlobalWorkspace = async (workspace: GlobalWorkspace, keepalive = false) => {
  try {
    return await post<UiState>("/api/settings/ui-state", { workspace }, keepalive);
  } catch (error) {
    const lastLocation = withoutResearchLocation(workspace.lastLocation);
    if (!(error instanceof Error) || !error.message.includes("invalid global workspace state") || lastLocation === workspace.lastLocation) throw error;
    return post<UiState>("/api/settings/ui-state", { workspace: { ...workspace, lastLocation } }, keepalive);
  }
};

export const updateUiState = (body: {
  workspace?: GlobalWorkspace;
  tourCompleted?: boolean;
  preferredAgent?: AgentSelection;
  preferredAutonomy?: Autonomy;
  opencodeReviewModel?: string;
  draftModel?: string;
}) => post<UiState>("/api/settings/ui-state", body);

export const completeOnboarding = (selection: OnboardingSelection, profile: Profile) =>
  post<{ project: Project; selection: OnboardingSelection }>(
    "/api/onboarding/complete",
    { ...selection, ...profile },
  );

export interface ProjectPathStatus {
  gitVersion: string | null;
  /** Only without a path: Windows with no Git, which `installGit` can fix. */
  gitInstallable?: boolean;
  resolvedPath: string | null;
  exists: boolean | null;
  directory: boolean | null;
  empty: boolean | null;
  initialized: boolean | null;
  gitState?: "notRepository" | "unborn" | "ready" | "detached" | "invalid" | null;
  githubOwner?: string | null;
  githubRepo?: string | null;
}

export const getProjectPathStatus = (path = "", signal?: AbortSignal) => {
  const query = path ? `?path=${encodeURIComponent(path)}` : "";
  return get<ProjectPathStatus>(`/api/project-path/status${query}`, signal);
};

export const installGit = () => post<Record<string, never>>("/api/git/install");

export const pickProjectFolder = () =>
  post<{ path: string | null }>("/api/project-path/pick").then((result) => result.path);

export interface NewProject {
  name: string;
  path: string;
  runCommand?: string;
  paperId?: string;
  cloneUrl?: string;
  creationMode?: "blank" | "folder" | "paper";
  createFolder?: boolean;
  requireNewFolder?: boolean;
  initializeGit?: boolean;
  githubSyncEnabled?: boolean;
  /** UI locale for the starter prompts the server warms up on creation. */
  locale?: string;
  starterAgent?: Pick<AgentSelection, "harness" | "model">;
}

export interface CreateProjectResult {
  project: Project;
  githubPublicationError: string | null;
}

export const createProject = (body: NewProject) =>
  post<CreateProjectResult>("/api/projects", body);

export interface PaperHit {
  paperId: string;
  title: string;
  snippet?: string | null;
}

export interface ResolvedPaper {
  paperId: string;
  title?: string | null;
  repoUrl?: string | null;
  repoStars?: number | null;
}

export const searchPapers = (q: string, signal?: AbortSignal) =>
  get<{ papers: PaperHit[] }>(`/api/papers/search?q=${encodeURIComponent(q)}`, signal).then(
    (r) => r.papers,
  );

export type LiteratureSource = import("./orxCommand").LitSource;

export interface LiteratureHit {
  source: LiteratureSource;
  id: string;
  title: string;
  abstract: string;
  publicationDate?: string | null;
  votes?: number;
  citations?: number;
}

export interface LiteratureDiscovery {
  papers: LiteratureHit[];
  sourceErrors: { source: LiteratureSource; error: string }[];
}

export const discoverPapers = (
  q: string,
  source: LiteratureSource | "all" = "all",
  signal?: AbortSignal,
) =>
  get<LiteratureDiscovery>(
    `/api/papers/discover?${new URLSearchParams({ q, source, limit: "8" })}`,
    signal,
  );

export interface DeepLiteratureStatus {
  connected: boolean;
  webUrl: string | null;
  message: string;
}

export interface DeepLiteraturePaper {
  id: string;
  title: string;
  abstract: string;
  authors: string[];
  date: string;
  categories: string[];
  views: number;
  likes: number;
  commentCount: number;
  institution?: string | null;
  githubUrl?: string | null;
  githubStars?: number | null;
  hasBlog: boolean;
}

export interface DeepLiteratureFeed {
  papers: DeepLiteraturePaper[];
  webUrl: string;
  total: number;
  hasMore: boolean;
  offset: number;
}

export const getDeepLiteratureStatus = (signal?: AbortSignal) =>
  get<DeepLiteratureStatus>("/api/deep-literature/status", signal);

export const getDeepLiteraturePapers = (
  q: string,
  tab: "hot" | "new",
  signal?: AbortSignal,
  offset = 0,
) =>
  get<DeepLiteratureFeed>(
    `/api/deep-literature/papers?${new URLSearchParams({ q, tab, limit: "18", offset: String(offset) })}`,
    signal,
  );

/** The signed-in GitHub login, for naming the account a new repo lands on. */
export const githubAccount = (signal?: AbortSignal) => get<{ login: string | null }>("/api/github/account", signal);

export const githubProjectRepoPreview = (name: string, signal?: AbortSignal) =>
  get<{ repo: string }>(`/api/github/project-repo-preview?name=${encodeURIComponent(name)}`, signal);

/** Whether the stored credentials are explicitly confirmed to push to a repo. */
export const repoAccess = (owner: string, repo: string, signal?: AbortSignal) =>
  get<{ canPush: boolean }>(
    `/api/github/repo-access?owner=${encodeURIComponent(owner)}&repo=${encodeURIComponent(repo)}`,
    signal,
  );

/** Resolve an arXiv id / URL to title + linked GitHub repo. */
export const resolvePaper = (id: string, signal?: AbortSignal) =>
  get<{ paper: ResolvedPaper }>(`/api/papers/resolve?id=${encodeURIComponent(id)}`, signal).then(
    (r) => r.paper,
  );

export const updateProject = (projectId: string, body: { runCommand?: string; name?: string }, personal = false) =>
  patch<{ project: Project }>(`/api/projects/${projectId}`, body, personal).then((r) => r.project);

export interface StarterPrompt {
  title: string;
  prompt: string;
}

export interface ProjectStarterPrompts {
  prompts: StarterPrompt[] | null;
  blank: boolean;
}

export const prewarmStarterPrompts = (body: {
  name: string;
  paperId?: string;
  path?: string;
  locale: string;
  starterAgent?: Pick<AgentSelection, "harness" | "model">;
}) => post<{ ok: boolean }>("/api/projects/starter-prompts/prewarm", body);

export const getProjectStarterPrompts = (
  projectId: string,
  harness: HarnessId,
  model: string | null,
  locale: string,
  signal?: AbortSignal,
) =>
  get<ProjectStarterPrompts>(
    `/api/projects/${projectId}/starter-prompts?${new URLSearchParams({ harness, ...(model ? { model } : {}), locale })}`,
    signal,
  );

export const deleteProject = (projectId: string, deleteFolder = false, personal = false) => {
  const scope = workspaceScope(personal);
  return writeResponse(`/api/projects/${projectId}${deleteFolder ? "?deleteFolder=true" : ""}`, { method: "DELETE" }, personal).then(async (r) => {
    if (!r.ok) {
      const body = await r.json().catch(() => null);
      throw new Error(body?.error ?? `delete failed (${r.status})`);
    }
    const result = await r.json() as { ok: boolean; recoveryPath?: string | null };
    if (!isCurrentScope(scope)) throw new DOMException("Workspace changed", "AbortError");
    removeProject(projectId, scope);
    return result;
  });
};

export const listExperiments = (projectId: string, signal?: AbortSignal) =>
  get<{ experiments: Experiment[] }>(`/api/projects/${projectId}/experiments`, signal).then(
    (r) => r.experiments,
  );

export const setExperimentArchived = (id: string, direction: "ancestors" | "descendants" | "only" | "region" | "taskRegion", archived: boolean) =>
  patch<{ ids: string[] }>(`/api/experiments/${id}/archive`, { direction, archived });

export const listRuns = (projectId: string, signal?: AbortSignal) =>
  get<{ runs: Run[] }>(`/api/projects/${projectId}/runs`, signal).then((r) => r.runs);

export interface Instance extends Run {
  projectName?: string;
}

export const listInstances = () =>
  get<{ instances: Instance[] }>("/api/instances").then((r) => r.instances);

export const cancelRun = (runId: string) =>
  post<{ ok: boolean }>(`/api/runs/${runId}/cancel`).then(() => undefined);

export interface LogChunk {
  dataBase64: string;
  nextOffset: number;
  eof: boolean;
}

export const fetchLog = (runId: string, offset: number) =>
  get<LogChunk>(`/api/runs/${runId}/log?offset=${offset}`);

export const getRunDiff = (runId: string, signal?: AbortSignal) =>
  get<DiffPayload>(`/api/runs/${runId}/diff`, signal);

export const getExperimentDiff = (experimentId: string, signal?: AbortSignal) =>
  get<DiffPayload>(`/api/experiments/${experimentId}/diff`, signal);

export interface GitSettings {
  gitVersion: string | null;
  userName: string | null;
  userEmail: string | null;
  ghInstalled: boolean;
  githubAuthenticated: boolean;
}

export const getGitSettings = () => get<GitSettings>("/api/settings/git");

export const saveGitSettings = (body: { userName?: string; userEmail?: string }) =>
  post<GitSettings>("/api/settings/git", body);

export interface LinkedPaper {
  paperId: string;
  title: string | null;
}

export interface Profile {
  researchAreas: string[];
  otherArea: string | null;
  background: string | null;
  papers: LinkedPaper[];
}

export const getProfile = (signal?: AbortSignal) => get<Profile>("/api/settings/profile", signal);

export const setProfile = (body: Profile) => post<Profile>("/api/settings/profile", body);

export interface LitSourcesSettings {
  alphaxiv: boolean;
  openalex: boolean;
  biorxiv: boolean;
  pubmed: boolean;
}

export const getLitSources = (signal?: AbortSignal) =>
  get<LitSourcesSettings>("/api/settings/lit-sources", signal);

export const setLitSources = (body: LitSourcesSettings) =>
  post<LitSourcesSettings>("/api/settings/lit-sources", body);

export interface ProjectDefaultsSettings {
  githubForNewProjects: boolean;
  githubDefaultPromptSeen: boolean;
  ghInstalled: boolean;
  githubAuthenticated: boolean;
}

export const getProjectDefaults = (signal?: AbortSignal) =>
  get<ProjectDefaultsSettings>("/api/settings/projects", signal);

export const setProjectDefaults = (
  githubForNewProjects: boolean,
  githubDefaultPromptSeen?: boolean,
) =>
  post<ProjectDefaultsSettings>("/api/settings/projects", {
    githubForNewProjects,
    ...(githubDefaultPromptSeen === undefined ? {} : { githubDefaultPromptSeen }),
  });

export interface ProjectGitStatus {
  path: string;
  gitVersion: string | null;
  initialized: boolean;
  baselineBranch: string;
  currentBranch: string | null;
  clean: boolean | null;
  remotes: { name: string; url: string }[];
  identity: {
    name: string | null;
    email: string | null;
    nameSource: "local" | "global" | null;
    emailSource: "local" | "global" | null;
  };
  github: {
    ghInstalled: boolean;
    authenticated: boolean;
    enabled: boolean;
    owner: string;
    repo: string;
    url: string | null;
    syncStatus: string | null;
  };
}

export const getProjectGitStatus = (projectId: string, signal?: AbortSignal) =>
  get<ProjectGitStatus>(`/api/projects/${projectId}/git`, signal);

export const initializeProjectGit = (projectId: string) =>
  post<ProjectGitStatus>(`/api/projects/${projectId}/git/init`);

export const enableProjectGithub = (projectId: string) =>
  post<{ project: Project; git: ProjectGitStatus }>(`/api/projects/${projectId}/github`);

export const disableProjectGithub = (projectId: string) =>
  post<{ project: Project; git: ProjectGitStatus }>(`/api/projects/${projectId}/github/disable`);

export const pushProjectGithub = (projectId: string) =>
  post<{ project: Project; git: ProjectGitStatus }>(`/api/projects/${projectId}/github/push`);

export interface TelemetrySettings {
  enabled: boolean;
  preferenceEnabled: boolean;
  locked: boolean;
  reason: string | null;
}

export const getTelemetry = (signal?: AbortSignal) => get<TelemetrySettings>("/api/settings/telemetry", signal);

export const setTelemetry = (enabled: boolean) =>
  post<TelemetrySettings>("/api/settings/telemetry", { enabled });

export type OnboardingStep = "welcome" | "environment" | "profile";
export type FirstActionSurface = "demo" | "project";
export type FirstAction =
  | "starter_click"
  | "typed_prompt"
  | "open_experiment"
  | "open_file"
  | "run_experiment"
  | "create_experiment"
  | "open_settings";

type UiEvent =
  | { name: "demo_welcome_choice"; choice: "explore_demo" | "create_project" | "dismiss" }
  | { name: "onboarding_step_viewed"; step: OnboardingStep }
  | { name: "demo_experiment_started"; kind: "curated" | "run"; experiment: string }
  | { name: "project_starter_clicked"; slot: number }
  | { name: "first_action"; surface: FirstActionSurface; action: FirstAction };

/** Product events raised by the UI. Fire-and-forget: analytics must never
 * surface an error or block the interaction that triggered it. */
export const captureUiEvent = (event: UiEvent): void => {
  void post<{ ok: boolean }>("/api/telemetry/event", event).catch(() => {});
};

export const reportLocale = (locale: string, signal?: AbortSignal) =>
  writeResponse("/api/telemetry/locale", {
    method: "POST",
    signal,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ locale }),
  }).then((r) => json<{ locale: string }>(r));

export function timeAgo(ms: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  const format = new Intl.RelativeTimeFormat(getLocale(), { numeric: "always", style: "narrow" });
  if (s < 60) return format.format(-s, "second");
  const minutes = Math.floor(s / 60);
  if (minutes < 60) return format.format(-minutes, "minute");
  const h = Math.floor(minutes / 60);
  if (h < 24) return format.format(-h, "hour");
  return format.format(-Math.floor(h / 24), "day");
}

/** "42s" / "18m" / "2h 28m" / "1d 4h" — an elapsed duration, not a timestamp. */
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return m.duration_seconds({ value: fmtNumber(s) });
  const minutes = Math.floor(s / 60);
  if (minutes < 60) return m.duration_minutes({ value: fmtNumber(minutes) });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return m.duration_hours_minutes({ hours: fmtNumber(hours), minutes: fmtNumber(minutes % 60) });
  return m.duration_days_hours({ days: fmtNumber(Math.floor(hours / 24)), hours: fmtNumber(hours % 24) });
}

/** Compact byte size, e.g. "512 B", "2.0 KB", "5.3 MB". */
export function fmtBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let u = 0;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u += 1;
  }
  const number = new Intl.NumberFormat(getLocale(), {
    maximumFractionDigits: u === 0 ? 0 : 1,
    minimumFractionDigits: u === 0 ? 0 : 1,
  });
  return `${number.format(u === 0 ? n : v)} ${units[u]}`;
}

/** Compact token count, e.g. 62300 → "62k", 1_200_000 → "1.2M", 940 → "940". */
export function fmtTokens(n: number): string {
  const number = new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 1 });
  if (n < 1000) return number.format(Math.round(n));
  if (n < 999_950) return `${number.format(n / 1000)}k`;
  return `${number.format(n / 1_000_000)}M`;
}

export function shortId(id: string): string {
  return id.length > 10 ? `${id.slice(0, 10)}…` : id;
}

/** The backend kind from a run's `backend` descriptor ("modal_job", "hf_job", …). */
export function backendKind(backend: Run["backend"]): string {
  if (!backend) return "";
  if (typeof backend.kind === "string") return backend.kind;
  if (typeof backend.type === "string") return backend.type;
  return "";
}

/** The flavor / manifest / host that qualifies a backend, if any. */
export function backendDetail(backend: Run["backend"]): string {
  if (!backend) return "";
  if (typeof backend.flavor === "string" && backend.flavor) return backend.flavor;
  if (typeof backend.manifest === "string" && backend.manifest) return backend.manifest;
  if (backendKind(backend) === "ray_job") return "";
  if (typeof backend.namespace === "string" && backend.namespace) {
    const container = backend.sshContainer;
    if (container && typeof container === "object" && "reference" in container && typeof container.reference === "string") {
      return `${backend.namespace} / ${container.reference}`;
    }
    return backend.namespace;
  }
  return "";
}
