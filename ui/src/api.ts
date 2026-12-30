export { DEMO_PROJECT_ID, isDemoProjectId, DEMO_MAIN_SESSION_ID, DEMO_FIGURE_SESSION_ID, DEMO_LITERATURE_SESSION_ID, DEMO_EXPERIMENT_LABELS, DEMO_OVERVIEW_ARTIFACT, DEMO_SEEDED_LEAF_IDS, DEMO_RUN_EXPERIMENT_PROMPT } from "./demo";
export { fmtNumber } from "./i18n";

import { fmtNumber } from "./i18n";
import { m } from "./paraglide/messages.js";
import { getLocale } from "./paraglide/runtime.js";
import { isCurrentScope, workspaceScope } from "./queries/client";
import { removeProject } from "./queries/invalidation";
import { projectRequest } from "./readOnlyApi";
import type {
  DiscoverHistoryMeta,
  DiscoverSessionSnapshot,
} from "./product/discoverHistoryStore";
import { withoutResearchLocation, withoutResearchWorkspace, type GlobalWorkspace, type ProjectWorkspace } from "./workspaceState";
import {
  HttpResponseError,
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
export * from "./api/desktop";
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
  hasMetabolomicsWorkspace?: boolean;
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
  /** The `provider/model` paper discovery AI features run on; null follows the configured default. */
  discoverModel?: string | null;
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
  discoverModel?: string;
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
  doi?: string;
  arxivId?: string;
  tldr?: string;
  githubRepo?: string;
  projectUrl?: string;
  oaUrl?: string;
  authors?: string[];
  venue?: string;
  topics?: string[];
  openalexId?: string;
  references?: string[];
  alsoIn?: LiteratureSource[];
  relevanceScore?: number;
  lowRelevance?: boolean;
}

export interface LiteratureDiscovery {
  papers: LiteratureHit[];
  sourceErrors: { source: LiteratureSource; error: string }[];
}

export type DiscoveryScope = "all" | "ai" | "biomed" | "engineering";

export interface DiscoverOptions {
  scope?: DiscoveryScope;
  nocache?: boolean;
  limit?: number;
  exclude?: LiteratureSource[];
}

export const discoverPapers = (
  q: string,
  source: LiteratureSource | "all" = "all",
  signal?: AbortSignal,
  options?: DiscoverOptions,
) => {
  const params = new URLSearchParams({
    q,
    source,
    limit: String(options?.limit ?? 8),
  });
  if (options?.scope) params.set("scope", options.scope);
  if (options?.nocache) params.set("nocache", "1");
  if (options?.exclude?.length) params.set("exclude", options.exclude.join(","));
  return get<LiteratureDiscovery>(`/api/papers/discover?${params}`, signal);
};

export interface DiscoverStreamInitEvent {
  query: string;
  source: LiteratureSource | "all";
  scope: DiscoveryScope;
  sources: LiteratureSource[];
  disabledSources: LiteratureSource[];
}

export interface DiscoverStreamSourceEvent {
  source: LiteratureSource;
  status: "ok" | "error";
  count: number;
  cached: boolean;
  error?: string;
  papers?: LiteratureHit[];
}

export interface DiscoverStreamEnrichmentEvent {
  source: LiteratureSource;
  status: "ok";
  count: number;
  papers: LiteratureHit[];
}

export interface DiscoverStreamHandlers {
  q: string;
  source?: LiteratureSource | "all";
  scope?: DiscoveryScope;
  limit?: number;
  nocache?: boolean;
  signal?: AbortSignal;
  onInit?: (event: DiscoverStreamInitEvent) => void;
  onSource?: (event: DiscoverStreamSourceEvent) => void;
  onEnrichment?: (event: DiscoverStreamEnrichmentEvent) => void;
  onDone?: (event: { total: number }) => void;
}

export async function streamDiscoverPapers({
  q,
  source = "all",
  scope = "all",
  limit = 8,
  nocache = false,
  signal,
  onInit,
  onSource,
  onEnrichment,
  onDone,
}: DiscoverStreamHandlers): Promise<void> {
  const params = new URLSearchParams({ q, source, scope, limit: String(limit) });
  if (nocache) params.set("nocache", "1");
  const response = await projectRequest(`/api/papers/discover/stream?${params}`, {
    signal,
    headers: { accept: "text/event-stream" },
  });
  if (!response.ok || !response.body) {
    const fallback = await json<{ error?: string }>(response).catch(() => null);
    throw new Error(fallback?.error || `HTTP ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const dispatchBlock = (block: string) => {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const parsed = JSON.parse(dataLines.join("\n"));
    if (eventName === "init") onInit?.(parsed as DiscoverStreamInitEvent);
    else if (eventName === "source") onSource?.(parsed as DiscoverStreamSourceEvent);
    else if (eventName === "enrichment") onEnrichment?.(parsed as DiscoverStreamEnrichmentEvent);
    else if (eventName === "done") onDone?.(parsed as { total: number });
  };

  while (true) {
    const { value, done } = await reader.read();
    if (value) {
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary).trim();
        buffer = buffer.slice(boundary + 2);
        if (block) dispatchBlock(block);
        boundary = buffer.indexOf("\n\n");
      }
    }
    if (done) {
      const rest = buffer.trim();
      if (rest) dispatchBlock(rest);
      break;
    }
  }
}

export interface RadarFeedEntry {
  paper: LiteratureHit;
  badgeLabel: string;
  channelKind: "discipline" | "project";
  presetId: string;
  scope: DiscoveryScope;
  searchQuery: string;
  signalReason?: string | null;
}

export interface RadarProjectTab {
  id: string;
  name: string;
  query: string;
  scope: DiscoveryScope;
}

export interface RadarFeedResponse {
  tab: string;
  status: "fresh" | "stale" | "empty";
  refreshing: boolean;
  fetchedAt: number | null;
  searchTarget: {
    query: string;
    scope: DiscoveryScope;
  };
  projects: RadarProjectTab[];
  entries: RadarFeedEntry[];
  sourcesUsed: string[];
  lastError?: string | null;
  nextOffset?: number;
  hasMore?: boolean;
}

export const getPaperRadar = (
  tab = "all",
  signal?: AbortSignal,
  options?: { offset?: number; limit?: number },
) => {
  const params = new URLSearchParams({ tab });
  if (typeof options?.offset === "number" && options.offset > 0) {
    params.set("offset", String(options.offset));
  }
  if (typeof options?.limit === "number" && options.limit > 0) {
    params.set("limit", String(options.limit));
  }
  return get<RadarFeedResponse>(`/api/papers/radar?${params.toString()}`, signal);
};

export const refreshPaperRadar = (tab = "all", signal?: AbortSignal) =>
  post<RadarFeedResponse>(`/api/papers/radar/refresh?tab=${encodeURIComponent(tab)}`, {}, false, false, signal);

export interface GraphNode {
  key: string;
  paperIndex?: number;
  source: LiteratureSource;
  id: string;
  title: string;
  year?: string;
  citations?: number;
  votes?: number;
  clusterId: string;
  clusterLabel: string;
  kind: "topic" | "paper" | "anchor" | "artifact" | "author";
  hasCode: boolean;
  hasOa: boolean;
  artifactType?: "repo" | "benchmark" | "method";
  count?: number;
  url?: string;
  authors?: string[];
  venue?: string;
  oaUrl?: string;
  githubRepo?: string;
  tldr?: string;
  abstractText?: string;
}

export interface GraphEdge {
  id: string;
  source: string;
  target: string;
  kind:
    | "belongs_to"
    | "cites"
    | "co_cited"
    | "shared_author"
    | "shared_topic"
    | "implements"
    | "evaluates_on"
    | "authored"
    | "improves"
    | "compares"
    | "extends"
    | "contrasts";
  weight: number;
  label?: string;
}

export interface TopicCluster {
  id: string;
  label: string;
  count: number;
  representativeKeys: string[];
  paperIndices?: number[];
}

export interface BriefHighlight {
  paperIndex: number;
  title: string;
  citations?: number;
  year?: string;
}

export interface AnchorHighlight {
  id: string;
  source: LiteratureSource;
  title: string;
  year?: string;
  citations?: number;
  citedByCount: number;
  authors?: string[];
  oaUrl?: string;
  venue?: string;
}

export interface DeterministicBrief {
  totalPapers: number;
  openSourceCount: number;
  openAccessCount: number;
  anchorCount: number;
  clusterMode?: "llm" | "deterministic";
  anchors?: AnchorHighlight[];
  topCited?: BriefHighlight;
  newest?: BriefHighlight;
  clusters: TopicCluster[];
}

export interface PaperGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  clusters: TopicCluster[];
}

export interface BuildGraphResponse {
  graph: PaperGraph;
  summary: DeterministicBrief;
}

export const buildPaperGraph = (papers: LiteratureHit[], query?: string, signal?: AbortSignal) =>
  post<BuildGraphResponse>("/api/papers/graph", { papers, query, resolveAnchors: false }, false, false, signal);

export interface EnrichGraphResponse {
  configured: boolean;
  model?: string;
  message?: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
}

export const enrichPaperGraph = (
  query: string,
  papers: LiteratureHit[],
  signal?: AbortSignal,
  model?: string,
) =>
  post<EnrichGraphResponse>(
    "/api/papers/graph/enrich",
    model ? { query, papers, model } : { query, papers },
    false,
    false,
    signal,
  );

export interface SnowballResponse {
  workId: string | null;
  citations: LiteratureHit[];
  references: LiteratureHit[];
  related: LiteratureHit[];
}

export const fetchPaperSnowball = (
  params: { id?: string; doi?: string; arxivId?: string; title?: string; limit?: number },
  signal?: AbortSignal,
) => {
  const qs = new URLSearchParams();
  if (params.id) qs.set("id", params.id);
  if (params.doi) qs.set("doi", params.doi);
  if (params.arxivId) qs.set("arxivId", params.arxivId);
  if (params.title) qs.set("title", params.title);
  if (params.limit) qs.set("limit", String(params.limit));
  return get<SnowballResponse>(`/api/papers/snowball?${qs}`, signal);
};

export interface BriefMetaEvent {
  configured: boolean;
  origin?: string;
  provider?: string;
  model?: string;
  modelId?: string;
  label?: string;
  summary: DeterministicBrief;
  citedPapers: { index: number; source: LiteratureSource; id: string; title: string }[];
}

export interface BriefCitationItem {
  sourceId?: string;
  quoteStatus?: "matched" | "unquoted" | "mismatch" | "paper";
  matchedQuote?: string | null;
  num: number;
  paperIndex: number;
  paperId: string;
  paperTitle: string;
  page: number;
  lineStart: number;
  lineEnd: number;
  basis: string;
  excerpt: string;
  lines: string[];
}

export interface BriefFulltextProgress {
  done: number;
  total: number;
  fulltext: number;
  abstract: number;
}

export async function streamDiscoverBrief({
  query,
  papers,
  clusters,
  model,
  signal,
  onMeta,
  onProgress,
  onStage,
}: {
  query: string;
  papers: LiteratureHit[];
  clusters?: TopicCluster[];
  model?: string;
  signal?: AbortSignal;
  onMeta?: (meta: BriefMetaEvent) => void;
  onStage?: (message: string) => void;
  onProgress?: (info: BriefFulltextProgress) => void;
}): Promise<{ briefText: string; citations: BriefCitationItem[]; publicationVersion: 1 } | null> {
  const response = await projectRequest("/api/papers/discover/brief", {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({
      query, papers, model,
      clusters: clusters?.every((c) => c.paperIndices?.length)
        ? clusters.map(({ label, paperIndices }) => ({ label, paperIndices }))
        : undefined,
    }),
  });
  if (!response.ok || !response.body) {
    const fallback = await json<{ error?: string }>(response).catch(() => null);
    throw new Error(fallback?.error || `HTTP ${response.status}`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let briefText = "";
  let citations: BriefCitationItem[] = [];
  let published = false;
  let finished = false;

  const dispatchBlock = (block: string) => {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return;
    if (finished) return;
    const parsed = JSON.parse(dataLines.join("\n"));
    if (eventName === "meta") onMeta?.(parsed as BriefMetaEvent);
    else if (eventName === "delta" && typeof parsed.text === "string") briefText += parsed.text;
    else if (eventName === "stage" && typeof parsed.message === "string") onStage?.(parsed.message);
    else if (eventName === "progress") onProgress?.(parsed as BriefFulltextProgress);
    else if (eventName === "citations" && Array.isArray(parsed.items)) {
      citations = parsed.items;
    } else if (eventName === "done") {
      finished = true;
      published = parsed.mode === "llm" && parsed.publicationVersion === 1;
    }
  };

  while (true) {
    const { value, done } = await reader.read();
    if (value) {
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary).trim();
        buffer = buffer.slice(boundary + 2);
        if (block) dispatchBlock(block);
        boundary = buffer.indexOf("\n\n");
      }
    }
    if (done) {
      const rest = buffer.trim();
      if (rest) dispatchBlock(rest);
      break;
    }
  }
  if (!finished) throw new Error("生成中断，请重试。");
  return published ? { briefText, citations, publicationVersion: 1 } : null;
}

export interface QuickSummaryResponse {
  configured: boolean;
  zhTldr?: string;
  zhAbstract?: string;
  tags?: string[];
  message?: string;
}

export const fetchPaperQuickSummary = (
  body: { title: string; abstractText: string; tldr?: string; model?: string },
  signal?: AbortSignal,
) => post<QuickSummaryResponse>("/api/papers/quick-summary", body, false, false, signal);

export interface SemanticClusterItem {
  id: string;
  label: string;
  count: number;
  paperIndices: number[];
}

export interface SemanticClustersResponse {
  configured: boolean;
  model?: string;
  clusters: SemanticClusterItem[];
}

export const fetchSemanticClusters = (
  papers: LiteratureHit[],
  query?: string,
  signal?: AbortSignal,
  model?: string,
) =>
  post<SemanticClustersResponse>(
    "/api/papers/clusters",
    model ? { papers, query, model } : { papers, query },
    false,
    false,
    signal,
  );

export interface BatchTldrResponse {
  configured: boolean;
  model?: string;
  items: Record<string, string>;
  message?: string;
}

export const fetchBatchPaperTldr = (
  papers: { key: string; title: string; abstractText: string; tldr?: string }[],
  query?: string,
  signal?: AbortSignal,
  model?: string,
) =>
  post<BatchTldrResponse>(
    "/api/papers/batch-tldr",
    model ? { papers, query, model } : { papers, query },
    false,
    false,
    signal,
  );

export interface RewriteQueryResponse {
  configured: boolean;
  model?: string;
  needsRewrite: boolean;
  reason?: string;
  englishQuery: string;
  booleanQuery: string;
  suggestedScope?: DiscoveryScope;
  keywords: string[];
}

export const rewriteDiscoverQuery = (
  query: string,
  scope?: DiscoveryScope,
  signal?: AbortSignal,
  model?: string,
) =>
  post<RewriteQueryResponse>(
    "/api/papers/rewrite-query",
    model ? { query, scope, model } : { query, scope },
    false,
    false,
    signal,
  );

export interface ComparePaperRow {
  paperIndex: number;
  title: string;
  coreProblem: string;
  architecture: string;
  benchmarks: string;
  gains: string;
  limitations: string;
}

export interface ComparePapersResponse {
  configured: boolean;
  model?: string;
  message?: string;
  rows: ComparePaperRow[];
  synthesis: string;
  markdown: string;
}

export const comparePapers = (
  query: string,
  papers: LiteratureHit[],
  signal?: AbortSignal,
  model?: string,
) =>
  post<ComparePapersResponse>(
    "/api/papers/compare",
    model ? { query, papers, model } : { query, papers },
    false,
    false,
    signal,
  );

export const fetchServerDiscoverHistory = (
  ownerKey: string,
  signal?: AbortSignal,
): Promise<DiscoverHistoryMeta[]> =>
  get<{ items: DiscoverHistoryMeta[] }>(
    `/api/papers/history?owner=${encodeURIComponent(ownerKey)}`,
    signal,
  ).then((r) => (Array.isArray(r.items) ? r.items : []));

export const fetchServerDiscoverHistorySnapshot = async (
  ownerKey: string,
  id: string,
  signal?: AbortSignal,
): Promise<DiscoverSessionSnapshot | null> => {
  try {
    const qs = new URLSearchParams({ owner: ownerKey, id }).toString();
    const res = await get<{ snapshot?: DiscoverSessionSnapshot }>(
      `/api/papers/history/item?${qs}`,
      signal,
    );
    return res?.snapshot ?? null;
  } catch (err) {
    if (err instanceof HttpResponseError && err.status === 404) {
      return null;
    }
    throw err;
  }
};

export const saveServerDiscoverHistory = (
  ownerKey: string,
  meta: DiscoverHistoryMeta,
  snapshot: DiscoverSessionSnapshot,
): Promise<DiscoverHistoryMeta[]> =>
  post<{ items: DiscoverHistoryMeta[] }>(
    "/api/papers/history",
    { ownerKey, meta, snapshot },
    false,
    false,
  ).then((r) => (Array.isArray(r.items) ? r.items : []));

export const deleteServerDiscoverHistory = async (
  ownerKey: string,
  id: string,
): Promise<DiscoverHistoryMeta[]> => {
  const qs = new URLSearchParams({ owner: ownerKey, id }).toString();
  const res = await writeResponse(
    `/api/papers/history/item?${qs}`,
    { method: "DELETE" },
    false,
  );
  if (!res.ok) {
    throw new Error(`delete discover history failed (${res.status})`);
  }
  const data = (await res.json()) as { items?: DiscoverHistoryMeta[] };
  return Array.isArray(data.items) ? data.items : [];
};

// ---- 论文证据表（内容级抽取） ----

export interface ExtractionColumnDef {
  key: string;
  label: string;
  desc?: string;
}

export interface ExtractionRun {
  id: string;
  discoverHistoryId: string;
  query: string;
  columnsJson: string;
  status: "pending" | "running" | "done" | "failed";
  error: string;
  paperCount: number;
  createdAt: number;
  updatedAt: number;
  papersJson?: string;
}

/** 每篇论文在任务中的抽取状态（全文 / 仅摘要 / 未获取全文 / 失败）。 */
export interface ExtractionPaperState {
  paperId: string;
  status: "pending" | "fulltext" | "abstract" | "no_fulltext" | "failed";
  basis: string;
  detail: string;
}

export interface ExtractionRunDetail extends ExtractionRun {
  papers?: LiteratureHit[];
  paperStates?: ExtractionPaperState[];
}

export interface ExtractionRecord {
  id: string;
  runId: string;
  paperSource: string;
  paperId: string;
  paperTitle: string;
  sample: string;
  indicator: string;
  valueRaw: string;
  unitRaw: string;
  medium: string;
  method: string;
  technique: string;
  page: number;
  lineStart: number;
  lineEnd: number;
  excerpt: string;
  verifyStatus: "verified" | "unverified";
  /** 泛化列值对象（新后端直接下发）；老数据只有 valuesJson 字符串。 */
  values?: Record<string, string>;
  valuesJson?: string;
  /** fulltext = PDF 页码，xml = 正文段号，abstract = 仅摘要。 */
  evidenceBasis?: string;
  packageId?: string;
  sourceId?: string;
  /** 归属判定：本文自己的观测 / 引述他人研究 / 未判定。 */
  provenance?: string;
  createdAt: number;
}

export interface PaperCacheStats {
  bytes: number;
  limitBytes: number;
  documents: number;
}

export interface ExtractionFulltextStatusItem {
  id: string;
  status: "ready" | "available" | "maybe" | "unpaywall" | "unknown" | string;
  pdfUrl?: string | null;
}

export const fetchExtractionFulltextStatus = (papers: LiteratureHit[], signal?: AbortSignal) =>
  post<{ items?: ExtractionFulltextStatusItem[]; cache?: PaperCacheStats | null }>(
    "/api/extractions/fulltext-status",
    { papers },
    false,
    false,
    signal,
  ).then((r) => ({ items: Array.isArray(r.items) ? r.items : [], cache: r.cache ?? null }));

export const createExtraction = (input: {
  htmlByPaper?: Record<string, string>;
  refreshFulltext?: boolean;
  ownerKey: string;
  query: string;
  papers: LiteratureHit[];
  columns?: ExtractionColumnDef[];
}) =>
  post<ExtractionRunDetail>(
    "/api/extractions",
    {
      ownerKey: input.ownerKey,
      query: input.query,
      papers: input.papers,
      htmlByPaper: input.htmlByPaper,
      refreshFulltext: input.refreshFulltext,
      columnsJson: input.columns && input.columns.length > 0 ? JSON.stringify(input.columns) : "[]",
    },
    false,
    false,
  );

export const listExtractions = (ownerKey: string, signal?: AbortSignal) =>
  get<{ runs?: ExtractionRun[] }>(
    `/api/extractions?${new URLSearchParams({ owner: ownerKey }).toString()}`,
    signal,
  ).then((r) => (Array.isArray(r.runs) ? r.runs : []));

export const getExtraction = (ownerKey: string, id: string, signal?: AbortSignal) =>
  get<ExtractionRunDetail>(
    `/api/extractions/item?${new URLSearchParams({ owner: ownerKey, id }).toString()}`,
    signal,
  );

export const listExtractionRecords = (
  ownerKey: string,
  runId: string,
  signal?: AbortSignal,
) =>
  get<{ records?: ExtractionRecord[] }>(
    `/api/extractions/records?${new URLSearchParams({ owner: ownerKey, runId }).toString()}`,
    signal,
  ).then((r) => (Array.isArray(r.records) ? r.records : []));

export const deleteExtraction = async (
  ownerKey: string,
  id: string,
): Promise<boolean> => {
  const res = await writeResponse(
    `/api/extractions/item?${new URLSearchParams({ owner: ownerKey, id }).toString()}`,
    { method: "DELETE" },
    false,
  );
  if (!res.ok) {
    throw new Error(`delete extraction failed (${res.status})`);
  }
  const data = (await res.json()) as { deleted?: boolean };
  return data.deleted === true;
};

/** 大白话 → AI 自动定列（结合论文标题上下文）。 */
export const deriveExtractionColumns = (request: string, context?: string) =>
  post<{ columns?: ExtractionColumnDef[] }>(
    "/api/extractions/derive",
    { request, context: context ?? null },
    false,
    false,
  ).then((r) => (Array.isArray(r.columns) ? r.columns : []));

export interface ExtractionRecordSource {
  paperTitle: string;
  page: number;
  lineStart: number;
  lineEnd: number;
  excerpt: string;
  lines: string[];
}

/** 看原文：按记录坐标取抽取时留存的那一页文本。 */
export const getExtractionRecordSource = (
  ownerKey: string,
  runId: string,
  recordId: string,
  signal?: AbortSignal,
) =>
  get<ExtractionRecordSource>(
    `/api/extractions/source?${new URLSearchParams({ owner: ownerKey, runId, recordId }).toString()}`,
    signal,
  );

/** 导出 CSV（整页跳转下载，走当前登录态）。 */
export const extractionExportUrl = (ownerKey: string, runId: string) =>
  `/api/extractions/export?${new URLSearchParams({ owner: ownerKey, runId }).toString()}`;

export const clearServerDiscoverHistory = async (ownerKey: string): Promise<void> => {
  const qs = new URLSearchParams({ owner: ownerKey }).toString();
  const res = await writeResponse(
    `/api/papers/history?${qs}`,
    { method: "DELETE" },
    false,
  );
  if (!res.ok) {
    throw new Error(`clear discover history failed (${res.status})`);
  }
};

export interface DiscoverModelOption {
  id: string;
  provider: string;
  providerName: string;
  model: string;
  label: string;
  origin: "platform-gateway" | "opencode" | "local-models" | "env";
  isFree: boolean;
  isDefault: boolean;
  isDiscoverDefault: boolean;
}

export interface DiscoverLlmSettings {
  defaultModel: string | null;
  platformDefaultModel: string | null;
  discoverDefaultModel: string | null;
  models: DiscoverModelOption[];
  effective: {
    configured: boolean;
    origin: "platform-gateway" | "opencode" | "local-models" | "env" | null;
    provider: string | null;
    model: string | null;
    modelId: string | null;
    label: string | null;
  };
}

export const getDiscoverLlmSettings = (signal?: AbortSignal) =>
  get<DiscoverLlmSettings>("/api/settings/discover-llm", signal);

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
  semanticscholar: boolean;
  huggingface: boolean;
  europepmc: boolean;
  dblp: boolean;
  crossref: boolean;
  core: boolean;
  unpaywall: boolean;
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

export interface PlatformGatewayStatus {
  connected: boolean;
  accountUrl: string | null;
  user: { id: string; email: string; name: string; isAdmin?: boolean } | null;
  deepLiteratureUrl: string | null;
  gatewayEnabled: boolean;
  modelCount: number;
  syncedAtMs: number | null;
  offline?: boolean;
  lastError?: string | null;
  nodeId?: string | null;
  expiresAt?: string | null;
  hasRefreshToken?: boolean;
}

export interface LocalSoftwareStatus {
  id: string;
  name: string;
  ready: boolean;
  path: string | null;
  version: string | null;
  source: "override" | "env" | "registry" | "scan" | "path" | "missing";
  hint: string;
  guiOnlyPath?: string | null;
}

export interface DiskVolumeInfo {
  mountPoint: string;
  totalBytes: number;
  availableBytes: number;
}

export interface LocalHardwareInfo {
  os: string;
  arch: string;
  hostname: string;
  cpuCores: number;
  totalMemoryBytes: number | null;
  availableMemoryBytes: number | null;
  volumes: DiskVolumeInfo[];
}

export interface AuthorizedRoot {
  id: string;
  path: string;
  label: string;
  ownerUserId?: string | null;
  addedAt: number;
}

export interface DiscoveredDataset {
  rootId: string;
  path: string;
  name: string;
  rawCount: number;
  mzmlCount: number;
  msdialCount: number;
  totalBytes: number;
  volumeAvailableBytes: number | null;
  spaceSufficient: boolean;
  recommendedStart: string;
}

export interface MspFileStatus {
  name: string;
  present: boolean;
  sizeBytes?: number | null;
}

export interface MetabolomicsDatabaseStatus {
  path: string | null;
  source: "override" | "env" | "bundled" | "missing";
  mspReady: boolean;
  requiredMspCount: number;
  presentMspCount: number;
  mspFiles: MspFileStatus[];
  hsaPathwayReady: boolean;
}

export interface LocalServiceManifest {
  nodeId: string;
  appVersion: string;
  hostname: string;
  os: string;
  arch: string;
  accountConnected: boolean;
  accountUserId: string | null;
  accountEmail: string | null;
  accountUrl: string;
  offline: boolean;
  unownedProjectCount: number;
  hardware: LocalHardwareInfo;
  software: LocalSoftwareStatus[];
  database?: MetabolomicsDatabaseStatus;
  authorizedRoots: AuthorizedRoot[];
  discoveredDatasets: DiscoveredDataset[];
  scannedAtMs: number;
}

export interface LocalDeviceInfo {
  id: string;
  nodeId: string | null;
  deviceName: string;
  os: string | null;
  arch: string | null;
  appVersion: string | null;
  online: boolean;
  current: boolean;
  expired?: boolean;
  lastUsedAt: string | null;
  lastHeartbeatAt: string | null;
  expiresAt: string;
  createdAt: string;
  capabilities?: CloudLocalNode["capabilities"] | null;
  projectsCount?: number;
  activeJobsCount?: number;
}

export interface HistoryIndexEntry {
  id: string;
  sourceKind: "cloud" | "local";
  nodeId: string | null;
  nodeDeviceName?: string | null;
  workspaceId: string | null;
  externalRef: string;
  title: string;
  domain: string;
  status: string;
  summary: Record<string, unknown>;
  hasReport: boolean;
  reportMarkdown?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CloudLocalNode {
  id: string;
  deviceName: string;
  os: string;
  arch: string;
  appVersion: string;
  online: boolean;
  lastHeartbeatAt: string;
  capabilities: {
    cpuCores?: number;
    totalMemoryBytes?: number | null;
    availableMemoryBytes?: number | null;
    datasetCount?: number;
    software?: { id: string; name: string; ready: boolean; source: string }[];
  };
  projectsSummary: { id: string; name: string; updatedAt: number }[];
  activeJobs: {
    id: string;
    projectId: string;
    toolName: string;
    status: string;
    phase: string;
    currentItem: string;
    updatedAt: number;
  }[];
}

export const getPlatformGateway = (signal?: AbortSignal) =>
  get<PlatformGatewayStatus>("/api/platform-gateway", signal);

export const connectPlatformGateway = (req: {
  accountUrl: string;
  token: string;
  user?: { id: string; email: string; name: string; isAdmin?: boolean };
  deepLiteratureUrl?: string | null;
}) => post<PlatformGatewayStatus>("/api/platform-gateway/connect", req);

export const refreshPlatformGateway = () =>
  post<PlatformGatewayStatus>("/api/platform-gateway/refresh");

export const disconnectPlatformGateway = () =>
  writeResponse("/api/platform-gateway", { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r));

export const authorizePlatformGateway = (req: {
  accountUrl?: string;
  deviceName?: string;
  openInSystemBrowser?: boolean;
} = {}) => post<{ authorizeUrl: string; openedInBrowser?: boolean }>("/api/platform-gateway/authorize", req);

export const updatePlatformAccountUrl = (accountUrl: string | null) =>
  writeResponse("/api/platform-gateway/account-url", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ accountUrl }),
  }).then((r) => json<{ accountUrl: string }>(r));

export const getPlatformGatewayHistory = (signal?: AbortSignal) =>
  get<{ items: HistoryIndexEntry[] }>("/api/platform-gateway/history", signal).then((r) => r.items);

export const deletePlatformGatewayHistory = (id: string) =>
  writeResponse(`/api/platform-gateway/history/${encodeURIComponent(id)}`, { method: "DELETE" }).then((r) =>
    json<{ ok: boolean }>(r),
  );

export const getPlatformGatewayDevices = (signal?: AbortSignal) =>
  get<{ devices: LocalDeviceInfo[] }>("/api/platform-gateway/devices", signal).then((r) => r.devices);

export const revokePlatformGatewayDevice = (id: string) =>
  writeResponse(`/api/platform-gateway/devices/${encodeURIComponent(id)}`, {
    method: "DELETE",
  }).then((r) => json<{ ok: boolean; revokedCurrent?: boolean }>(r));

export const getLocalServiceManifest = (signal?: AbortSignal) =>
  get<LocalServiceManifest>("/api/local-service/manifest", signal);

export const rescanLocalService = () =>
  post<LocalServiceManifest>("/api/local-service/scan", {});

export const setLocalSoftwarePath = (id: string, path: string | null) =>
  writeResponse(`/api/local-service/software/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
  }).then((r) => json<{ software: LocalSoftwareStatus[] }>(r));

export const setLocalDatabaseDir = (path: string | null) =>
  writeResponse("/api/local-service/database", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
  }).then((r) => json<{ database: MetabolomicsDatabaseStatus }>(r));

export const addAuthorizedRoot = (path: string, label?: string) =>
  post<{ roots: AuthorizedRoot[]; datasets: DiscoveredDataset[] }>("/api/local-service/roots", {
    path,
    label,
  });

export const removeAuthorizedRoot = (id: string) =>
  writeResponse(`/api/local-service/roots/${encodeURIComponent(id)}`, { method: "DELETE" }).then((r) =>
    json<{ roots: AuthorizedRoot[]; datasets: DiscoveredDataset[] }>(r),
  );

export const claimUnownedProjects = () =>
  post<{ claimed: number }>("/api/local-service/projects/claim-unowned", {});

export async function getCloudLocalNodes(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<CloudLocalNode[]> {
  const url = baseUrl ? `${baseUrl.replace(/\/$/, "")}/api/platform/local-nodes` : "/api/platform/local-nodes";
  const res = await fetch(url, { credentials: "include", cache: "no-store", signal });
  if (!res.ok) throw new Error(`加载本地节点失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { nodes?: CloudLocalNode[] };
  return data.nodes ?? [];
}

export async function getCloudLocalDevices(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<LocalDeviceInfo[]> {
  const url = baseUrl
    ? `${baseUrl.replace(/\/$/, "")}/api/platform/local-client/devices`
    : "/api/platform/local-client/devices";
  const res = await fetch(url, { credentials: "include", cache: "no-store", signal });
  if (!res.ok) throw new Error(`加载已绑定设备失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { devices?: LocalDeviceInfo[] };
  return data.devices ?? [];
}

export async function revokeCloudLocalDevice(baseUrl: string, id: string): Promise<void> {
  const url = baseUrl
    ? `${baseUrl.replace(/\/$/, "")}/api/platform/local-client/devices/${encodeURIComponent(id)}`
    : `/api/platform/local-client/devices/${encodeURIComponent(id)}`;
  const res = await fetch(url, { method: "DELETE", credentials: "include" });
  if (!res.ok) throw new Error(`吊销设备失败（HTTP ${res.status}）`);
}

export async function getCloudHistoryIndex(
  baseUrl: string,
  signal?: AbortSignal,
): Promise<HistoryIndexEntry[]> {
  const url = baseUrl ? `${baseUrl.replace(/\/$/, "")}/api/platform/history-index` : "/api/platform/history-index";
  const res = await fetch(url, { credentials: "include", cache: "no-store", signal });
  if (!res.ok) throw new Error(`加载云端历史失败（HTTP ${res.status}）`);
  const data = (await res.json()) as { items?: HistoryIndexEntry[] };
  return data.items ?? [];
}

export async function deleteCloudHistoryIndex(baseUrl: string, id: string): Promise<void> {
  const url = baseUrl
    ? `${baseUrl.replace(/\/$/, "")}/api/platform/history-index/${encodeURIComponent(id)}`
    : `/api/platform/history-index/${encodeURIComponent(id)}`;
  const res = await fetch(url, { method: "DELETE", credentials: "include" });
  if (!res.ok) throw new Error(`删除历史记录失败（HTTP ${res.status}）`);
}

export const getPlatformGatewayQuota = (signal?: AbortSignal) =>
  get<{
    enabled?: boolean;
    period: string;
    timezone: string;
    monthlyLimit: number;
    used: number;
    reserved: number;
    available: number;
  }>("/api/platform-gateway/quota", signal);
