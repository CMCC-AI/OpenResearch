import assert from "node:assert/strict";
import test from "node:test";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  createDraftPersistence,
  MAX_PERSISTED_DRAFT_BYTES,
  MAX_PERSISTED_DRAFTS,
} from "../src/composerStash.ts";

function makeMemoryStorage() {
  const data = new Map();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: (key) => { data.delete(key); },
  };
}

test("persists serializable draft fields across reload and clears on send", () => {
  const storage = makeMemoryStorage();
  let clock = 100;
  const writer = createDraftPersistence(() => storage, () => clock++);

  writer.write("chat-1", { draft: "分析 RNA-seq 结果", workMode: "research", workflowDraftId: "wf-9" }, true);
  assert.ok(storage.getItem(COMPOSER_DRAFT_STORAGE_KEY));

  // Simulate reload with a fresh persistence instance reading the same storage.
  const reader = createDraftPersistence(() => storage, () => clock++);
  const restored = reader.read("chat-1");
  assert.equal(restored?.draft, "分析 RNA-seq 结果");
  assert.equal(restored?.workMode, "research");
  assert.equal(restored?.workflowDraftId, "wf-9");
  // Binary attachments are never stored in sessionStorage.
  assert.equal("attachments" in (restored ?? {}), false);

  reader.remove("chat-1");
  const afterClear = createDraftPersistence(() => storage, () => clock++);
  assert.equal(afterClear.read("chat-1"), undefined);
  assert.equal(storage.getItem(COMPOSER_DRAFT_STORAGE_KEY), null);
});

test("enforces 32-entry LRU eviction and 64 KiB per-draft cap", () => {
  const storage = makeMemoryStorage();
  let clock = 1;
  const store = createDraftPersistence(() => storage, () => clock++);

  for (let i = 0; i < MAX_PERSISTED_DRAFTS + 5; i += 1) {
    store.write(`chat-${i}`, { draft: `draft ${i}` }, true);
  }
  const raw = JSON.parse(storage.getItem(COMPOSER_DRAFT_STORAGE_KEY) ?? "{}");
  assert.equal(Object.keys(raw).length, MAX_PERSISTED_DRAFTS);
  assert.equal(raw["chat-0"], undefined);
  assert.equal(raw[`chat-${MAX_PERSISTED_DRAFTS + 4}`].draft, `draft ${MAX_PERSISTED_DRAFTS + 4}`);

  // Oversized draft (> 64 KiB) is dropped from sessionStorage cleanly.
  store.write("chat-big", { draft: "x".repeat(MAX_PERSISTED_DRAFT_BYTES + 10) }, true);
  assert.equal(store.read("chat-big"), undefined);
});

test("survives QuotaExceededError without throwing", () => {
  const broken = {
    getItem: () => null,
    setItem: () => { throw new Error("QuotaExceededError"); },
    removeItem: () => { throw new Error("QuotaExceededError"); },
  };
  const store = createDraftPersistence(() => broken, () => 1);
  assert.doesNotThrow(() => {
    store.write("chat-1", { draft: "hello" }, true);
    store.remove("chat-1");
  });
});
