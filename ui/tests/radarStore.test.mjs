import assert from "node:assert/strict";
import test from "node:test";
import { overwriteGetLocale } from "../src/paraglide/runtime.js";
overwriteGetLocale(() => "zh-CN");
import {
  formatRadarFreshnessZh,
  loadRadarSnapshot,
  saveRadarSnapshot,
} from "../src/product/radarStore.ts";

function installMemoryStorage({ quotaBytes = Infinity } = {}) {
  const map = new Map();
  globalThis.localStorage = {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      if (value.length > quotaBytes) {
        throw new Error("QuotaExceededError");
      }
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    clear() {
      map.clear();
    },
  };
  return map;
}

function samplePayload(overrides = {}) {
  return {
    tab: "all",
    status: "fresh",
    refreshing: true,
    fetchedAt: 1_700_000_000_000,
    searchTarget: { query: "coding agent harness LLM", scope: "ai" },
    projects: [],
    entries: [
      {
        paper: {
          source: "huggingface",
          id: "2612.00001",
          title: "Agent Harness Paper",
          abstract: "A".repeat(400),
        },
        badgeLabel: "AI / Agent 前沿",
        channelKind: "discipline",
        presetId: "ai-agent",
        scope: "ai",
        searchQuery: "coding agent harness LLM",
        signalReason: "社区热门",
      },
    ],
    sourcesUsed: ["huggingface"],
    lastError: null,
    ...overrides,
  };
}

test("radarStore isolates owners, skips empty payloads, and clears refreshing flag", () => {
  installMemoryStorage();

  saveRadarSnapshot("user-a", "all", samplePayload());
  saveRadarSnapshot("user-a", "embodied", samplePayload({ tab: "embodied", entries: [] }));

  const loadedA = loadRadarSnapshot("user-a", "all");
  assert.ok(loadedA);
  assert.equal(loadedA.entries.length, 1);
  assert.equal(loadedA.refreshing, false);
  assert.equal(loadRadarSnapshot("user-a", "embodied"), null);
  assert.equal(loadRadarSnapshot("user-b", "all"), null);
});

test("radarStore falls back to trimmed abstracts when quota is tight", () => {
  const full = JSON.stringify({ ...samplePayload(), refreshing: false });
  installMemoryStorage({ quotaBytes: full.length - 20 });

  saveRadarSnapshot("local", "all", samplePayload());
  const loaded = loadRadarSnapshot("local", "all");
  assert.ok(loaded);
  assert.ok(loaded.entries[0].paper.abstract.length <= 282);
  assert.ok(loaded.entries[0].paper.abstract.endsWith("…"));
});

test("formatRadarFreshnessZh formats minutes, hours, and days cleanly", () => {
  const now = 1_700_000_000_000;
  assert.equal(formatRadarFreshnessZh(null, now), null);
  assert.equal(formatRadarFreshnessZh(now - 20_000, now), "刚刚更新");
  assert.equal(formatRadarFreshnessZh(now - 12 * 60_000, now), "12 分钟前更新");
  assert.equal(formatRadarFreshnessZh(now - 3 * 3600_000, now), "3 小时前更新");
  assert.equal(formatRadarFreshnessZh(now - 48 * 3600_000, now), "2 天前更新");
});
