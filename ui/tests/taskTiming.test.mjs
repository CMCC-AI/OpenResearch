import assert from "node:assert/strict";
import test from "node:test";
import { overwriteGetLocale } from "../src/paraglide/runtime.js";
import { formatAgo, formatDuration, formatTaskTiming } from "../src/taskTiming.ts";

overwriteGetLocale(() => "zh-CN");

test("durations read in minutes and flag hour-scale stalls", () => {
  assert.equal(formatDuration(30_000), "不到 1 分钟");
  assert.equal(formatDuration(60_000), "1 分钟");
  assert.equal(formatDuration(13 * 60_000), "13 分钟");
  assert.equal(formatDuration(2 * 3600_000), "2 小时");
  assert.equal(formatDuration(2 * 3600_000 + 13 * 60_000), "2 小时 13 分钟");
});

test("recency speaks in plain relative terms", () => {
  assert.equal(formatAgo(5_000), "刚刚");
  assert.equal(formatAgo(2 * 60_000), "2 分钟前");
  assert.equal(formatAgo(3 * 3600_000), "3 小时前");
});

test("task timing reports elapsed with last output, waiting or nothing extra", () => {
  const now = 1_000_000_000_000;
  assert.equal(
    formatTaskTiming({ startedAt: now - 5 * 60_000, now, lastOutputAt: now - 2 * 60_000 }),
    "已运行 5 分钟 · 最近输出 2 分钟前",
  );
  assert.equal(formatTaskTiming({ startedAt: now - 3 * 60_000, now, lastOutputAt: null }), "已运行 3 分钟 · 暂无输出");
  assert.equal(formatTaskTiming({ startedAt: now - 120_000, now }), "已运行 2 分钟");
  // 时钟倒挂或坏数据宁可不说，也不给一句怪话。
  assert.equal(formatTaskTiming({ startedAt: now + 60_000, now, lastOutputAt: now }), null);
  assert.equal(formatTaskTiming({ startedAt: Number.NaN, now, lastOutputAt: now }), null);
});
