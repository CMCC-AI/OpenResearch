import assert from "node:assert/strict";
import test from "node:test";
import {
  formatMemoryRatio,
  formatVramRatio,
  usagePercent,
  usageToneClass,
} from "../src/components/settings/localUsageFormat.ts";

test("usagePercent clamps to 0..100 and degrades on invalid inputs", () => {
  assert.equal(usagePercent(50, 100), 50);
  assert.equal(usagePercent(125, 100), 100);
  assert.equal(usagePercent(-5, 100), 0);
  assert.equal(usagePercent(10, 0), null);
  assert.equal(usagePercent(null, 100), null);
  assert.equal(usagePercent(10, null), null);
});

test("usageToneClass maps warning and danger thresholds", () => {
  assert.equal(usageToneClass(null), "bg-muted");
  assert.equal(usageToneClass(42), "bg-primary");
  assert.equal(usageToneClass(75), "bg-accent-amber");
  assert.equal(usageToneClass(90), "bg-accent-red");
});

test("formatMemoryRatio and formatVramRatio format readable ratios", () => {
  const gib = 1024 ** 3;
  assert.equal(formatMemoryRatio(16 * gib, 32 * gib), "16.0 GiB / 32.0 GiB");
  assert.equal(formatMemoryRatio(null, 32 * gib), "32.0 GiB");
  assert.equal(formatMemoryRatio(null, null), "—");
  assert.equal(formatVramRatio(40960, 81920), "40.0 GiB / 80.0 GiB");
  assert.equal(formatVramRatio(null, null), "—");
});
