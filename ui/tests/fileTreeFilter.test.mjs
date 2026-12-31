import assert from "node:assert/strict";
import test from "node:test";
import {
  filterArtifactEntries,
  filterFilePaths,
  tokenizeTreeQuery,
} from "../src/components/fileTreeFilter.ts";

test("tokenizeTreeQuery splits whitespace and lower-cases tokens", () => {
  assert.deepEqual(tokenizeTreeQuery("  Src  Train.PY "), ["src", "train.py"]);
  assert.deepEqual(tokenizeTreeQuery("   "), []);
});

test("filterFilePaths matches multi-token substrings and expands ancestors", () => {
  const paths = [
    "README.md",
    "src/models/encoder.py",
    "src/models/decoder.py",
    "src/train/loop.py",
    "docs/guide.md",
  ];
  const result = filterFilePaths(paths, "src dec");
  assert.deepEqual(result.matchedPaths, ["src/models/decoder.py"]);
  assert.equal(result.firstMatch, "src/models/decoder.py");
  assert.deepEqual([...result.autoExpandDirs].sort(), ["src", "src/models"]);

  const empty = filterFilePaths(paths, "   ");
  assert.equal(empty.matchedPaths.length, paths.length);
  assert.equal(empty.autoExpandDirs.size, 0);

  const none = filterFilePaths(paths, "nonexistent");
  assert.deepEqual(none.matchedPaths, []);
  assert.equal(none.firstMatch, null);
});

test("filterArtifactEntries retains matching leaves and their ancestor folders", () => {
  const entries = [
    {
      path: "reports",
      isDir: true,
      children: [
        { path: "reports/summary.html", isDir: false },
        { path: "reports/metrics.csv", isDir: false },
      ],
    },
    {
      path: "figures",
      isDir: true,
      children: [{ path: "figures/loss.png", isDir: false }],
    },
  ];
  const result = filterArtifactEntries(entries, "summary html");
  assert.equal(result.matchCount, 1);
  assert.equal(result.firstMatch, "reports/summary.html");
  assert.deepEqual([...result.autoExpandDirs], ["reports"]);
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].path, "reports");
  assert.equal(result.entries[0].children?.length, 1);
});
