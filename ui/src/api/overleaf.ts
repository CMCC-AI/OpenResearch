import { runtimeFetch } from "../runtimeRequest";
import { checkoutQuery, get, json, post, writeResponse } from "./client";

/** The Overleaf project a `.tex` pushes to. */
export interface OverleafLink {
  projectId: string;
  /** The Overleaf site the project lives on: www.overleaf.com, or a Server Pro host. */
  host: string;
  /** The project on overleaf.com, for opening it. */
  url: string;
}

export interface OverleafState {
  /** A Git authentication token is stored on this machine. */
  hasToken: boolean;
  /** A browser session cookie is stored, so a linked paper can follow
   * Overleaf live rather than by polling. */
  hasSession: boolean;
  /** Null until this paper is pointed at a project. */
  link: OverleafLink | null;
}

export interface OverleafSettings {
  hasToken: boolean;
  hasSession: boolean;
}

/** Whether a Git authentication token is stored — the machine-wide half of the
 * Overleaf state, for Settings. */
export const getOverleafSettings = (signal?: AbortSignal) =>
  get<OverleafSettings>("/api/overleaf/settings", signal);

/** Store an Overleaf Git authentication token. Not validated here: only the Git
 * bridge can judge a token, and it needs a project to judge it against, so a
 * bad token surfaces from `linkOverleaf`. */
export const saveOverleafToken = (token: string) =>
  post<{ hasToken: boolean }>("/api/overleaf/token", { token });

export const deleteOverleafToken = () =>
  writeResponse("/api/overleaf/token", { method: "DELETE" }).then((r) => json<{ hasToken: boolean }>(r));

/** Store the Overleaf browser session cookie the live channel signs in with.
 * Accepts the bare value or `name=value`; only a connection can say whether it
 * works, so a stale cookie surfaces from `startOverleafLive`. */
export const saveOverleafSession = (session: string, opts: { host?: string } = {}) =>
  post<{ hasSession: boolean }>("/api/overleaf/session", { session, host: opts.host });

export const deleteOverleafSession = () =>
  runtimeFetch("/api/overleaf/session", { method: "DELETE" }).then((r) => json<{ hasSession: boolean }>(r));

/** Read the session cookie from a browser signed in to Overleaf on this
 * machine, so it need not be pasted. macOS only; reading Chrome/Edge/Brave/Arc
 * asks the Keychain for their cookie key. Rejects when no browser holds one. */
export const importOverleafSession = (opts: { host?: string } = {}) =>
  post<{ hasSession: boolean; source: string }>("/api/overleaf/session/import", { host: opts.host });

export interface OverleafLiveStatus {
  state: "connecting" | "live" | "stopped";
  /** Why the channel stopped and will not reconnect on its own. */
  error: string | null;
  /** The cookie is what it stopped over, so a fresh one is the way back in. */
  needsSession: boolean;
  /** Why some documents are not moving: read-only access, a conflict held
   * for the git sync, a format this client cannot follow. */
  note: string | null;
}

export interface OverleafLive {
  /** Identifies this session in `overleaf.live` and `overleaf.pulled` events. */
  key: string;
  /** Null in a stop's reply; a start always reports the channel's state. */
  status: OverleafLiveStatus | null;
}

/** Open the live channel, or keep it open: a tab calls this while it stays on
 * the file. One Overleaf refused stays refused unless `retry` is set. */
export const startOverleafLive = (
  projectId: string,
  path: string,
  opts: { sessionId?: string; retry?: boolean } = {},
) =>
  post<OverleafLive>(`/api/projects/${projectId}/file/overleaf/live`, {
    path,
    sessionId: opts.sessionId,
    retry: opts.retry,
  });

export const stopOverleafLive = (projectId: string, path: string, opts: { sessionId?: string } = {}) =>
  runtimeFetch(`/api/projects/${projectId}/file/overleaf/live?${checkoutQuery(opts, new URLSearchParams({ path }))}`, {
    method: "DELETE",
  }).then((r) => json<OverleafLive>(r));

export const getOverleafState = (
  projectId: string,
  path: string,
  opts: { sessionId?: string } = {},
  signal?: AbortSignal,
) => get<OverleafState>(`/api/projects/${projectId}/file/overleaf?${checkoutQuery(opts, new URLSearchParams({ path }))}`, signal);

/** Point this `.tex` at an Overleaf project. The server proves the account can
 * reach it before storing the link, so this is where a plan without Git
 * integration — or a bad token — is reported. */
export const linkOverleaf = (
  projectId: string,
  path: string,
  opts: { project: string; sessionId?: string },
) =>
  post<OverleafState>(`/api/projects/${projectId}/file/overleaf`, {
    path,
    project: opts.project,
    sessionId: opts.sessionId,
  });

export const unlinkOverleaf = (projectId: string, path: string, opts: { sessionId?: string } = {}) =>
  writeResponse(`/api/projects/${projectId}/file/overleaf?${checkoutQuery(opts, new URLSearchParams({ path }))}`, {
    method: "DELETE",
  }).then((r) => json<OverleafState>(r));

/** How the user settled a file both sides changed, keyed by checkout-relative path. */
export type OverleafResolution = "keep-local" | "take-overleaf";

export interface OverleafSyncResult {
  ok: boolean;
  /** Files Overleaf changed alone, now written into the checkout. */
  pulled: string[];
  /** Files we changed alone, now committed to Overleaf. */
  pushed: string[];
  /** Files both sides changed since the last sync. Left untouched on both
   * sides until the user says which copy to keep. */
  conflicts: string[];
  /** Main-document mismatch, or files left behind. */
  note: string | null;
}

/** Bring the paper and the linked Overleaf project into step, both ways. */
export const syncOverleaf = (
  projectId: string,
  path: string,
  opts: { sessionId?: string; resolve?: Record<string, OverleafResolution> } = {},
) =>
  post<OverleafSyncResult>(`/api/projects/${projectId}/file/overleaf/sync`, {
    path,
    sessionId: opts.sessionId,
    resolve: opts.resolve,
  });

/** Whether Overleaf has moved since the last sync. One request and no transfer,
 * so a linked paper can be watched while its tab is open. */
export const getOverleafStatus = (
  projectId: string,
  path: string,
  opts: { sessionId?: string } = {},
  signal?: AbortSignal,
) =>
  get<{ remoteChanged: boolean }>(
    `/api/projects/${projectId}/file/overleaf/status?${checkoutQuery(opts, new URLSearchParams({ path }))}`,
    signal,
  );

/** Page that posts the paper to Overleaf as a new project — the path for an
 * account whose plan has no Git integration. Opened in a tab, not fetched. */
export const overleafUploadUrl = (
  projectId: string,
  path: string,
  opts: { sessionId?: string } = {},
) => `/api/projects/${projectId}/file/overleaf/upload?${checkoutQuery(opts, new URLSearchParams({ path }))}`;
