import assert from "node:assert/strict";
import test from "node:test";
import { overwriteGetLocale } from "../src/paraglide/runtime.js";
overwriteGetLocale(() => "zh-CN");
import {
  buildGraphMermaid,
  buildGraphSvg,
  buildInteractiveDiscoverHtml,
  buildResearchBundleMarkdown,
  nodeExternalUrl,
  resolveExportPositions,
  sanitizeExportFilename,
} from "../src/product/discoverExport.ts";

const samplePapers = [
  {
    source: "alphaxiv",
    id: "2606.09498",
    title: "Self-Harness <Agent> & Repair",
    abstract: "An agent harness for automated code repair & evaluation.",
    publicationDate: "2026-06-12",
    citations: 42,
    authors: ["Alice Zhang", "Bob Li"],
    arxivId: "2606.09498",
    githubRepo: "https://github.com/example/self-harness",
    oaUrl: "https://arxiv.org/pdf/2606.09498",
    tldr: "Recursive repair improves agent reliability.",
  },
  {
    source: "openalex",
    id: "W420001",
    title: "Benchmarking Tool Use in Production",
    abstract: "Evaluates </script><script>alert(1)</script> injection resistance.",
    publicationDate: "2025-11-01",
    citations: 18,
    authors: ["Carol Wang"],
  },
];

const sampleGraph = {
  nodes: [
    {
      key: "query:root",
      source: "alphaxiv",
      id: "root",
      title: "coding agent harness",
      clusterId: "other",
      clusterLabel: "研究主题",
      kind: "topic",
      hasCode: false,
      hasOa: false,
      count: 2,
    },
    {
      key: "paper:0",
      paperIndex: 0,
      source: "alphaxiv",
      id: "2606.09498",
      title: "Self-Harness <Agent> & Repair",
      year: "2026",
      citations: 42,
      clusterId: "c1",
      clusterLabel: "智能体自修复",
      kind: "paper",
      hasCode: true,
      hasOa: true,
      authors: ["Alice Zhang"],
      oaUrl: "https://arxiv.org/pdf/2606.09498",
      githubRepo: "https://github.com/example/self-harness",
    },
    {
      key: "paper:1",
      paperIndex: 1,
      source: "openalex",
      id: "W420001",
      title: "Benchmarking Tool Use in Production",
      year: "2025",
      citations: 18,
      clusterId: "c1",
      clusterLabel: "智能体自修复",
      kind: "paper",
      hasCode: false,
      hasOa: false,
    },
  ],
  edges: [
    {
      id: "e1",
      source: "query:root",
      target: "paper:0",
      kind: "topic_member",
      weight: 1,
      label: "属于",
    },
    {
      id: "e2",
      source: "paper:0",
      target: "paper:1",
      kind: "cites",
      weight: 2,
      label: "引用",
    },
  ],
  clusters: [{ id: "c1", label: "智能体自修复", count: 2 }],
};

const sampleSummary = {
  totalPapers: 2,
  openAccessCount: 1,
  openSourceCount: 1,
  clusters: [{ id: "c1", label: "智能体自修复", count: 2, representativeKeys: ["paper:0"] }],
  topVenues: [],
  anchors: [],
  clusterMode: "llm",
};

test("buildGraphSvg emits clickable SVG links and safely escapes XML text", () => {
  const positions = resolveExportPositions(sampleGraph.nodes);
  const svg = buildGraphSvg({
    nodes: sampleGraph.nodes,
    edges: sampleGraph.edges,
    positions,
    query: "coding agent harness",
  });

  assert.match(svg, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(svg, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /<a href="https:\/\/arxiv\.org\/abs\/2606\.09498" target="_blank"/);
  assert.match(svg, /<a href="https:\/\/openalex\.org\/W420001" target="_blank"/);
  assert.match(svg, /&lt;Agent&gt; &amp; Repair/);
  assert.equal(nodeExternalUrl(sampleGraph.nodes[0]), null);
  assert.equal(sanitizeExportFilename("Agent / Harness?"), "Agent-Harness");
});

test("buildGraphMermaid emits flowchart LR with click directives", () => {
  const mmd = buildGraphMermaid({
    nodes: sampleGraph.nodes,
    edges: sampleGraph.edges,
    query: "coding agent harness",
  });

  assert.match(mmd, /^flowchart LR/);
  assert.match(mmd, /click N1 "https:\/\/arxiv\.org\/abs\/2606\.09498" _blank/);
  assert.match(mmd, /N1 -->\|"引用"\| N2/);
});

test("buildResearchBundleMarkdown bundles brief, Mermaid graph, papers, and BibTeX", () => {
  const md = buildResearchBundleMarkdown({
    query: "coding agent harness",
    scope: "ai",
    papers: samplePapers,
    graph: sampleGraph,
    summary: sampleSummary,
    briefText: "## 核心判断\n[1] 提出了自动修复框架。",
    batchTldrMap: { "alphaxiv:2606.09498": "通过递归自修复提升代码智能体稳定性。" },
  });

  assert.match(md, /# 论文发现研究包：coding agent harness/);
  assert.match(md, /## 一、AI 研究简报/);
  assert.match(md, /```mermaid/);
  assert.match(md, /中文核心结论.*递归自修复/);
  assert.match(md, /```bibtex/);
});

test("buildInteractiveDiscoverHtml generates self-contained offline archive without script-tag breakout", () => {
  const html = buildInteractiveDiscoverHtml({
    query: "coding agent harness",
    scope: "ai",
    papers: samplePapers,
    graph: sampleGraph,
    summary: sampleSummary,
    briefText: "## 总结\n参考 [1]。",
  });

  assert.match(html, /^<!DOCTYPE html>/);
  assert.match(html, /class="orx-payload"/);
  assert.equal(html.includes("</script><script>alert(1)"), false);
  assert.match(html, /\\u003c\/script\\u003e/);
  assert.match(html, /https:\/\/github\.com\/example\/self-harness/);
  assert.match(html, /data-zoom-action="fullscreen"/);
  assert.match(html, /is-fullscreen/);
});
