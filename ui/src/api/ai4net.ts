import { appHref } from "../appBasePath";
import { get, post } from "./client";

export interface Ai4NetSidecarHealth {
  ok: boolean;
  url?: string;
  simaiDir?: string;
  simaiMounted?: boolean;
  binaries?: {
    replay?: boolean;
    replayDag?: boolean;
    replayFlow?: boolean;
    dagCapabilities?: string;
    flowCapabilities?: string;
  };
  solvers?: {
    highs_milp?: boolean;
    cp_sat?: boolean;
    z3?: boolean;
    official_sccl?: boolean;
    gurobi?: boolean;
  };
  ccModes?: Record<string, string>;
  error?: string;
}

export interface Ai4NetEnvironment {
  ok: boolean;
  architecture?: string;
  sidecar: Ai4NetSidecarHealth;
  llm?: {
    configured: boolean;
    provider?: string;
    model?: string;
    baseUrl?: string;
    source?: string;
  };
  rsiStore?: {
    path?: string;
    totalCards?: number;
    activeCards?: number;
    candidateCards?: number;
    archivedCards?: number;
    sha256?: string;
  };
  supportedCcModes?: Record<string, string>;
  ccModes?: Record<string, string>;
  lbModes?: Record<string, string>;
  capabilities?: string[];
  supportedTopologies?: string[];
  gurobiRequired?: boolean;
}

export interface Ai4NetToolInfo {
  name: string;
  category: string;
  label: string;
  description: string;
  longRunning: boolean;
  inputSchema: Record<string, unknown>;
}

export interface Ai4NetStageStatus {
  id: string;
  label: string;
  completed: boolean;
  artifactCount: number;
}

export interface Ai4NetArtifactItem {
  id: string;
  name: string;
  path: string;
  category: string;
  extension: string;
  size: number;
  updatedAt: number;
}

export interface Ai4NetJobRecord {
  id: string;
  projectId: string;
  kind: string;
  toolName: string;
  argumentsJson: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "interrupted";
  phase?: string | null;
  currentItem?: string | null;
  progressPercent?: number | null;
  message?: string | null;
  pid?: number | null;
  logPath?: string | null;
  resultJson?: string | null;
  errorText?: string | null;
  createdAt: number;
  startedAt?: number | null;
  updatedAt: number;
  finishedAt?: number | null;
}

export interface Ai4NetRsiCard {
  id: string;
  title?: string;
  name?: string;
  status: "active" | "candidate" | "archived" | string;
  kind?: string;
  category?: string;
  summary?: string;
  mechanism?: string;
  principle?: string;
  trigger?: string;
  applicable_topologies?: string[];
  applicable_collectives?: string[];
  evidence?: Record<string, unknown>;
  gatekeeper?: Record<string, unknown>;
  skeptic?: Record<string, unknown>;
  review_note?: string;
  reviewed_at?: string;
  [key: string]: unknown;
}

export interface Ai4NetReviewsPayload {
  sha256: string;
  libraryPath: string;
  summary: {
    total: number;
    active: number;
    candidate: number;
    archived: number;
  };
  cards: Ai4NetRsiCard[];
  snapshots: { name: string; path: string; modifiedAt: number; size: number }[];
  gatekeeperReports: { id: string; name: string; path: string; updatedAt: number }[];
}

export interface Ai4NetLatestDiagnosis {
  path: string;
  contractSha256?: string;
  algorithm?: { source?: string; label?: string; valid?: boolean };
  headline?: {
    measured_us?: number;
    t_lb_us?: number;
    gap_to_lb?: number | null;
    tightest_physical_bound?: string;
    port_jain_fairness?: number;
    pfc_pause_events?: number;
    total_nacks?: number;
  };
  waterfall?: { id: string; label: string; ns: number; us: number; pct: number }[];
  rootCauseCard?: {
    primary_bottleneck?: string;
    primary_description?: string;
    primary_share_pct?: number;
    prescriptions?: {
      priority: string;
      title: string;
      reason: string;
      recommended_tool: string;
      recommended_args: Record<string, unknown>;
    }[];
  };
}

export interface Ai4NetWorkspace {
  projectId: string;
  projectName: string;
  repoPath: string;
  outputRoot: string;
  sessionId?: string | null;
  stages: Ai4NetStageStatus[];
  latestDiagnosis?: Ai4NetLatestDiagnosis | null;
  artifacts: Ai4NetArtifactItem[];
  pendingReviewCount: number;
  activeCardCount: number;
  totalCardCount: number;
  recentRuns: {
    toolName: string;
    at: number;
    status?: string | null;
    success?: boolean;
    message?: string | null;
  }[];
  activeJobs: Ai4NetJobRecord[];
}

export interface Ai4NetArtifactPreview {
  path: string;
  name: string;
  kind: "image" | "table" | "json" | "markdown" | "text" | "binary";
  size: number;
  offset?: number;
  limit?: number;
  totalRows?: number;
  columns?: string[];
  rows?: Record<string, string>[];
  content?: string;
  data?: unknown;
  truncated?: boolean;
}

export const getAi4NetEnvironment = (signal?: AbortSignal) =>
  get<Ai4NetEnvironment>("/api/ai4net/environment", signal);

export const listAi4NetTools = (signal?: AbortSignal) =>
  get<{ tools: Ai4NetToolInfo[] }>("/api/ai4net/tools", signal).then((r) => r.tools);

export const getAi4NetWorkspace = (projectId: string, signal?: AbortSignal) =>
  get<Ai4NetWorkspace>(`/api/ai4net/projects/${encodeURIComponent(projectId)}/workspace`, signal);

export const dispatchAi4NetSession = (
  projectId: string,
  req: { harness?: string; model?: string; prompt?: string; forceNew?: boolean } = {},
) =>
  post<{ session: import("./chat").ChatSession; turnId: string | null; dispatchError: string | null }>(
    `/api/ai4net/projects/${encodeURIComponent(projectId)}/session`,
    req,
  );

export const runAi4NetTool = (projectId: string, tool: string, args: Record<string, unknown>) =>
  post<Record<string, unknown>>(`/api/ai4net/projects/${encodeURIComponent(projectId)}/run`, {
    tool,
    arguments: args,
  });

export const listAi4NetJobs = (projectId: string, signal?: AbortSignal) =>
  get<{ jobs: Ai4NetJobRecord[] }>(
    `/api/ai4net/projects/${encodeURIComponent(projectId)}/jobs`,
    signal,
  ).then((r) => r.jobs);

export const enqueueAi4NetJob = (
  projectId: string,
  tool: string,
  args: Record<string, unknown>,
) =>
  post<{ job: Ai4NetJobRecord }>(
    `/api/ai4net/projects/${encodeURIComponent(projectId)}/jobs`,
    { tool, arguments: args },
  ).then((r) => r.job);

export const cancelAi4NetJob = (projectId: string, jobId: string) =>
  post<{ job: Ai4NetJobRecord }>(
    `/api/ai4net/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/cancel`,
    {},
  ).then((r) => r.job);

export const listAi4NetReviews = (projectId: string, signal?: AbortSignal) =>
  get<Ai4NetReviewsPayload>(
    `/api/ai4net/projects/${encodeURIComponent(projectId)}/reviews`,
    signal,
  );

export const mutateAi4NetCard = (
  projectId: string,
  payload: {
    cardId: string;
    targetStatus: "active" | "candidate" | "archived";
    sha256: string;
    note?: string;
  },
) =>
  post<Ai4NetReviewsPayload & { mutatedCardId?: string }>(
    `/api/ai4net/projects/${encodeURIComponent(projectId)}/reviews/card`,
    payload,
  );

export const rollbackAi4NetKb = (
  projectId: string,
  payload: { snapshot: string; sha256: string },
) =>
  post<Ai4NetReviewsPayload>(
    `/api/ai4net/projects/${encodeURIComponent(projectId)}/kb/rollback`,
    payload,
  );

export const previewAi4NetArtifact = (
  projectId: string,
  path: string,
  offset = 0,
  limit = 50,
  signal?: AbortSignal,
) =>
  get<Ai4NetArtifactPreview>(
    `/api/ai4net/projects/${encodeURIComponent(projectId)}/artifacts/preview?path=${encodeURIComponent(path)}&offset=${offset}&limit=${limit}`,
    signal,
  );

export function ai4NetArtifactFileUrl(projectId: string, path: string): string {
  return appHref(
    `/api/ai4net/projects/${encodeURIComponent(projectId)}/artifacts/file?path=${encodeURIComponent(path)}`,
  );
}
