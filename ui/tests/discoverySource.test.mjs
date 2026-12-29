import test from "node:test";
import assert from "node:assert/strict";
import { canReuseDiscovery, discoverySource } from "../src/product/discoverySource.ts";
import { resolveClusterScope } from "../src/paperListView.ts";

const papers = ["W1", "W2"].map(id => ({ source: "openalex", id }));
const snapshot = { source: "openalex", papers, graphData: null };

test("discovery reuses only OpenAlex searches without automatic external papers", () => {
  assert.equal(discoverySource, "openalex");
  assert.equal(canReuseDiscovery(snapshot), true);
  assert.equal(canReuseDiscovery(null), false);
  assert.equal(canReuseDiscovery({ ...snapshot, source: "all" }), false);
  assert.equal(canReuseDiscovery({ ...snapshot, papers: [...papers, { source: "pubmed" }] }), false);
  const graphData = { graph: { nodes: [{ kind: "anchor" }] } };
  assert.equal(canReuseDiscovery({ ...snapshot, graphData }), false);
});

test("the table keeps graph inputs and selects cluster rows by their original index", () => {
  const clusters = new Map([[1, "c"]]);
  assert.equal(resolveClusterScope(papers, clusters, null, []).papers, papers);
  assert.deepEqual(resolveClusterScope(papers, clusters, "c", []).papers, [papers[1]]);
});
