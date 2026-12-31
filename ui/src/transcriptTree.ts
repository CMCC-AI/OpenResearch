import { m } from "./paraglide/messages.js";

/** Structural on purpose, so this stays dependency-free and directly testable;
 * the `ChatMessage` wire type satisfies it. */
export interface TreeNode {
  id: string;
  /** Absent or null on a branch root. */
  parentId?: string | null;
  role: string;
}

export interface ForkPosition {
  count: number;
  index: number;
  prevId?: string;
  nextId?: string;
}

/** The branch ending at `leafId`, oldest first. Without a usable leaf the list
 * is returned unchanged — right for a transcript that was never forked, and it
 * keeps the array identity memoized consumers depend on. */
export function activePath<T extends TreeNode>(
  messages: T[],
  leafId: string | null | undefined,
): T[] {
  if (!leafId) return messages;
  const byId = new Map(messages.map((m) => [m.id, m]));
  let current = byId.get(leafId);
  // A leaf naming a message we don't have (a delete, a stale pointer) must not
  // blank the transcript.
  if (!current) return messages;
  const path: T[] = [];
  while (current) {
    path.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return path.reverse();
}

/** 另一个会话插进本时间线的发言；`at` 是毫秒时间戳，决定它落在哪两条消息之间。 */
export interface TranscriptGuest {
  id: string;
  at: number;
}

export type TranscriptRow<T extends TreeNode, G extends TranscriptGuest> =
  | { kind: "message"; id: string; message: T }
  | { kind: "guest"; id: string; guest: G };

export interface TranscriptDateRow {
  kind: "date";
  id: string;
  timestamp: number;
  dayKey: string;
}

export type TranscriptTimelineRow<T extends TreeNode, G extends TranscriptGuest> =
  | TranscriptRow<T, G>
  | TranscriptDateRow;

export function transcriptDayKey(timestamp: number): string {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function formatTranscriptDateLabel(
  timestamp: number,
  now = Date.now(),
  locale = "zh-CN",
): string {
  const day = transcriptDayKey(timestamp);
  const today = transcriptDayKey(now);
  const yesterdayDate = new Date(now);
  yesterdayDate.setDate(yesterdayDate.getDate() - 1);
  const yesterday = transcriptDayKey(yesterdayDate.getTime());
  const isZh = locale.toLowerCase().startsWith("zh");
  if (day === today) return m.date_today({}, { locale: isZh ? "zh-CN" : "en" });
  if (day === yesterday) return m.date_yesterday({}, { locale: isZh ? "zh-CN" : "en" });
  const sameYear = new Date(timestamp).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale, {
    ...(sameYear ? {} : { year: "numeric" }),
    month: "short",
    day: "numeric",
  }).format(new Date(timestamp));
}

/** Insert centered date dividers when a conversation spans multiple calendar days
 * or starts before today. Single-day conversations from today stay uncluttered. */
export function insertTranscriptDateDividers<
  T extends TreeNode & { createdAt?: number },
  G extends TranscriptGuest,
>(
  rows: TranscriptRow<T, G>[],
  options: { now?: number; isLocal?: (id: string) => boolean } = {},
): TranscriptTimelineRow<T, G>[] {
  const now = options.now ?? Date.now();
  const isLocal = options.isLocal ?? (() => false);
  const todayKey = transcriptDayKey(now);
  const dayKeys = new Set<string>();
  for (const row of rows) {
    const ts = row.kind === "guest" ? row.guest.at : (isLocal(row.id) ? undefined : row.message.createdAt);
    if (typeof ts === "number" && Number.isFinite(ts)) {
      dayKeys.add(transcriptDayKey(ts));
    }
  }
  const shouldInsert = dayKeys.size >= 2 || (dayKeys.size === 1 && !dayKeys.has(todayKey));
  if (!shouldInsert) return rows;
  const out: TranscriptTimelineRow<T, G>[] = [];
  let lastDay: string | null = null;
  for (const row of rows) {
    const ts = row.kind === "guest" ? row.guest.at : (isLocal(row.id) ? undefined : row.message.createdAt);
    if (typeof ts === "number" && Number.isFinite(ts)) {
      const dayKey = transcriptDayKey(ts);
      if (dayKey !== lastDay) {
        out.push({ kind: "date", id: `date:${dayKey}`, timestamp: ts, dayKey });
        lastDay = dayKey;
      }
    }
    out.push(row);
  }
  return out;
}

/** 没有可信时间的条目排在最后：本地消息按客户端时钟打点，专家会话按服务端时钟。 */
const UNSORTED_AT = Number.MAX_SAFE_INTEGER;

/** Merge guest speech into a transcript by time. Messages keep their order among
 * themselves; a guest tied with a message lands after it, so the reply that
 * dispatched an expert stays above that expert. Local ids and guests without a
 * usable time sort last. */
export function interleaveTranscriptRows<T extends TreeNode & { createdAt?: number }, G extends TranscriptGuest>(
  messages: T[],
  guests: G[],
  isLocal: (id: string) => boolean,
): TranscriptRow<T, G>[] {
  // 没有来宾发言时保持纯映射：流式输出每次增量都会重算，不必多排一次序。
  if (!guests.length) {
    return messages.map((message) => ({ kind: "message" as const, id: message.id, message }));
  }
  const entries: { at: number; rank: number; order: number; row: TranscriptRow<T, G> }[] = [
    ...messages.map((message, order) => ({
      at: isLocal(message.id) ? UNSORTED_AT : message.createdAt ?? UNSORTED_AT,
      rank: 0,
      order,
      row: { kind: "message" as const, id: message.id, message },
    })),
    ...guests.map((guest, order) => ({
      at: typeof guest.at === "number" && Number.isFinite(guest.at) ? guest.at : UNSORTED_AT,
      rank: 1,
      order,
      row: { kind: "guest" as const, id: guest.id, guest },
    })),
  ];
  return entries
    .sort((a, b) => a.at - b.at || a.rank - b.rank || a.order - b.order)
    .map((entry) => entry.row);
}

/** Same role throughout, so a pager never steps onto the other side of a turn. */
function turnForks<T extends TreeNode>(
  message: T,
  byId: Map<string, T>,
  children: Map<string | null, T[]>,
): T[] {
  let anchor: T | undefined = message;
  while (anchor && anchor.role !== "user") {
    anchor = anchor.parentId ? byId.get(anchor.parentId) : undefined;
  }
  const parent = message.role === "user" ? (message.parentId ?? null) : (anchor?.id ?? null);
  const siblings = children.get(parent)?.filter((m) => m.role === message.role);
  return siblings?.length ? siblings : [message];
}

/** Fork positions for each of `bearers`, keyed by message id. `isLocal` ids are
 * excluded — an optimistic bubble beside a real one would read as a second fork
 * of that turn. */
export function forkPositions<T extends TreeNode>(
  messages: T[],
  path: T[],
  bearers: T[],
  isLocal: (id: string) => boolean,
): Map<string, ForkPosition> {
  const known = messages.filter((m) => !isLocal(m.id));
  const byId = new Map(known.map((m) => [m.id, m]));
  const children = new Map<string | null, T[]>();
  for (const message of known) {
    const key = message.parentId ?? null;
    const siblings = children.get(key);
    if (siblings) siblings.push(message);
    else children.set(key, [message]);
  }
  const onPath = new Set(path.map((m) => m.id));
  const positions = new Map<string, ForkPosition>();
  for (const bearer of bearers) {
    const forks = turnForks(bearer, byId, children);
    const index = forks.findIndex((fork) => onPath.has(fork.id));
    positions.set(bearer.id, {
      count: forks.length,
      index,
      prevId: index > 0 ? forks[index - 1].id : undefined,
      nextId: index < forks.length - 1 ? forks[index + 1].id : undefined,
    });
  }
  return positions;
}
