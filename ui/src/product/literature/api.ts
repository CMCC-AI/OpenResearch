import { m } from "../../paraglide/messages.js";
import { appHref } from "../../appBasePath";
import { withLocaleHeaders } from "../../locale";
import { isCloudWorkspace } from "../CloudWorkspace";
import type { AuthSessionSource } from "../AuthSession";
import type {
  LibraryPaper,
  LiteratureComment,
  LiteratureNote,
  LiteraturePaper,
  LiteraturePaperDetailResponse,
  LiteraturePaperListResponse,
  LiteratureResearcher,
  LiteratureStatusResponse,
  PaperDanmakuState,
  PaperHintPayload,
  UserPaperState,
} from "./types";

/**
 * Resolve the unified literature API base URL for both Web (same-origin /
 * platform cookie) and Desktop local client (orx Bearer gateway proxy).
 */
export function resolveLiteratureApiBase(
  accountUrl: string,
  sessionSource?: AuthSessionSource | null,
): string {
  if (sessionSource === "gateway") {
    return appHref("/api/platform-gateway/literature");
  }
  if (isCloudWorkspace()) {
    return "/api/platform/literature";
  }
  if (accountUrl) {
    try {
      const origin = new URL(accountUrl, location.href).origin;
      if (origin === location.origin) {
        return "/api/platform/literature";
      }
      return `${origin}/api/platform/literature`;
    } catch {
      return "/api/platform/literature";
    }
  }
  return "/api/platform/literature";
}

function litUrl(base: string, path: string): string {
  const cleanBase = base.replace(/\/$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

async function litJson<T>(
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const res = await fetch(litUrl(base, path), {
    ...init,
    headers: withLocaleHeaders(init.headers),
    credentials: "include",
    cache: "no-store",
  });
  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      error?: string;
      message?: string;
    } | null;
    throw new Error(
      errBody?.message || errBody?.error || m.lit_err_request({ status: res.status }),
    );
  }
  return res.json() as Promise<T>;
}

export function literaturePdfUrl(base: string, paper: LiteraturePaper): string {
  if (paper.pdfStorageKey) {
    return litUrl(base, `/assets/${encodeURIComponent(paper.pdfStorageKey)}`);
  }
  return litUrl(base, `/papers/${encodeURIComponent(paper.id)}/pdf`);
}

export function getLiteratureStatus(
  base: string,
  signal?: AbortSignal,
): Promise<LiteratureStatusResponse> {
  return litJson<LiteratureStatusResponse>(base, "/status", { signal });
}

export function listLiteraturePapers(
  base: string,
  params: {
    q?: string;
    tab?: "hot" | "recommended" | "new";
    limit?: number;
    offset?: number;
    topic?: string;
    subject?: string;
    days?: number;
    sort?: string;
  },
  signal?: AbortSignal,
): Promise<LiteraturePaperListResponse> {
  const sp = new URLSearchParams();
  if (params.q) sp.set("q", params.q);
  if (params.tab) sp.set("tab", params.tab);
  if (params.limit != null) sp.set("limit", String(params.limit));
  if (params.offset != null) sp.set("offset", String(params.offset));
  if (params.topic) sp.set("topic", params.topic);
  if (params.subject) sp.set("subject", params.subject);
  if (params.days && params.days > 0) sp.set("days", String(params.days));
  if (params.sort && params.sort !== "default") sp.set("sort", params.sort);
  const qs = sp.toString();
  return litJson<LiteraturePaperListResponse>(
    base,
    `/papers${qs ? `?${qs}` : ""}`,
    { signal },
  );
}

export function getLiteraturePaper(
  base: string,
  paperId: string,
  options: { resolve?: boolean } = {},
  signal?: AbortSignal,
): Promise<LiteraturePaperDetailResponse> {
  const qs = options.resolve ? "?resolve=1" : "";
  return litJson<LiteraturePaperDetailResponse>(
    base,
    `/papers/${encodeURIComponent(paperId)}${qs}`,
    { signal },
  );
}

export function ingestLiteraturePaper(
  base: string,
  paperId: string,
  hint: PaperHintPayload = {},
): Promise<{ paper: LiteraturePaper; inCorpus: boolean; queuedJobs: number }> {
  return litJson(base, `/papers/${encodeURIComponent(paperId)}/ingest`, {
    method: "POST",
    headers: withLocaleHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(hint),
  });
}

export function getPaperDanmaku(
  base: string,
  paperId: string,
  signal?: AbortSignal,
): Promise<PaperDanmakuState> {
  return litJson<PaperDanmakuState>(
    base,
    `/papers/${encodeURIComponent(paperId)}/danmaku`,
    { signal },
  );
}

export function triggerPaperDanmaku(
  base: string,
  paperId: string,
): Promise<PaperDanmakuState> {
  return litJson<PaperDanmakuState>(
    base,
    `/papers/${encodeURIComponent(paperId)}/danmaku`,
    { method: "POST" },
  );
}

export type LibraryFilter =
  | "all"
  | "bookmarked"
  | "notes"
  | "wantToRead"
  | "reading"
  | "completed";

export function listUserLibrary(
  base: string,
  params: { filter?: LibraryFilter; limit?: number; offset?: number } = {},
  signal?: AbortSignal,
): Promise<{
  papers: LibraryPaper[];
  total: number;
  offset: number;
  hasMore: boolean;
}> {
  const sp = new URLSearchParams();
  if (params.filter) sp.set("filter", params.filter);
  if (params.limit != null) sp.set("limit", String(params.limit));
  if (params.offset != null) sp.set("offset", String(params.offset));
  const qs = sp.toString();
  return litJson(base, `/library${qs ? `?${qs}` : ""}`, { signal });
}

export function mutateUserLibrary(
  base: string,
  payload: {
    paperId: string;
    action: "read" | "bookmarked" | "liked" | "dismissed" | "readingStatus";
    status?: "wantToRead" | "reading" | "completed";
    value?: boolean;
    lastPage?: number;
    reason?: "not_interested" | "already_read";
    hint?: PaperHintPayload;
  },
): Promise<{ item: UserPaperState | null }> {
  return litJson(base, "/library", {
    method: "POST",
    headers: withLocaleHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
}

export function restoreDismissedPapers(
  base: string,
): Promise<{ restored: number }> {
  return litJson(base, "/library?dismissed=1", { method: "DELETE" });
}

export function listPaperNotes(
  base: string,
  paperId: string,
  signal?: AbortSignal,
): Promise<{ notes: LiteratureNote[] }> {
  return litJson(base, `/notes?paperId=${encodeURIComponent(paperId)}`, {
    signal,
  });
}

export function savePaperNote(
  base: string,
  paperId: string,
  note: LiteratureNote,
  hint?: PaperHintPayload,
): Promise<{ notes: LiteratureNote[] }> {
  return litJson(base, "/notes", {
    method: "POST",
    headers: withLocaleHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ paperId, note, hint }),
  });
}

export function updatePaperNote(
  base: string,
  id: string,
  note: string,
): Promise<{ updated: boolean }> {
  return litJson(base, "/notes", {
    method: "PATCH",
    headers: withLocaleHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ id, note }),
  });
}

export function deletePaperNote(
  base: string,
  id: string,
): Promise<{ deleted: boolean }> {
  return litJson(base, `/notes?id=${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function listPaperComments(
  base: string,
  paperId: string,
  signal?: AbortSignal,
): Promise<LiteratureComment[]> {
  return litJson(base, `/comments?paperId=${encodeURIComponent(paperId)}`, {
    signal,
  });
}

export function createPaperComment(
  base: string,
  payload: {
    paperId: string;
    content: string;
    parentId?: string;
    hint?: PaperHintPayload;
  },
): Promise<LiteratureComment> {
  return litJson(base, "/comments", {
    method: "POST",
    headers: withLocaleHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
  });
}

export function listResearchers(
  base: string,
  params: { q?: string; sort?: "papers" | "recent"; limit?: number } = {},
  signal?: AbortSignal,
): Promise<LiteratureResearcher[]> {
  const sp = new URLSearchParams();
  if (params.q) sp.set("q", params.q);
  if (params.sort) sp.set("sort", params.sort);
  if (params.limit != null) sp.set("limit", String(params.limit));
  const qs = sp.toString();
  return litJson(base, `/researchers${qs ? `?${qs}` : ""}`, { signal });
}

export function getLiteratureProfile(
  base: string,
  signal?: AbortSignal,
): Promise<{ userId: string; name: string; interests: string[] }> {
  return litJson(base, "/profile", { signal });
}

export function updateLiteratureProfile(
  base: string,
  interests: string[],
): Promise<{ userId: string; name: string; interests: string[] }> {
  return litJson(base, "/profile", {
    method: "PATCH",
    headers: withLocaleHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ interests }),
  });
}

export async function streamPaperChat(
  base: string,
  payload: {
    paperId: string;
    messages: Array<{ role: "user" | "assistant"; content: string }>;
    quotedText?: string;
    model?: string;
    paperTitle?: string;
    paperAbstract?: string;
  },
  callbacks: {
    onDelta: (chunk: string) => void;
    onQuotaRequestId?: (requestId: string) => void;
  },
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(litUrl(base, "/chat"), {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    headers: withLocaleHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(payload),
    signal,
  });

  const quotaId = res.headers.get("x-token-quota-request-id");
  if (quotaId) callbacks.onQuotaRequestId?.(quotaId);

  if (!res.ok) {
    const errBody = (await res.json().catch(() => null)) as {
      error?: string;
      message?: string;
    } | null;
    throw new Error(
      errBody?.message || errBody?.error || m.lit_err_chat({ status: res.status }),
    );
  }
  if (!res.body) return;

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === "[DONE]") return;
        try {
          const parsed = JSON.parse(data) as { content?: string };
          if (typeof parsed.content === "string" && parsed.content.length > 0) {
            callbacks.onDelta(parsed.content);
          }
        } catch {
          // Ignore incomplete or malformed SSE frame
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}
