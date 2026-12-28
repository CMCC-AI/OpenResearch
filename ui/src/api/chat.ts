import { workspaceScope } from "../queries/client";
import { removeSession } from "../queries/invalidation";
import { projectAssetUrl, projectRequest } from "../readOnlyApi";
import { get, json, patch, post, writeResponse, type Autonomy, type HarnessId } from "./client";

export interface ChatToolState {
  status: "running" | "completed" | "error";
  input?: {
    command?: string;
    commandArgv?: string[];
    filePath?: string;
    description?: string;
    retryOwner?: "native" | "orx";
    attempt?: number;
    maximum?: number | null;
    nextRetryAt?: number | null;
    turnId?: string;
    errorKind?: string;
    recoveryAction?: "retry" | "continue";
    [k: string]: unknown;
  };
  output?: string;
  error?: string;
  title?: string;
}

export interface ChatQuestionOption {
  label: string;
  description?: string;
}

/** An interactive request the user acts on before the harness continues. */
export interface ChatPrompt {
  kind: "plan" | "permission" | "question";
  resolved: boolean;
  plan?: string;
  synthesized?: boolean;
  tool?: string;
  toolInput?: Record<string, unknown>;
  question?: string;
  header?: string;
  options?: ChatQuestionOption[];
  multiSelect?: boolean;
  skipScope?: "question" | "form";
  planExit?: boolean;
  answers?: string[];
  approved?: boolean;
  note?: string;
  annotations?: ChatTextAnnotation[];
  nativeId?: string;
}

export interface ChatPart {
  id: string;
  type: string;
  phase?: "commentary" | "final_answer";
  text?: string;
  name?: string;
  tool?: string;
  state?: ChatToolState;
  prompt?: ChatPrompt;
  children?: ChatPart[];
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  parts: ChatPart[];
  createdAt: number;
  completedAt?: number | null;
  parentId?: string | null;
}

/** How much of the model's context window a session has used, measured off the
 * most recent API request (latest wins, not cumulative). */
export interface ContextUsage {
  usedTokens: number;
  contextWindow?: number;
}

export interface ChatSession {
  id: string;
  projectId: string;
  harness: HarnessId;
  title: string | null;
  titleSource?: string | null;
  model: string | null;
  serviceTier: string | null;
  permissionMode: string | null;
  planMode: boolean;
  goal?: string | null;
  autonomy: Autonomy;
  reasoningLevel: string | null;
  archived: boolean;
  parentSessionId?: string | null;
  sideParentSessionId?: string | null;
  createdAt: number;
  updatedAt: number;
  busy: boolean;
  activeLeafId: string | null;
  contextUsage?: ContextUsage;
}

export const listChatSessions = (projectId: string, signal?: AbortSignal, personal = false) =>
  get<{ sessions: ChatSession[] }>(
    `/api/chat/sessions?projectId=${encodeURIComponent(projectId)}`,
    signal,
    personal,
  ).then((r) => r.sessions);

/** A chat the user had in an agent's own CLI, which orx has no session for. */
export interface NativeChat {
  harness: HarnessId;
  nativeId: string;
  title: string | null;
  cwd: string | null;
  updatedAt: number;
}

export const listNativeChats = (signal?: AbortSignal) =>
  get<{ chats: NativeChat[] }>("/api/chat/native-sessions", signal).then((r) => r.chats);

/** Adopt one, as a session that resumes the agent's own chat. */
export const importNativeChat = (projectId: string, chat: NativeChat) =>
  post<{ session: ChatSession }>("/api/chat/native-sessions/import", {
    projectId,
    harness: chat.harness,
    nativeId: chat.nativeId,
    title: chat.title,
  }).then((r) => r.session);

/** Every project's sessions, newest first, for the composer's `/resume` picker. */
export const listAllChatSessions = (signal?: AbortSignal) =>
  get<{ sessions: ChatSession[] }>("/api/chat/sessions?scope=all", signal).then((r) => r.sessions);

export interface SidebarChatCursor { updatedAt: number; id: string }
export interface SidebarChatPage { sessions: ChatSession[]; next: SidebarChatCursor | null }
export const listSidebarChatSessions = (filter: "active" | "archived" | "all", before: SidebarChatCursor | null, signal?: AbortSignal) => {
  const params = new URLSearchParams({ scope: "sidebar" });
  if (filter !== "all") params.set("archived", String(filter === "archived"));
  if (before) { params.set("beforeUpdatedAt", String(before.updatedAt)); params.set("beforeId", before.id); }
  return get<SidebarChatPage>(`/api/chat/sessions?${params}`, signal);
};

/** Per-session (and per-turn) composer selections beyond the harness itself. */
export interface TurnOptions {
  model?: string | null;
  serviceTier?: string | null;
  permissionMode?: string | null;
  planMode?: boolean;
  reasoningLevel?: string | null;
}

export const createChatSession = (
  projectId: string,
  harness: HarnessId | undefined,
  opts: TurnOptions & { autonomy?: Autonomy; research?: { mode: import("../research").ResearchMode; objective: string; workflowDraftId?: string | null } } = {},
) =>
  post<{ session: ChatSession }>("/api/chat/sessions", { projectId, harness, ...opts }).then(
    (r) => r.session,
  );

export const getChatSession = (sessionId: string) =>
  get<{ session: ChatSession }>(`/api/chat/sessions/${sessionId}`).then((r) => r.session);

export const deleteChatSession = (sessionId: string, personal = false) => {
  const scope = workspaceScope(personal);
  return writeResponse(`/api/chat/sessions/${sessionId}`, { method: "DELETE" }, personal).then((r) =>
    json<{ ok: boolean }>(r).then((result) => { removeSession(sessionId, scope); return result; }),
  );
};

/** Archive/unarchive a session (archived chats stay resumable). */
export const setChatSessionArchived = (sessionId: string, archived: boolean, personal = false) =>
  patch<{ session: ChatSession }>(`/api/chat/sessions/${sessionId}`, { archived }, personal).then(
    (r) => r.session,
  );

/** Rename a session. The title is trimmed server-side; empty titles are rejected. */
export const renameChatSession = (sessionId: string, title: string, personal = false) =>
  patch<{ session: ChatSession }>(`/api/chat/sessions/${sessionId}`, { title }, personal).then(
    (r) => r.session,
  );

/** Enter/leave the session-specific Plan axis used by Codex/OpenCode/Cursor. */
export const setChatSessionPlanMode = (sessionId: string, planMode: boolean) =>
  patch<{ session: ChatSession }>(`/api/chat/sessions/${sessionId}`, { planMode }).then(
    (r) => r.session,
  );

/** Branch a persistent side chat off a snapshot of `sessionId`'s transcript. */
export const openSideChat = (sessionId: string) =>
  post<{ session: ChatSession }>(`/api/chat/sessions/${sessionId}/side`, {}).then(
    (r) => r.session,
  );

/** `null` clears the goal. */
export const setChatSessionGoal = (sessionId: string, goal: string | null) =>
  patch<{ session: ChatSession }>(`/api/chat/sessions/${sessionId}`, { goal }).then(
    (r) => r.session,
  );

export const setChatSessionAutonomy = (sessionId: string, autonomy: Autonomy) =>
  patch<{ session: ChatSession }>(`/api/chat/sessions/${sessionId}`, { autonomy }).then(
    (r) => r.session,
  );

export const setChatSessionPermissionMode = (sessionId: string, permissionMode: string) =>
  patch<{ session: ChatSession }>(`/api/chat/sessions/${sessionId}`, { permissionMode }).then(
    (r) => r.session,
  );

/** A message the user sent while a turn was running, parked to run next. */
export interface QueuedMessage {
  id: string;
  text: string;
  planMode?: boolean;
  dispatchState?: "queued" | "retrying" | "blocked";
  nextRetryAt?: number | null;
  error?: string | null;
}

export const getChatMessages = (sessionId: string, signal?: AbortSignal) =>
  get<{ messages: ChatMessage[]; queued?: QueuedMessage[]; activeLeafId?: string | null }>(
    `/api/chat/sessions/${sessionId}/messages`,
    signal,
  ).then((r) => ({
    messages: r.messages,
    queued: r.queued ?? [],
    activeLeafId: r.activeLeafId ?? null,
  }));

/** Remove a still-parked message. */
export const cancelQueuedMessage = (sessionId: string, itemId: string) =>
  writeResponse(`/api/chat/sessions/${sessionId}/queue/${encodeURIComponent(itemId)}`, {
    method: "DELETE",
  }).then((r) => json<{ ok: boolean; removed: boolean }>(r));

/** Retry the same parked message after safe queue delivery was exhausted. */
export const retryQueuedMessage = (sessionId: string, itemId: string) =>
  post<{ ok: boolean; retried: boolean }>(
    `/api/chat/sessions/${sessionId}/queue/${encodeURIComponent(itemId)}`,
  );

/** Update the text of a still-parked queued message before dispatch. */
export const editQueuedMessage = (sessionId: string, itemId: string, text: string) =>
  writeResponse(`/api/chat/sessions/${sessionId}/queue/${encodeURIComponent(itemId)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text }),
  }).then((r) => json<{ ok: boolean; updated: boolean }>(r));

/** A pasted image or uploaded file riding a chat message. */
export interface ChatImageAttachment {
  materialId?: string;
  mediaType: string;
  dataBase64: string;
  /** Original file name (uploads/drops); pasted images carry none. */
  name?: string;
}

export interface ChatTextAnnotation {
  text: string;
}

/** Image parts store a server-minted file name; this is where it's served. */
export const chatAttachmentUrl = (name: string) =>
  projectAssetUrl(`/api/chat/attachments/${encodeURIComponent(name)}`);

/** Returns immediately; the turn streams over /api/events (chat.* events). */
export const getChatSubmission = (sessionId: string, clientTurnId: string, signal?: AbortSignal) =>
  projectRequest(`/api/chat/sessions/${encodeURIComponent(sessionId)}/submissions/${encodeURIComponent(clientTurnId)}`, { signal, cache: "no-store" }).then((response) => json<{
    sessionId: string; clientTurnId: string;
    submission: { kind: "turn" | "queued" | "steer"; id: string } | null;
  }>(response));

export const sendChatMessage = (
  sessionId: string,
  text: string,
  opts: TurnOptions = {},
  images?: ChatImageAttachment[],
  annotations?: ChatTextAnnotation[],
  clientTurnId?: string,
  mode?: "steer",
) =>
  post<{ ok: boolean; turn?: ChatTurnResult; steered?: boolean }>(
    `/api/chat/sessions/${sessionId}/message`, {
    text,
    clientTurnId,
    model: opts.model,
    serviceTier: opts.serviceTier,
    permissionMode: opts.permissionMode,
    planMode: opts.planMode,
    reasoningLevel: opts.reasoningLevel,
    images,
    annotations,
    mode,
  },
  );

/** Compact a chat's context: natively where the agent can, else by summarizing. */
export const compactChatSession = (sessionId: string) =>
  post<{ message: ChatMessage }>(`/api/chat/sessions/${sessionId}/compact`, {});

/** A composer `!` command, run in the session's checkout and recorded on its
 * transcript as a user-side exchange the next turn is told about. */
export const runShellCommand = (sessionId: string, command: string) =>
  post<{ message: ChatMessage }>(`/api/chat/sessions/${sessionId}/shell`, { command });

export interface ChatTurnResult {
  /** A replay of a registered native steer has a receipt ID, not a new turn. */
  steered?: boolean;
  turnId: string;
  queued: boolean;
  existing: boolean;
}

export const recoverChatTurn = (
  sessionId: string,
  turnId: string,
  action: "retry" | "continue",
  opts: TurnOptions = {},
) =>
  post<{ ok: boolean; turn: ChatTurnResult }>(
    `/api/chat/sessions/${sessionId}/turns/${turnId}/recover`,
    { action, ...opts },
  );

/** Pass `text` to re-ask an edited version of a user message; omit it to retry a
 * response. Returns immediately; the new turn streams over /api/events. */
export const forkChatTurn = (sessionId: string, messageId: string, text?: string) =>
  post<{ ok: boolean }>(`/api/chat/sessions/${sessionId}/fork`, { messageId, text });

/** Show a different fork of a turn, along with the whole branch under it. */
export const selectChatBranch = (sessionId: string, leafId: string) =>
  post<{ ok: boolean }>(`/api/chat/sessions/${sessionId}/branch`, { leafId });

export const interruptChat = (sessionId: string) =>
  post<{ ok: boolean }>(`/api/chat/sessions/${sessionId}/interrupt`);

/** Answer an interactive prompt (plan / permission / question) on a session. */
export interface PromptAnswer {
  promptId: string;
  approve?: boolean;
  resumeMode?: string;
  answers?: string[];
  note?: string;
  annotations?: ChatTextAnnotation[];
}

export const respondChat = (sessionId: string, answer: PromptAnswer) =>
  post<{ ok: boolean }>(`/api/chat/sessions/${sessionId}/respond`, answer);
