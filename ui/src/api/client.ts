import { validateApiResponse } from "../apiValidation";
import { httpErrorMessage } from "../httpError";
import { m } from "../paraglide/messages.js";
import { workspaceScope, isCurrentScope } from "../queries/client";
import { invalidateWrite } from "../queries/invalidation";
import { projectRequest } from "../readOnlyApi";
import { runtimeFetch } from "../runtimeRequest";

export type HarnessId = "claude-code" | "codex" | "opencode" | "cursor" | "antigravity";

/** How much of the research the agent owns before checking in. */
export type Autonomy = "copilot" | "agentic";
export const DEFAULT_AUTONOMY: Autonomy = "agentic";

export type FilePresentation = "image" | "audio" | "video" | "pdf" | "text" | "unknown" | "download";

export type FileAction =
  | { action: "rename"; newName: string }
  | { action: "duplicate" | "delete" };

export interface FileActionResult {
  ok: boolean;
  path: string;
}

export class FileChangedError extends Error {
  readonly currentVersion: string | null;
  readonly exists: boolean;

  constructor(
    message: string,
    currentVersion: string | null,
    exists: boolean,
  ) {
    super(message);
    this.name = "FileChangedError";
    this.currentVersion = currentVersion;
    this.exists = exists;
  }
}

import type { RunDisplayStatus, RunStatus } from "../generated/contracts";

export type { RunDisplayStatus, RunStatus };

export interface Run {
  id: string;
  experimentId: string;
  projectId: string;
  status: RunStatus;
  backend?: Record<string, unknown> | null;
  command?: string | null;
  commitSha?: string | null;
  resultMarkdown?: string | null;
  createdAt: number;
  updatedAt: number;
  endedAt?: number | null;
  exitCode?: number | null;
  cancelRequested: boolean;
}

export function runDisplayStatus(run: Pick<Run, "status" | "cancelRequested">): RunDisplayStatus {
  const live = run.status === "running" || run.status === "starting";
  return live && run.cancelRequested ? "cancelling" : run.status;
}

/** Why the supervisor can't currently observe a live run, if it can't. */
export function runMonitoringError(run: Pick<Run, "status" | "backend">): string | null {
  if (run.status !== "running" && run.status !== "starting") return null;
  const error = run.backend?.monitoringError;
  return typeof error === "string" && error ? error : null;
}

/** The newest live run's monitoring error: a forced relaunch can leave an older run live. */
export function experimentMonitoringError(runs: Pick<Run, "status" | "backend" | "createdAt">[]): string | null {
  const newestFirst = [...runs].sort((a, b) => b.createdAt - a.createdAt);
  return newestFirst.map(runMonitoringError).find((error) => error !== null) ?? null;
}

export interface DiffPayload {
  diff: string;
  truncated: boolean;
  bytesRead: number;
  byteLimit: number;
}

/** Which source answered a checkout read: a session's live worktree, the hub
 * clone (also the worktree-pruned fallback), or a branch's committed tree. */
export type CheckoutRoot = "worktree" | "clone" | "branch";

/** Source selector for checkout reads: `ref` picks a branch's committed
 * state; `sessionId` picks the session's live worktree; neither picks the hub
 * clone. Don't send both — the file endpoint ignores `sessionId` under `ref`,
 * but code-tree rejects the combination outright. */
export interface CheckoutRef {
  sessionId?: string;
  ref?: string;
}

export const checkoutQuery = (opts: CheckoutRef, params: URLSearchParams = new URLSearchParams()) => {
  if (opts.sessionId) params.set("sessionId", opts.sessionId);
  if (opts.ref) params.set("ref", opts.ref);
  return params;
};

const writeScopes = new WeakMap<Response, ReturnType<typeof workspaceScope>>();

export class HttpResponseError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly params?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "HttpResponseError";
  }
}

export async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let message = httpErrorMessage(res.status, res.headers.get("content-type") || "", text, m.api_proxy_error({ status: String(res.status) }));
    let code: string | undefined;
    let params: Record<string, unknown> | undefined;
    try {
      const parsed: unknown = JSON.parse(text);
      if (typeof parsed === "object" && parsed !== null) {
        if ("error" in parsed && typeof parsed.error === "string") message = httpErrorMessage(res.status, "", parsed.error, m.api_proxy_error({ status: String(res.status) }));
        if ("code" in parsed && typeof parsed.code === "string") code = parsed.code;
        if ("params" in parsed && typeof parsed.params === "object" && parsed.params !== null && !Array.isArray(parsed.params)) {
          params = parsed.params as Record<string, unknown>;
        }
        if (
          res.status === 409 &&
          "code" in parsed &&
          parsed.code === "fileChanged" &&
          "exists" in parsed &&
          typeof parsed.exists === "boolean"
        ) {
          const currentVersion =
            "currentVersion" in parsed && typeof parsed.currentVersion === "string"
              ? parsed.currentVersion
              : null;
          throw new FileChangedError(message, currentVersion, parsed.exists);
        }
      }
    } catch (error) {
      if (error instanceof FileChangedError) throw error;
      // Keep proxy HTML out of the user-facing error message.
    }
    throw new HttpResponseError(message || `HTTP ${res.status}`, res.status, code, params);
  }
  const data: T = await res.json();
  const scope = writeScopes.get(res);
  if (scope && !isCurrentScope(scope)) throw new DOMException("Workspace changed", "AbortError");
  return data;
}

export const get = <T>(url: string, signal?: AbortSignal, personal = false) =>
  (personal ? runtimeFetch(url, { signal }) : projectRequest(url, { signal })).then(async (r) => {
    const data = await json<T>(r);
    validateApiResponse(url, data);
    return data;
  });

export async function writeResponse(url: string, init: RequestInit, personal = false): Promise<Response> {
  const scope = workspaceScope(personal);
  const response = await (personal ? runtimeFetch(url, init) : projectRequest(url, init));
  if (!isCurrentScope(scope)) throw new DOMException("Workspace changed", "AbortError");
  writeScopes.set(response, scope);
  if (response.ok) invalidateWrite(url, scope);
  return response;
}

export const post = <T>(url: string, body?: unknown, keepalive = false, personal = false, signal?: AbortSignal) =>
  writeResponse(url, {
    method: "POST",
    keepalive,
    signal,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, personal).then((r) => json<T>(r));

export const patch = <T>(url: string, body: unknown, personal = false) =>
  writeResponse(url, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }, personal).then((r) => json<T>(r));

export const put = <T>(url: string, body: unknown) =>
  writeResponse(url, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then((r) => json<T>(r));
