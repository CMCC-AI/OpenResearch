import { appHref } from "../appBasePath";
import { get, json, post, writeResponse } from "./client";

export interface MetabolomicsEnvironment {
  architecture: string;
  isX86_64: boolean;
  platform: string;
  executionMode: "local" | "x86_64-docker";
  containerImage: string;
  python: { version: string; executable: string; scientificDeps: boolean };
  converters: {
    thermoNativeReady: boolean;
    thermoPath: string | null;
    msconvertLocalReady: boolean;
    pwizWineContainerImage: string | null;
    supportedRawExtensions: string[];
  };
  msdial: {
    ready: boolean;
    path: string | null;
    methodsReady: boolean;
    mspLibrariesReady: boolean;
    mspDetails: Record<string, boolean>;
    mspFiles?: Record<string, boolean>;
  };
  pathway: {
    rscriptReady: boolean;
    rscriptPath: string | null;
    rVersion?: string | null;
    metaboAnalystRReady: boolean;
    metaboAnalystRVersion?: string | null;
    metaboAnalystRVersionWarning?: string | null;
    hsaLibraryReady: boolean;
  };
  paths: {
    projectRoot: string;
    outputRoot: string;
    databaseRoot: string;
    inputRoots: string[];
  };
}

export interface MetabolomicsScanResult {
  directory: string;
  recommendedStart: "qc_preprocessing" | "msdial_annotation" | "raw_conversion" | "unknown";
  recommendedLabel: string;
  counts: { raw: number; mzml: number; msdialArtifacts: number; unsupported: number };
  rawItems: { name: string; path: string; extension: string; isDirectory: boolean; kind: string; sizeBytes: number }[];
  mzmlItems: { name: string; path: string; sizeBytes: number }[];
  msdialArtifacts: { name: string; path: string; isDirectory?: boolean; sizeBytes?: number }[];
  unsupportedItems: { name: string; reason: string }[];
}

export interface MetabolomicsMount {
  path: string;
  label: string;
  addedAt: number;
  scanSummary?: MetabolomicsScanResult | null;
}

export interface MetabolomicsStage {
  id: string;
  title: string;
  status: "completed" | "running" | "failed" | "needs_review" | "pending";
  requiresReview: boolean;
  reviewed: boolean;
  outputDir: string | null;
  hint: string;
  detail?: string | null;
}

export interface MetabolomicsReviewSummary {
  id: string;
  kind: "metadata" | "pathway" | "identity" | "knowledge";
  title: string;
  name: string;
  path: string;
  total: number;
  pendingCount: number;
  alreadyApproved: boolean;
  sha256: string;
  updatedAt: number;
}

export interface MetabolomicsReviewDocument extends MetabolomicsReviewSummary {
  columns: string[];
  editableColumns: string[];
  rows: string[][];
  offset: number;
  limit: number;
  validation: Record<string, unknown> | null;
  validCandidateRows?: number[];
  message?: string;
  audit: {
    id: string;
    action: string;
    reviewer: string;
    at: string;
    beforeSha256: string;
    afterSha256: string;
    backupPath: string;
  }[];
}

export interface MetabolomicsArtifactItem {
  id: string;
  name: string;
  path: string;
  extension: string;
  size: number;
  updatedAt: number;
  source?: "outputs" | "workspace";
}

export interface MetabolomicsWorkspace {
  projectId: string;
  projectName: string;
  repoPath: string;
  outputRoot: string;
  sessionId: string | null;
  mounts: MetabolomicsMount[];
  stages: MetabolomicsStage[];
  reviews: MetabolomicsReviewSummary[];
  artifacts: MetabolomicsArtifactItem[];
  recentRuns: { toolName: string; at: number; status: string; success: boolean; message: string }[];
  activeJobs?: MetabolomicsJobRecord[];
}

export interface MetabolomicsToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface MetabolomicsJobRecord {
  id: string;
  projectId: string;
  ownerUserId?: string | null;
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

export type MetabolomicsArtifactPreview =
  | { kind: "table"; columns: string[]; rows: string[][]; truncated: boolean; hasMore: boolean; offset: number; limit: number }
  | { kind: "text"; text: string; truncated: boolean; format: "markdown" | "plain" }
  | { kind: "image"; path: string; name: string }
  | { kind: "download"; message: string; path: string };

export const getMetabolomicsEnvironment = (signal?: AbortSignal) =>
  get<MetabolomicsEnvironment>("/api/metabolomics/environment", signal);

export const listMetabolomicsTools = (signal?: AbortSignal) =>
  get<{ tools: MetabolomicsToolSpec[] }>("/api/metabolomics/tools", signal).then((r) => r.tools);

export const scanMetabolomicsDirectory = (path: string, projectId?: string) =>
  post<MetabolomicsScanResult>("/api/metabolomics/scan", { path, projectId });

export const getMetabolomicsWorkspace = (projectId: string, signal?: AbortSignal) =>
  get<MetabolomicsWorkspace>(`/api/metabolomics/projects/${encodeURIComponent(projectId)}/workspace`, signal);

export const mountMetabolomicsDataset = (projectId: string, path: string, label?: string) =>
  post<MetabolomicsWorkspace>(`/api/metabolomics/projects/${encodeURIComponent(projectId)}/mounts`, { path, label });

export const unmountMetabolomicsDataset = (projectId: string, path: string) =>
  writeResponse(`/api/metabolomics/projects/${encodeURIComponent(projectId)}/mounts`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path }),
  }).then((r) => json<MetabolomicsWorkspace>(r));

export const dispatchMetabolomicsSession = (
  projectId: string,
  req: { harness?: string; model?: string; prompt?: string; forceNew?: boolean } = {},
) =>
  post<{ session: import("./chat").ChatSession; turnId: string | null; dispatchError: string | null }>(
    `/api/metabolomics/projects/${encodeURIComponent(projectId)}/session`,
    req,
  );

export const runMetabolomicsTool = (projectId: string, tool: string, args: Record<string, unknown>) =>
  post<Record<string, unknown>>(`/api/metabolomics/projects/${encodeURIComponent(projectId)}/run`, {
    tool,
    arguments: args,
  });

export const listMetabolomicsJobs = (projectId: string, signal?: AbortSignal) =>
  get<{ jobs: MetabolomicsJobRecord[] }>(
    `/api/metabolomics/projects/${encodeURIComponent(projectId)}/jobs`,
    signal,
  ).then((r) => r.jobs);

export const enqueueMetabolomicsJob = (
  projectId: string,
  tool: string,
  args: Record<string, unknown>,
  ignoreSpaceWarning = false,
) =>
  post<{ job: MetabolomicsJobRecord }>(
    `/api/metabolomics/projects/${encodeURIComponent(projectId)}/jobs`,
    { tool, arguments: args, ignoreSpaceWarning },
  ).then((r) => r.job);

export const cancelMetabolomicsJob = (projectId: string, jobId: string) =>
  post<{ job: MetabolomicsJobRecord }>(
    `/api/metabolomics/projects/${encodeURIComponent(projectId)}/jobs/${encodeURIComponent(jobId)}/cancel`,
    {},
  ).then((r) => r.job);

export const archiveMetabolomicsSummary = (
  projectId: string,
  payload: { title?: string; note?: string } = {},
) =>
  post<{ item: import("../api").HistoryIndexEntry }>(
    `/api/metabolomics/projects/${encodeURIComponent(projectId)}/archive-summary`,
    payload,
  ).then((r) => r.item);

export const listMetabolomicsReviews = (projectId: string, signal?: AbortSignal) =>
  get<{ reviews: MetabolomicsReviewSummary[] }>(
    `/api/metabolomics/projects/${encodeURIComponent(projectId)}/reviews`,
    signal,
  ).then((r) => r.reviews);

export const getMetabolomicsReview = (
  projectId: string,
  fileId: string,
  offset = 0,
  limit = 50,
  signal?: AbortSignal,
) =>
  get<MetabolomicsReviewDocument>(
    `/api/metabolomics/projects/${encodeURIComponent(projectId)}/reviews/${encodeURIComponent(fileId)}?offset=${offset}&limit=${limit}`,
    signal,
  );

export const saveMetabolomicsReview = (
  projectId: string,
  fileId: string,
  sha256: string,
  edits: { row: number; changes: Record<string, string> }[],
) =>
  post<MetabolomicsReviewDocument>(
    `/api/metabolomics/projects/${encodeURIComponent(projectId)}/reviews/${encodeURIComponent(fileId)}/save`,
    { sha256, edits },
  );

export const validateMetabolomicsReview = (projectId: string, fileId: string, sha256: string) =>
  post<MetabolomicsReviewDocument>(
    `/api/metabolomics/projects/${encodeURIComponent(projectId)}/reviews/${encodeURIComponent(fileId)}/validate`,
    { sha256 },
  );

export const approveMetabolomicsReview = (
  projectId: string,
  fileId: string,
  payload: {
    sha256: string;
    reviewer: string;
    evidence: string;
    selectedRows: number[];
    options: Record<string, unknown>;
    resumeSession: boolean;
  },
) =>
  post<MetabolomicsReviewDocument & { resumeError?: string | null }>(
    `/api/metabolomics/projects/${encodeURIComponent(projectId)}/reviews/${encodeURIComponent(fileId)}/approve`,
    payload,
  );

export const previewMetabolomicsArtifact = (
  projectId: string,
  path: string,
  offset = 0,
  limit = 50,
  signal?: AbortSignal,
) =>
  get<MetabolomicsArtifactPreview>(
    `/api/metabolomics/projects/${encodeURIComponent(projectId)}/artifacts/preview?path=${encodeURIComponent(path)}&offset=${offset}&limit=${limit}`,
    signal,
  );

export function metabolomicsArtifactFileUrl(projectId: string, path: string): string {
  return appHref(`/api/metabolomics/projects/${encodeURIComponent(projectId)}/artifacts/file?path=${encodeURIComponent(path)}`);
}
