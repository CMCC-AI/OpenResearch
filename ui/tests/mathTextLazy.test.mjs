import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseMathSegments } from "../src/components/mathTextParser.ts";

test("MathText dynamically imports katex instead of static top-level import", () => {
  const source = readFileSync(new URL("../src/components/MathText.tsx", import.meta.url), "utf8");
  assert.equal(/^\s*import\s+katex\s+from\s+["']katex["']/m.test(source), false);
  assert.equal(source.includes('import("katex")'), true);
});

test("parseMathSegments still splits plain text and inline math accurately", () => {
  const segments = parseMathSegments("Energy is $E = mc^2$ in relativity.");
  assert.equal(segments.some((s) => s.type === "math"), true);
  assert.equal(segments.some((s) => s.type === "text" && s.value.includes("Energy")), true);
});
