import assert from "node:assert/strict";
import test from "node:test";
import { overwriteGetLocale } from "../src/paraglide/runtime.js";
overwriteGetLocale(() => "zh-CN");
import {
  EMPTY_BRIEF_SNAPSHOT,
  EMPTY_GRAPH_EXTRAS,
  MAX_HISTORY_ENTRIES,
  __resetDiscoverHistoryMemoryForTests,
  buildDiscoverHistoryId,
  clearActiveDiscoverSession,
  clearDiscoverHistory,
  deleteDiscoverHistoryEntry,
  formatRelativeTimeZh,
  listDiscoverHistory,
  loadActiveDiscoverSession,
  loadDiscoverHistorySnapshot,
  mergeDiscoverHistoryLists,
  normalizeOwnerKey,
  saveActiveDiscoverSession,
  saveDiscoverHistorySnapshot,
  syncDiscoverHistoryFromServer,
  updateActiveDiscoverScrollTop,
} from "../src/product/discoverHistoryStore.ts";

function createMemoryStorage() {
  const store = new Map();
  return {
    get length() {
      return store.size;
    },
    key(index) {
      return [...store.keys()][index] ?? null;
    },
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    },
  };
}

function installWebStorages() {
  const prevLocal = globalThis.localStorage;
  const prevSession = globalThis.sessionStorage;
  globalThis.localStorage = createMemoryStorage();
  globalThis.sessionStorage = createMemoryStorage();
  __resetDiscoverHistoryMemoryForTests();
  return () => {
    globalThis.localStorage = prevLocal;
    globalThis.sessionStorage = prevSession;
    __resetDiscoverHistoryMemoryForTests();
  };
}

function makeSampleSnapshot(overrides = {}) {
  return {
    version: 1,
    savedAt: 1_700_000_000_000,
    input: "agent harness",
    query: "agent harness",
    source: "all",
    scope: "ai",
    papers: [
      {
        source: "alphaxiv",
        id: "2606.09498",
        title: "Self-Harness: Recursive Self-Improvement for Coding Agents",
        abstract: "We propose Self-Harness.",
      },
      {
        source: "crossref",
        id: "10.1000/noise",
        title: "Off-topic paper",
        abstract: "Noise.",
        lowRelevance: true,
      },
    ],
    sourceStates: { alphaxiv: { status: "ok", count: 1 } },
    activeSourcesOrder: ["alphaxiv"],
    hasCompleted: true,
    graphData: {
      graph: {
        nodes: [],
        edges: [],
        clusters: [
          { id: "c1", label: "代码智能体架构", count: 1 },
          { id: "other", label: "其他方向", count: 0 },
        ],
      },
      summary: {
        totalPapers: 1,
        openAccessCount: 1,
        openSourceCount: 1,
        clusters: [
          { id: "c1", label: "代码智能体架构", count: 1 },
          { id: "other", label: "其他方向", count: 0 },
        ],
        topVenues: [],
        anchors: [],
        clusterMode: "llm",
      },
    },
    graphExtras: EMPTY_GRAPH_EXTRAS,
    brief: EMPTY_BRIEF_SNAPSHOT,
    batchTldrMap: {},
    showBatchTldr: false,
    quickSummaryMap: {},
    rewriteSuggestion: null,
    rewriteEditedText: "",
    rewriteDismissed: false,
    viewMode: "list",
    activeClusterId: null,
    filterSource: null,
    sortMode: "relevance",
    onlyWithCode: false,
    onlyOpenAccess: false,
    onlyTopVenue: false,
    paperTypeFilter: "all",
    minCitations: 0,
    timeWindow: "all",
    foldedExpanded: false,
    selectedPapersMap: {},
    scrollTop: 0,
    ...overrides,
  };
}

test("Option 1 active session save, scrollTop update, reload from sessionStorage, and clear", (t) => {
  t.after(installWebStorages());
  const owner = normalizeOwnerKey("user-a");
  const snap = makeSampleSnapshot({ scrollTop: 120 });

  saveActiveDiscoverSession(owner, snap);
  assert.equal(loadActiveDiscoverSession(owner)?.query, "agent harness");
  assert.equal(loadActiveDiscoverSession(owner)?.scrollTop, 120);

  updateActiveDiscoverScrollTop(owner, 480);
  assert.equal(loadActiveDiscoverSession(owner)?.scrollTop, 480);

  // Clear in-memory cache while leaving sessionStorage intact to verify storage hydration.
  __resetDiscoverHistoryMemoryForTests();
  const hydrated = loadActiveDiscoverSession(owner);
  assert.equal(hydrated?.query, "agent harness");
  assert.equal(hydrated?.papers.length, 2);

  clearActiveDiscoverSession(owner);
  assert.equal(loadActiveDiscoverSession(owner), null);
});

test("Option 1 and Option 2 isolate data cleanly across owner keys", async (t) => {
  t.after(installWebStorages());
  const snapA = makeSampleSnapshot({ query: "quantum agent", input: "quantum agent" });
  const snapB = makeSampleSnapshot({ query: "protein folding", input: "protein folding" });

  saveActiveDiscoverSession("user-a", snapA);
  saveActiveDiscoverSession("user-b", snapB);
  assert.equal(loadActiveDiscoverSession("user-a")?.query, "quantum agent");
  assert.equal(loadActiveDiscoverSession("user-b")?.query, "protein folding");

  await saveDiscoverHistorySnapshot("user-a", snapA);
  await saveDiscoverHistorySnapshot("user-b", snapB);

  const listA = listDiscoverHistory("user-a");
  const listB = listDiscoverHistory("user-b");
  assert.equal(listA.length, 1);
  assert.equal(listA[0].query, "quantum agent");
  assert.equal(listB.length, 1);
  assert.equal(listB[0].query, "protein folding");
});

test("Option 2 deduplicates same query+scope+source, preserves brief/graph metadata, and enforces LRU limit", async (t) => {
  t.after(installWebStorages());
  const owner = "local";

  const baseSnap = makeSampleSnapshot({
    query: "Agent Harness",
    input: "Agent Harness",
    scope: "ai",
    source: "all",
  });
  let list = await saveDiscoverHistorySnapshot(owner, baseSnap);
  assert.equal(list.length, 1);
  assert.equal(list[0].corePaperCount, 1);
  assert.equal(list[0].paperCount, 2);
  assert.equal(list[0].hasGraph, true);
  assert.equal(list[0].hasBrief, false);
  assert.deepEqual(list[0].clusterLabels, ["代码智能体架构"]);

  // Re-saving same normalized key updates metadata instead of creating duplicate.
  const enrichedSnap = makeSampleSnapshot({
    query: "  agent   harness ",
    input: "agent harness",
    scope: "ai",
    source: "all",
    brief: {
      briefText: "## 研究总结\n核心观点 [1]。",
      briefMeta: null,
      briefMode: "llm",
      publicationVersion: 1,
    },
    graphExtras: {
      extraNodes: [
        {
          key: "extra:1",
          source: "openalex",
          id: "W1",
          title: "Anchor Paper",
          clusterId: "other",
          clusterLabel: "奠基",
          kind: "anchor",
          hasCode: false,
          hasOa: false,
        },
      ],
      extraEdges: [],
      expandedKeys: ["alphaxiv:2606.09498"],
    },
  });
  list = await saveDiscoverHistorySnapshot(owner, enrichedSnap);
  assert.equal(list.length, 1);
  assert.equal(list[0].hasBrief, true);

  const loaded = await loadDiscoverHistorySnapshot(owner, list[0].id);
  assert.equal(loaded?.brief.briefMode, "llm");
  assert.equal(loaded?.brief.publicationVersion, 1);
  assert.equal(loaded?.graphExtras.expandedKeys[0], "alphaxiv:2606.09498");

  // Push MAX_HISTORY_ENTRIES distinct entries so the first entry gets evicted.
  const evictedId = buildDiscoverHistoryId("agent harness", "ai", "all");
  for (let i = 1; i <= MAX_HISTORY_ENTRIES; i++) {
    list = await saveDiscoverHistorySnapshot(
      owner,
      makeSampleSnapshot({ query: `topic-${i}`, input: `topic-${i}` }),
    );
  }
  assert.equal(list.length, MAX_HISTORY_ENTRIES);
  assert.equal(list[0].query, `topic-${MAX_HISTORY_ENTRIES}`);
  assert.equal(list.some((item) => item.id === evictedId), false);
  assert.equal(await loadDiscoverHistorySnapshot(owner, evictedId), null);

  // Delete one and then clear remaining.
  const targetDeleteId = list[1].id;
  list = await deleteDiscoverHistoryEntry(owner, targetDeleteId);
  assert.equal(list.length, MAX_HISTORY_ENTRIES - 1);
  assert.equal(await loadDiscoverHistorySnapshot(owner, targetDeleteId), null);

  await clearDiscoverHistory(owner);
  assert.deepEqual(listDiscoverHistory(owner), []);
});

test("formatRelativeTimeZh formats recent timestamps into concise Chinese labels", () => {
  const base = 1_700_000_000_000;
  assert.equal(formatRelativeTimeZh(base - 15_000, base), "刚刚");
  assert.equal(formatRelativeTimeZh(base - 5 * 60_000, base), "5 分钟前");
  assert.equal(formatRelativeTimeZh(base - 3 * 3_600_000, base), "3 小时前");
  assert.equal(formatRelativeTimeZh(base - 2 * 86_400_000, base), "2 天前");
});

test("Option 3 merge and sync preserves newest entries across local and server lists", (t) => {
  t.after(installWebStorages());
  const local = [
    {
      id: "q1::ai::all",
      query: "q1",
      scope: "ai",
      source: "all",
      updatedAt: 100,
      paperCount: 5,
      corePaperCount: 4,
      hasGraph: true,
      hasBrief: false,
      clusterLabels: [],
    },
  ];
  const remote = [
    {
      id: "q1::ai::all",
      query: "q1",
      scope: "ai",
      source: "all",
      updatedAt: 250,
      paperCount: 6,
      corePaperCount: 6,
      hasGraph: true,
      hasBrief: true,
      clusterLabels: ["核心架构"],
    },
    {
      id: "q2::biomed::all",
      query: "q2",
      scope: "biomed",
      source: "all",
      updatedAt: 200,
      paperCount: 8,
      corePaperCount: 7,
      hasGraph: true,
      hasBrief: false,
      clusterLabels: [],
    },
  ];
  const merged = mergeDiscoverHistoryLists(local, remote);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, "q1::ai::all");
  assert.equal(merged[0].hasBrief, true);

  const synced = syncDiscoverHistoryFromServer("user-x", remote);
  assert.equal(synced.length, 2);
  assert.equal(listDiscoverHistory("user-x").length, 2);
});
