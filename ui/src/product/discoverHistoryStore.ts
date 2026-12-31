import { m } from "../paraglide/messages.js";
import { getLocale } from "../paraglide/runtime.js";
import type {
  BriefCitationItem,
  BriefMetaEvent,
  BuildGraphResponse,
  DiscoveryScope,
  GraphEdge,
  GraphNode,
  LiteratureHit,
  LiteratureSource,
  QuickSummaryResponse,
  RewriteQueryResponse,
} from "../api";
import type { PaperCategoryKind } from "./discoverWorkflows";

export interface DiscoverSourceRuntimeState {
  status: "loading" | "ok" | "error" | "disabled";
  count: number;
  cached?: boolean;
  error?: string;
}

export type DiscoverSortMode = "relevance" | "recency" | "citations" | "votes";
export type DiscoverTimeWindow = "all" | "1y" | "3y";
export type DiscoverViewMode = "list" | "graph";

export interface DiscoverBriefSnapshot {
  briefText: string;
  briefMeta: BriefMetaEvent | null;
  briefMode: string | null;
  citations?: BriefCitationItem[];
  publicationVersion?: 1;
}

export interface DiscoverGraphExtrasSnapshot {
  extraNodes: GraphNode[];
  extraEdges: GraphEdge[];
  expandedKeys: string[];
}

export interface DiscoverSessionSnapshot {
  version: 1;
  savedAt: number;
  historyId?: string;
  input: string;
  query: string;
  source: LiteratureSource | "all";
  scope: DiscoveryScope;
  papers: LiteratureHit[];
  sourceStates: Partial<Record<LiteratureSource, DiscoverSourceRuntimeState>>;
  activeSourcesOrder: LiteratureSource[];
  hasCompleted: boolean;
  graphData: BuildGraphResponse | null;
  graphExtras: DiscoverGraphExtrasSnapshot;
  brief: DiscoverBriefSnapshot;
  batchTldrMap: Record<string, string>;
  showBatchTldr: boolean;
  quickSummaryMap: Record<string, QuickSummaryResponse>;
  rewriteSuggestion: RewriteQueryResponse | null;
  rewriteEditedText: string;
  rewriteDismissed: boolean;
  viewMode: DiscoverViewMode;
  activeClusterId: string | null;
  filterSource: LiteratureSource | null;
  sortMode: DiscoverSortMode;
  onlyWithCode: boolean;
  onlyOpenAccess: boolean;
  onlyTopVenue: boolean;
  paperTypeFilter: "all" | PaperCategoryKind;
  minCitations: number;
  timeWindow: DiscoverTimeWindow;
  resultScope?: "all" | "recommended" | "selected";
  selectedPapersMap: Record<string, LiteratureHit>;
  scrollTop: number;
}

export interface DiscoverHistoryMeta {
  id: string;
  query: string;
  scope: DiscoveryScope;
  source: LiteratureSource | "all";
  updatedAt: number;
  paperCount: number;
  corePaperCount: number;
  hasGraph: boolean;
  hasBrief: boolean;
  clusterLabels: string[];
}

export const MAX_HISTORY_ENTRIES = 20;
const SESSION_PREFIX = "orx:discover-session:v1:";
const HISTORY_INDEX_PREFIX = "orx:discover-history-index:v1:";
const HISTORY_FALLBACK_PREFIX = "orx:discover-history-item:v1:";
const IDB_NAME = "orx-discover-history-v1";
const IDB_STORE = "snapshots";
const IDB_VERSION = 1;
const SCROLL_PERSIST_THROTTLE_MS = 250;

export const EMPTY_BRIEF_SNAPSHOT: DiscoverBriefSnapshot = {
  briefText: "",
  briefMeta: null,
  briefMode: null,
};

export const EMPTY_GRAPH_EXTRAS: DiscoverGraphExtrasSnapshot = {
  extraNodes: [],
  extraEdges: [],
  expandedKeys: [],
};

const activeMemoryCache = new Map<string, DiscoverSessionSnapshot>();
const fallbackSnapshotMap = new Map<string, DiscoverSessionSnapshot>();
const lastScrollWriteAt = new Map<string, number>();

export function normalizeOwnerKey(userId?: string | null): string {
  const trimmed = userId?.trim();
  return trimmed ? trimmed : "local";
}

export function buildDiscoverHistoryId(
  query: string,
  scope: DiscoveryScope,
  source: LiteratureSource | "all",
): string {
  const normalizedQuery = query.trim().toLowerCase().replace(/\s+/g, " ");
  return `${normalizedQuery}::${scope}::${source}`;
}

function sessionStorageKey(ownerKey: string): string {
  return `${SESSION_PREFIX}${ownerKey}`;
}

function historyIndexKey(ownerKey: string): string {
  return `${HISTORY_INDEX_PREFIX}${ownerKey}`;
}

function historyFallbackKey(ownerKey: string, id: string): string {
  return `${HISTORY_FALLBACK_PREFIX}${ownerKey}:${id}`;
}

function safeSessionStorage(): Storage | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    return sessionStorage;
  } catch {
    return null;
  }
}

function safeLocalStorage(): Storage | null {
  if (typeof localStorage === "undefined") return null;
  try {
    return localStorage;
  } catch {
    return null;
  }
}

function isValidSnapshot(raw: unknown): raw is DiscoverSessionSnapshot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const rec = raw as Record<string, unknown>;
  return (
    rec.version === 1
    && typeof rec.query === "string"
    && Array.isArray(rec.papers)
  );
}

function trimSnapshotForSessionQuota(
  snapshot: DiscoverSessionSnapshot,
): DiscoverSessionSnapshot {
  return {
    ...snapshot,
    papers: snapshot.papers.map((p) => ({
      ...p,
      abstract:
        p.abstract && p.abstract.length > 400
          ? `${p.abstract.slice(0, 400)}…`
          : p.abstract,
    })),
    quickSummaryMap: {},
  };
}

function writeSessionStorageBestEffort(
  ownerKey: string,
  snapshot: DiscoverSessionSnapshot,
): void {
  const storage = safeSessionStorage();
  if (!storage) return;
  const key = sessionStorageKey(ownerKey);
  try {
    storage.setItem(key, JSON.stringify(snapshot));
  } catch {
    try {
      storage.setItem(key, JSON.stringify(trimSnapshotForSessionQuota(snapshot)));
    } catch {
      /* Session storage persistence is best-effort; in-memory cache stays intact. */
    }
  }
}

export function saveActiveDiscoverSession(
  ownerKey: string,
  snapshot: DiscoverSessionSnapshot,
): void {
  const normalizedOwner = normalizeOwnerKey(ownerKey);
  activeMemoryCache.set(normalizedOwner, snapshot);
  writeSessionStorageBestEffort(normalizedOwner, snapshot);
}

export function updateActiveDiscoverScrollTop(
  ownerKey: string,
  scrollTop: number,
): void {
  const normalizedOwner = normalizeOwnerKey(ownerKey);
  const current = activeMemoryCache.get(normalizedOwner);
  if (!current) return;
  const next: DiscoverSessionSnapshot = { ...current, scrollTop };
  activeMemoryCache.set(normalizedOwner, next);

  const now = Date.now();
  const prevAt = lastScrollWriteAt.get(normalizedOwner) ?? 0;
  if (now - prevAt >= SCROLL_PERSIST_THROTTLE_MS) {
    lastScrollWriteAt.set(normalizedOwner, now);
    writeSessionStorageBestEffort(normalizedOwner, next);
  }
}

export function loadActiveDiscoverSession(
  ownerKey: string,
): DiscoverSessionSnapshot | null {
  const normalizedOwner = normalizeOwnerKey(ownerKey);
  const cached = activeMemoryCache.get(normalizedOwner);
  if (cached) return cached;

  const storage = safeSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(sessionStorageKey(normalizedOwner));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isValidSnapshot(parsed)) return null;
    activeMemoryCache.set(normalizedOwner, parsed);
    return parsed;
  } catch {
    return null;
  }
}

export function clearActiveDiscoverSession(ownerKey: string): void {
  const normalizedOwner = normalizeOwnerKey(ownerKey);
  activeMemoryCache.delete(normalizedOwner);
  lastScrollWriteAt.delete(normalizedOwner);
  const storage = safeSessionStorage();
  if (!storage) return;
  try {
    storage.removeItem(sessionStorageKey(normalizedOwner));
  } catch {
    /* Best-effort cleanup. */
  }
}

interface StoredIdbRecord {
  storageKey: string;
  ownerKey: string;
  id: string;
  snapshot: DiscoverSessionSnapshot;
}

function openHistoryDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "storageKey" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPut(
  ownerKey: string,
  id: string,
  snapshot: DiscoverSessionSnapshot,
): Promise<boolean> {
  const db = await openHistoryDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      const record: StoredIdbRecord = {
        storageKey: `${ownerKey}::${id}`,
        ownerKey,
        id,
        snapshot,
      };
      store.put(record);
      tx.oncomplete = () => {
        db.close();
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
      tx.onabort = () => {
        db.close();
        resolve(false);
      };
    } catch {
      db.close();
      resolve(false);
    }
  });
}

async function idbGet(
  ownerKey: string,
  id: string,
): Promise<DiscoverSessionSnapshot | null> {
  const db = await openHistoryDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const store = tx.objectStore(IDB_STORE);
      const req = store.get(`${ownerKey}::${id}`);
      req.onsuccess = () => {
        const record = req.result as StoredIdbRecord | undefined;
        db.close();
        resolve(record && isValidSnapshot(record.snapshot) ? record.snapshot : null);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      db.close();
      resolve(null);
    }
  });
}

async function idbDelete(ownerKey: string, id: string): Promise<void> {
  const db = await openHistoryDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      const store = tx.objectStore(IDB_STORE);
      store.delete(`${ownerKey}::${id}`);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
      tx.onabort = () => {
        db.close();
        resolve();
      };
    } catch {
      db.close();
      resolve();
    }
  });
}

function writeHistoryIndex(ownerKey: string, list: DiscoverHistoryMeta[]): void {
  const storage = safeLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(historyIndexKey(ownerKey), JSON.stringify(list));
  } catch {
    /* Best-effort persistence. */
  }
}

export function listDiscoverHistory(ownerKey: string): DiscoverHistoryMeta[] {
  const normalizedOwner = normalizeOwnerKey(ownerKey);
  const storage = safeLocalStorage();
  if (!storage) return [];
  try {
    const raw = storage.getItem(historyIndexKey(normalizedOwner));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DiscoverHistoryMeta =>
        Boolean(item)
        && typeof item === "object"
        && typeof (item as DiscoverHistoryMeta).id === "string"
        && typeof (item as DiscoverHistoryMeta).query === "string"
        && typeof (item as DiscoverHistoryMeta).updatedAt === "number",
    );
  } catch {
    return [];
  }
}

async function savePayloadFallback(
  ownerKey: string,
  id: string,
  snapshot: DiscoverSessionSnapshot,
): Promise<void> {
  const fbKey = `${ownerKey}::${id}`;
  fallbackSnapshotMap.set(fbKey, snapshot);
  const wroteIdb = await idbPut(ownerKey, id, snapshot);
  if (wroteIdb) return;
  const storage = safeLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(historyFallbackKey(ownerKey, id), JSON.stringify(snapshot));
  } catch {
    /* Fallback to in-memory map if localStorage is full. */
  }
}

async function deletePayload(ownerKey: string, id: string): Promise<void> {
  fallbackSnapshotMap.delete(`${ownerKey}::${id}`);
  await idbDelete(ownerKey, id);
  const storage = safeLocalStorage();
  if (!storage) return;
  try {
    storage.removeItem(historyFallbackKey(ownerKey, id));
  } catch {
    /* Best-effort cleanup. */
  }
}

export function buildDiscoverHistoryMeta(
  snapshot: DiscoverSessionSnapshot,
  updatedAt = Date.now(),
): DiscoverHistoryMeta {
  const id = buildDiscoverHistoryId(snapshot.query, snapshot.scope, snapshot.source);
  const nonLowCount = snapshot.papers.filter((p) => !p.lowRelevance).length;
  const corePaperCount = nonLowCount > 0 ? nonLowCount : snapshot.papers.length;
  const clusterLabels = (snapshot.graphData?.summary.clusters ?? [])
    .filter((c) => c.id !== "other")
    .slice(0, 3)
    .map((c) => c.label);

  return {
    id,
    query: snapshot.query.trim(),
    scope: snapshot.scope,
    source: snapshot.source,
    updatedAt,
    paperCount: snapshot.papers.length,
    corePaperCount,
    hasGraph: Boolean(snapshot.graphData),
    hasBrief: Boolean(snapshot.brief.briefText.trim()),
    clusterLabels,
  };
}

export function mergeDiscoverHistoryLists(
  local: DiscoverHistoryMeta[],
  remote: DiscoverHistoryMeta[],
): DiscoverHistoryMeta[] {
  const byId = new Map<string, DiscoverHistoryMeta>();
  for (const item of [...local, ...remote]) {
    if (!item || typeof item.id !== "string" || typeof item.query !== "string") continue;
    const prev = byId.get(item.id);
    if (!prev || item.updatedAt > prev.updatedAt) {
      byId.set(item.id, item);
    }
  }
  return [...byId.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    .slice(0, MAX_HISTORY_ENTRIES);
}

export function syncDiscoverHistoryFromServer(
  ownerKey: string,
  remoteItems: DiscoverHistoryMeta[],
): DiscoverHistoryMeta[] {
  const normalizedOwner = normalizeOwnerKey(ownerKey);
  const local = listDiscoverHistory(normalizedOwner);
  const merged = mergeDiscoverHistoryLists(local, remoteItems);
  writeHistoryIndex(normalizedOwner, merged);
  return merged;
}

export async function cacheDiscoverHistorySnapshotLocally(
  ownerKey: string,
  snapshot: DiscoverSessionSnapshot,
): Promise<void> {
  const normalizedOwner = normalizeOwnerKey(ownerKey);
  const id =
    snapshot.historyId ||
    buildDiscoverHistoryId(snapshot.query, snapshot.scope, snapshot.source);
  await savePayloadFallback(normalizedOwner, id, {
    ...snapshot,
    historyId: id,
  });
}

export async function saveDiscoverHistorySnapshot(
  ownerKey: string,
  snapshot: DiscoverSessionSnapshot,
): Promise<DiscoverHistoryMeta[]> {
  const normalizedOwner = normalizeOwnerKey(ownerKey);
  const existing = listDiscoverHistory(normalizedOwner);
  if (
    snapshot.query.trim().length < 2
    || (snapshot.papers.length === 0 && !snapshot.hasCompleted)
  ) {
    return existing;
  }

  const now = Date.now();
  const meta = buildDiscoverHistoryMeta(snapshot, now);
  const id = meta.id;

  const next = [meta, ...existing.filter((item) => item.id !== id)];
  const kept = next.slice(0, MAX_HISTORY_ENTRIES);
  const evicted = next.slice(MAX_HISTORY_ENTRIES);

  writeHistoryIndex(normalizedOwner, kept);
  const payloadSnapshot: DiscoverSessionSnapshot = {
    ...snapshot,
    savedAt: now,
    historyId: id,
  };
  await savePayloadFallback(normalizedOwner, id, payloadSnapshot);

  for (const dropped of evicted) {
    await deletePayload(normalizedOwner, dropped.id);
  }
  return kept;
}

export async function loadDiscoverHistorySnapshot(
  ownerKey: string,
  id: string,
): Promise<DiscoverSessionSnapshot | null> {
  const normalizedOwner = normalizeOwnerKey(ownerKey);
  const idbSnapshot = await idbGet(normalizedOwner, id);
  if (idbSnapshot) return idbSnapshot;

  const mem = fallbackSnapshotMap.get(`${normalizedOwner}::${id}`);
  if (mem) return mem;

  const storage = safeLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(historyFallbackKey(normalizedOwner, id));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isValidSnapshot(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function deleteDiscoverHistoryEntry(
  ownerKey: string,
  id: string,
): Promise<DiscoverHistoryMeta[]> {
  const normalizedOwner = normalizeOwnerKey(ownerKey);
  const existing = listDiscoverHistory(normalizedOwner);
  const next = existing.filter((item) => item.id !== id);
  writeHistoryIndex(normalizedOwner, next);
  await deletePayload(normalizedOwner, id);
  return next;
}

export async function clearDiscoverHistory(ownerKey: string): Promise<void> {
  const normalizedOwner = normalizeOwnerKey(ownerKey);
  const existing = listDiscoverHistory(normalizedOwner);
  for (const item of existing) {
    await deletePayload(normalizedOwner, item.id);
  }
  const storage = safeLocalStorage();
  if (!storage) return;
  try {
    storage.removeItem(historyIndexKey(normalizedOwner));
  } catch {
    /* Best-effort cleanup. */
  }
}

export function formatRelativeTimeZh(
  timestamp: number,
  now = Date.now(),
): string {
  const diff = Math.max(0, now - timestamp);
  if (diff < 60_000) return m.disc_hist_just_now();
  if (diff < 3_600_000) return m.disc_hist_mins_ago({ count: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return m.disc_hist_hours_ago({ count: Math.floor(diff / 3_600_000) });
  if (diff < 7 * 86_400_000) return m.disc_hist_days_ago({ count: Math.floor(diff / 86_400_000) });
  const date = new Date(timestamp);
  return date.toLocaleDateString(getLocale(), { month: "short", day: "numeric" });
}

export function __resetDiscoverHistoryMemoryForTests(): void {
  activeMemoryCache.clear();
  fallbackSnapshotMap.clear();
  lastScrollWriteAt.clear();
}
