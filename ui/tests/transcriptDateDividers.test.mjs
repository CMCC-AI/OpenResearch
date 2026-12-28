import assert from "node:assert/strict";
import test from "node:test";
import {
  formatTranscriptDateLabel,
  insertTranscriptDateDividers,
  transcriptDayKey,
} from "../src/transcriptTree.ts";

const at = (year, month, day, hour = 10) => new Date(year, month - 1, day, hour, 0, 0).getTime();

test("single-day conversation from today omits date dividers", () => {
  const now = at(2026, 12, 28, 18);
  const rows = [
    { kind: "message", id: "m1", message: { id: "m1", role: "user", createdAt: at(2026, 12, 28, 9) } },
    { kind: "message", id: "m2", message: { id: "m2", role: "assistant", createdAt: at(2026, 12, 28, 10) } },
  ];
  const result = insertTranscriptDateDividers(rows, { now });
  assert.equal(result.length, 2);
  assert.ok(result.every((row) => row.kind === "message"));
});

test("multi-day conversation inserts dividers on day boundaries and skips local optimistic rows", () => {
  const now = at(2026, 12, 28, 18);
  const rows = [
    { kind: "message", id: "m1", message: { id: "m1", role: "user", createdAt: at(2026, 12, 26, 9) } },
    { kind: "message", id: "m2", message: { id: "m2", role: "assistant", createdAt: at(2026, 12, 26, 10) } },
    { kind: "message", id: "m3", message: { id: "m3", role: "user", createdAt: at(2026, 12, 28, 11) } },
    { kind: "message", id: "local:tmp", message: { id: "local:tmp", role: "user", createdAt: at(2026, 12, 29, 0) } },
  ];
  const result = insertTranscriptDateDividers(rows, {
    now,
    isLocal: (id) => id.startsWith("local:"),
  });
  assert.deepEqual(
    result.map((r) => r.kind === "date" ? r.dayKey : r.id),
    ["2026-12-26", "m1", "m2", "2026-12-28", "m3", "local:tmp"],
  );
});

test("formatTranscriptDateLabel formats today, yesterday, and older dates", () => {
  const now = at(2026, 12, 28, 18);
  assert.equal(transcriptDayKey(now), "2026-12-28");
  assert.equal(formatTranscriptDateLabel(at(2026, 12, 28, 9), now, "zh-CN"), "今天");
  assert.equal(formatTranscriptDateLabel(at(2026, 12, 27, 9), now, "zh-CN"), "昨天");
  assert.equal(formatTranscriptDateLabel(at(2026, 12, 28, 9), now, "en"), "Today");
  assert.equal(formatTranscriptDateLabel(at(2026, 12, 27, 9), now, "en"), "Yesterday");
  const older = formatTranscriptDateLabel(at(2025, 3, 15, 9), now, "en");
  assert.ok(older.includes("2025"));
});
