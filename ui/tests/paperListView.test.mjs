import test from "node:test";
import assert from "node:assert/strict";
import {
  abstractRetryPapers,
  defaultExtractionRequest,
  groupPaperColumnValues,
  parseRunColumns,
  recordColumnValue,
  resolveCellDisplay,
  resolveClusterScope,
  resolveListPapers,
  paperStatusChip,
} from "../src/paperListView.ts";

function rec(id, paperId, value, extra = {}) {
  return {
    id,
    runId: "r1",
    paperSource: "openalex",
    paperId,
    paperTitle: `paper ${paperId}`,
    sample: "",
    indicator: "",
    valueRaw: "",
    unitRaw: "",
    medium: "",
    method: "",
    technique: "",
    page: 2,
    lineStart: 5,
    lineEnd: 9,
    excerpt: "excerpt",
    verifyStatus: "verified",
    values: { value },
    createdAt: 1,
    ...extra,
  };
}

test("recordColumnValue reads values object, valuesJson string and legacy fallback", () => {
  assert.equal(recordColumnValue(rec("a", "p1", "12"), "value"), "12");
  assert.equal(
    recordColumnValue(rec("b", "p1", "", { values: undefined, valuesJson: '{"metric":"0.82"}' }), "metric"),
    "0.82",
  );
  assert.equal(
    recordColumnValue(rec("c", "p1", "", { values: undefined, valuesJson: "", valueRaw: " 3.5 " }), "value"),
    "3.5",
  );
});

test("groupPaperColumnValues groups distinct values and merges identical values with multiple passages", () => {
  const groups = groupPaperColumnValues(
    [rec("a", "p1", "10"), rec("b", "p1", "10"), rec("c", "p1", "20"), rec("d", "p2", "99")],
    "p1",
    "value",
  );
  assert.equal(groups.length, 2);
  assert.equal(groups[0].value, "10");
  assert.equal(groups[0].records.length, 2);
  assert.equal(groups[1].value, "20");
});

test("resolveCellDisplay distinguishes values, pending, no_fulltext, not_reported and legacy idle", () => {
  assert.equal(resolveCellDisplay([{ value: "1", records: [] }], undefined, undefined).kind, "values");
  assert.equal(resolveCellDisplay([], { paperId: "p1", status: "pending", basis: "", detail: "" }, "running").kind, "pending");
  assert.equal(
    resolveCellDisplay([], { paperId: "p1", status: "no_fulltext", basis: "", detail: "403" }, "done").kind,
    "no_fulltext",
  );
  assert.equal(
    resolveCellDisplay([], { paperId: "p1", status: "abstract", basis: "abstract", detail: "" }, "done").kind,
    "not_reported",
  );
  assert.equal(resolveCellDisplay([], undefined, "done").kind, "idle");
});

test("paperStatusChip shows fulltext / abstract / no_fulltext after run and oa hints before", () => {
  const paper = { source: "openalex", id: "p1", title: "t", abstract: "abs", oaUrl: "https://x/p.pdf" };
  assert.equal(paperStatusChip(undefined, undefined, undefined, paper).label, "有全文线索");
  assert.equal(
    paperStatusChip(undefined, undefined, { id: "p1", status: "ready" }, paper).label,
    "全文已就绪",
  );
  assert.equal(
    paperStatusChip({ paperId: "p1", status: "abstract", basis: "abstract", detail: "" }, "done", undefined, paper).label,
    "仅摘要",
  );
});

test("resolveListPapers keeps current list for overlapping runs and run list for unrelated history", () => {
  const cur = [{ id: "a", title: "A" }, { id: "b", title: "B" }];
  const run = { id: "r", status: "done" };
  assert.equal(resolveListPapers(cur, run, [{ id: "z", title: "Z" }]).length, 1);
  assert.equal(resolveListPapers([], run, [{ id: "z", title: "Z" }]).length, 1);
  assert.equal(resolveListPapers(cur, run, [{ id: "b", title: "B" }]).length, 2);
  assert.equal(parseRunColumns({ columnsJson: "bad" }).length, 0);
  assert.ok(defaultExtractionRequest("rsi").includes("rsi"));
});

test("resolveClusterScope aligns graph paperIndex with corePapers and keeps label consistent", () => {
  // 模拟第 1 篇是低相关论文：原始 papers 下标 1,2 对应 corePapers 下标 0,1。
  const allPapers = [
    { id: "low", lowRelevance: true },
    { id: "core-a" },
    { id: "core-b" },
  ];
  const corePapers = allPapers.filter((p) => !p.lowRelevance);
  const clusterByIndex = new Map([
    [0, "c1"],
    [1, "c2"],
  ]);
  const clusters = [{ id: "c1", label: "方向一" }];
  assert.deepEqual(
    resolveClusterScope(corePapers, clusterByIndex, "c1", clusters).papers.map((p) => p.id),
    ["core-a"],
  );
  assert.equal(resolveClusterScope(corePapers, clusterByIndex, "c1", clusters).label, "方向一");
  assert.equal(resolveClusterScope(corePapers, clusterByIndex, "c1", clusters).papers[0].id !== "low", true);
  assert.deepEqual(resolveClusterScope(corePapers, clusterByIndex, null, clusters), {
    papers: corePapers,
    label: null,
  });
  assert.deepEqual(resolveClusterScope(corePapers, clusterByIndex, "missing", clusters), {
    papers: corePapers,
    label: null,
  });
});

test("retry only abstract rows from the completed run snapshot", () => {
  const papers = ["a", "b", "c", "d", "e"].map((id) => ({ id }));
  const paperStates = ["abstract", "fulltext", "failed", "no_fulltext", "abstract"]
    .map((status, i) => ({ paperId: papers[i].id, status }));
  const run = { status: "done", papers, paperStates };
  assert.deepEqual(abstractRetryPapers(run), [papers[0], papers[4]]);
  assert.deepEqual(abstractRetryPapers({ ...run, status: "running" }), []);
  assert.deepEqual(abstractRetryPapers(null), []);
});

test("graph scope preserves isolated and low-ranked papers, hides out-of-scope entities and keeps source indices", async () => {
  const { scopedGraphNodes } = await import("../src/paperListView.ts");
  const papers = Array.from({length: 12}, (_, i) => ({ kind: "paper", key: "p" + i, paperIndex: i, lowRelevance: i >= 9 }));
  const nodes = [...papers, {kind: "topic", key: "a", count: 2}, {kind: "author", key: "b", count: 1}];
  const edges = [{source: "p0", target: "a"}, {source: "a", target: "p9"}, {source: "p2", target: "b"}];
  assert.equal(scopedGraphNodes(nodes, edges), nodes);
  const selected = scopedGraphNodes(nodes, edges, new Set([11, 9, 4]));
  assert.deepEqual(selected.map(n => n.key), ["p4", "p9", "p11", "a"]);
  assert.equal(selected[3].count, 1);
  assert.equal(nodes[12].count, 2);
  assert.deepEqual(scopedGraphNodes(nodes, edges, new Set()), []);
});
