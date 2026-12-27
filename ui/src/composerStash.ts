import type { ChatTextAnnotation } from "./api";
import type { WorkMode } from "./components/WorkModeSwitch";

/** Per-chat stash for unsent composer content (draft, attachments, annotations). */
export interface ComposerAttachment {
  /** Kept in the draft until transferred to the project material store. */
  file?: File;
  dataUrl: string;
  mediaType: string;
  name?: string;
  size: number;
}

export interface ComposerAnnotation extends ChatTextAnnotation {
  id: string;
  range?: Range;
}

export interface ComposerStash {
  draft: string;
  workMode?: WorkMode;
  /** 新会话预选绑定的保存工作流；首条消息发送时随会话创建一起落库。 */
  workflowDraftId?: string | null;
  attachments: ComposerAttachment[];
  annotations: ComposerAnnotation[];
}

export const EMPTY_COMPOSER_STASH: ComposerStash = {
  draft: "",
  attachments: [],
  annotations: [],
};

/** Serializable subset persisted across page reloads in `sessionStorage`. */
export interface PersistedComposerDraft {
  draft: string;
  workMode?: WorkMode;
  workflowDraftId?: string | null;
  updatedAt: number;
}

export interface DraftStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export const COMPOSER_DRAFT_STORAGE_KEY = "mobilesci:composer-drafts:v1";
export const MAX_PERSISTED_DRAFTS = 32;
export const MAX_PERSISTED_DRAFT_BYTES = 64 * 1024;
const PERSIST_DEBOUNCE_MS = 250;

const utf8Encoder = new TextEncoder();

function byteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function defaultSessionStorage(): DraftStorageLike | null {
  try {
    if (typeof window !== "undefined" && window.sessionStorage) {
      return window.sessionStorage;
    }
  } catch {
    // Private browsing or blocked storage.
  }
  return null;
}

export function createDraftPersistence(
  getStorage: () => DraftStorageLike | null = defaultSessionStorage,
  now: () => number = () => Date.now(),
) {
  let cache: Record<string, PersistedComposerDraft> | null = null;
  let dirty = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const load = (): Record<string, PersistedComposerDraft> => {
    if (cache) return cache;
    const storage = getStorage();
    if (!storage) {
      cache = {};
      return cache;
    }
    try {
      const raw = storage.getItem(COMPOSER_DRAFT_STORAGE_KEY);
      if (!raw) {
        cache = {};
        return cache;
      }
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        cache = {};
        return cache;
      }
      const next: Record<string, PersistedComposerDraft> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
        const entry = value as Record<string, unknown>;
        if (typeof entry.draft !== "string") continue;
        next[key] = {
          draft: entry.draft,
          ...(typeof entry.workMode === "string" ? { workMode: entry.workMode as WorkMode } : {}),
          ...(typeof entry.workflowDraftId === "string" || entry.workflowDraftId === null
            ? { workflowDraftId: entry.workflowDraftId }
            : {}),
          updatedAt: typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
        };
      }
      cache = next;
    } catch {
      cache = {};
    }
    return cache;
  };

  const prune = (entries: Record<string, PersistedComposerDraft>) => {
    const keys = Object.keys(entries);
    if (keys.length <= MAX_PERSISTED_DRAFTS) return;
    keys.sort((a, b) => (entries[a]?.updatedAt ?? 0) - (entries[b]?.updatedAt ?? 0));
    const dropCount = keys.length - MAX_PERSISTED_DRAFTS;
    for (let i = 0; i < dropCount; i += 1) {
      delete entries[keys[i]];
    }
  };

  const flush = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (!dirty || !cache) return;
    dirty = false;
    const storage = getStorage();
    if (!storage) return;
    try {
      const keys = Object.keys(cache);
      if (keys.length === 0) {
        storage.removeItem(COMPOSER_DRAFT_STORAGE_KEY);
      } else {
        storage.setItem(COMPOSER_DRAFT_STORAGE_KEY, JSON.stringify(cache));
      }
    } catch {
      // QuotaExceededError or disabled storage — keep in-memory cache working.
    }
  };

  const scheduleFlush = () => {
    dirty = true;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(flush, PERSIST_DEBOUNCE_MS);
  };

  return {
    read(key: string): PersistedComposerDraft | undefined {
      return load()[key];
    },
    write(
      key: string,
      stash: Pick<ComposerStash, "draft" | "workMode" | "workflowDraftId">,
      immediate = false,
    ) {
      const entries = load();
      const hasContent = stash.draft !== "" || Boolean(stash.workflowDraftId);
      if (!hasContent) {
        if (key in entries) {
          delete entries[key];
          if (immediate) {
            dirty = true;
            flush();
          } else {
            scheduleFlush();
          }
        }
        return;
      }
      if (byteLength(stash.draft) > MAX_PERSISTED_DRAFT_BYTES) {
        // Avoid blowing up sessionStorage quota with giant pastes; keep in-memory only.
        if (key in entries) {
          delete entries[key];
          if (immediate) {
            dirty = true;
            flush();
          } else {
            scheduleFlush();
          }
        }
        return;
      }
      entries[key] = {
        draft: stash.draft,
        ...(stash.workMode ? { workMode: stash.workMode } : {}),
        ...(stash.workflowDraftId !== undefined ? { workflowDraftId: stash.workflowDraftId } : {}),
        updatedAt: now(),
      };
      prune(entries);
      if (immediate) {
        dirty = true;
        flush();
      } else {
        scheduleFlush();
      }
    },
    remove(key: string) {
      const entries = load();
      if (!(key in entries)) return;
      delete entries[key];
      dirty = true;
      flush();
    },
    flush,
    resetForTest() {
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      cache = null;
      dirty = false;
    },
  };
}

const persistedDrafts = createDraftPersistence();

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", () => persistedDrafts.flush());
}

/** Synchronously flush any pending debounced draft writes to `sessionStorage`. */
export function flushComposerStash() {
  persistedDrafts.flush();
}

/** Persist the serializable portion of a composer draft (never binary attachments). */
export function persistComposerDraft(
  key: string,
  stash: Pick<ComposerStash, "draft" | "workMode" | "workflowDraftId">,
  immediate = false,
) {
  persistedDrafts.write(key, stash, immediate);
}

/** Immediately clear any persisted draft for a composer key (e.g. after send). */
export function clearPersistedComposerDraft(key: string) {
  persistedDrafts.remove(key);
}

/** Read a draft from the in-memory stash, falling back to `sessionStorage` after reload. */
export function restoreComposerStash(generation: number, key: string): ComposerStash {
  const inMemory = getComposerStashStore(generation).get(key);
  if (inMemory) return inMemory;
  const persisted = persistedDrafts.read(key);
  if (!persisted) return EMPTY_COMPOSER_STASH;
  return {
    draft: persisted.draft,
    ...(persisted.workMode ? { workMode: persisted.workMode } : {}),
    ...(persisted.workflowDraftId !== undefined ? { workflowDraftId: persisted.workflowDraftId } : {}),
    attachments: [],
    annotations: [],
  };
}

/** What a composer scope leaves behind, or null when it holds nothing of the
 * user's — empty, or only the untouched demo prefill, which re-seeds itself.
 * Annotation Ranges reference transcript DOM that won't exist on return. */
export function composerStashContent(
  live: ComposerStash,
  prefillDraft: string | null,
): ComposerStash | null {
  const emptyDraft = live.draft === "" || live.draft === prefillDraft;
  if (emptyDraft && live.attachments.length === 0 && live.annotations.length === 0 && !live.workflowDraftId) {
    return null;
  }
  return {
    ...live,
    annotations: live.annotations.map(({ range: _range, ...annotation }) => annotation),
  };
}

/** Cross-page draft seeding (e.g. an entry jumping into a conversation):
 * prepend without duplicating an identical opening; sending stays manual. */
export function stageComposerDraft(generation: number, key: string, text: string) {
  const stashes = getComposerStashStore(generation);
  const existing = stashes.get(key);
  const draft = existing?.draft.startsWith(text) ? existing.draft : text + (existing?.draft ?? "");
  stashes.set(key, { ...EMPTY_COMPOSER_STASH, ...existing, draft });
  persistedDrafts.write(key, {
    draft,
    workMode: existing?.workMode,
    workflowDraftId: existing?.workflowDraftId,
  }, true);
}

// Route navigation unmounts the chat; keep drafts in memory until the runtime identity changes.
let stashGeneration = -1;
let routeStashes = new Map<string, ComposerStash>();
let researchSubmissions = new Map<string, ComposerStash>();
export function getComposerStashStore(generation: number): Map<string, ComposerStash> {
  if (generation !== stashGeneration) {
    routeStashes = new Map();
    researchSubmissions = new Map();
    stashGeneration = generation;
  }
  return routeStashes;
}

/** Explicit home submissions are separate from drafts: restoring a draft must
 * never send it. Consume before sending so remounts and StrictMode cannot replay. */
export function getResearchSubmissionStore(generation: number): Map<string, ComposerStash> {
  getComposerStashStore(generation);
  return researchSubmissions;
}
