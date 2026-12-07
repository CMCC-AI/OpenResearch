import assert from "node:assert/strict";
import test from "node:test";
import { parseMathSegments } from "../src/components/mathTextParser.ts";

test("parseMathSegments parses inline LaTeX superscripts cleanly and unescapes prose percent", () => {
  const segs = parseMathSegments("Harness$^2$ achieves $2.1\\times$ speedup and 83.3\\% accuracy.");
  assert.deepEqual(segs, [
    { type: "text", value: "Harness" },
    { type: "sup", value: "2" },
    { type: "text", value: " achieves " },
    { type: "math", value: "2.1\\times", display: false },
    { type: "text", value: " speedup and 83.3% accuracy." },
  ]);
});

test("parseMathSegments supports \\(...\\) and ignores currency values", () => {
  const segs = parseMathSegments("Budget is $100 to $200, while \\(O(n \\log n)\\) holds.");
  assert.deepEqual(segs, [
    { type: "text", value: "Budget is $100 to $200, while " },
    { type: "math", value: "O(n \\log n)", display: false },
    { type: "text", value: " holds." },
  ]);
});

test("parseMathSegments cleans \\emph, \\textbf, \\href, vs.\\, and parses inline Markdown links", () => {
  const segs = parseMathSegments(
    "\\emph{Raven} vs.\\ \\textbf{geo-eval-harness} with [Project Page](https://spatialdarwin.github.io/) and \\href{https://example.com}{Repo}} and $O(n^{2})$ complexity.",
  );
  assert.deepEqual(segs, [
    { type: "text", value: "Raven vs. geo-eval-harness with " },
    { type: "link", label: "Project Page", href: "https://spatialdarwin.github.io/" },
    { type: "text", value: " and Repo and " },
    { type: "math", value: "O(n^{2})", display: false },
    { type: "text", value: " complexity." },
  ]);
});
