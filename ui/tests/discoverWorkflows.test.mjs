import assert from "node:assert/strict";
import test from "node:test";
import { overwriteGetLocale } from "../src/paraglide/runtime.js";
overwriteGetLocale(() => "zh-CN");
import {
  DISCIPLINE_RADAR_PRESETS,
  applySemanticClustersToGraph,
  buildComparePrompt,
  buildTopicRadarWorkflow,
  classifyPaperType,
  deriveProjectRadarQuery,
  detectDisambiguationOptions,
  detectTopVenueBadge,
  formatBatchBibtex,
  formatBibtex,
  formatGbt7714,
  paperSelectionKey,
  paperToMarkdownContent,
  pickDiverseSources,
} from "../src/product/discoverWorkflows.ts";
const samplePaperA = {
  source: "alphaxiv",
  id: "2606.09498",
  title: "Self-Harness: Recursive Self-Improvement for Coding Agents",
  abstract: "We propose Self-Harness for autonomous coding agent verification and repair.",
  publicationDate: "2026-06-12",
  citations: 168,
  authors: ["Alice Zhang", "Bob Li"],
  arxivId: "2606.09498",
  githubRepo: "https://github.com/example/self-harness",
  oaUrl: "https://arxiv.org/pdf/2606.09498",
};

const samplePaperB = {
  source: "huggingface",
  id: "2612.05657",
  title: "HarnessTax: Measuring Token Overhead in Agentic Loops",
  abstract: "An empirical study of token cost across coding agent harnesses.",
  publicationDate: "2026-12-01",
  votes: 42,
};

test("paperSelectionKey builds stable composite key", () => {
  assert.equal(paperSelectionKey(samplePaperA), "alphaxiv:2606.09498");
  assert.equal(paperSelectionKey(samplePaperB), "huggingface:2612.05657");
});

test("buildComparePrompt includes all selected papers and comparison instructions", () => {
  const prompt = buildComparePrompt([samplePaperA, samplePaperB], "agent harness");
  assert.match(prompt, /agent harness/);
  assert.match(prompt, /\[1\] Self-Harness/);
  assert.match(prompt, /\[2\] HarnessTax/);
  assert.match(prompt, /Markdown 横向对比表/);
  assert.match(prompt, /https:\/\/github\.com\/example\/self-harness/);
});

test("paperToMarkdownContent preserves metadata, links, and abstract", () => {
  const md = paperToMarkdownContent(samplePaperA);
  assert.match(md, /^# Self-Harness/);
  assert.match(md, /\*\*来源\*\*: arXiv \(2606\.09498\)/);
  assert.match(md, /\*\*开源仓库\*\*: https:\/\/github\.com\/example\/self-harness/);
  assert.match(md, /## 摘要 \(Abstract\)/);
});

test("deriveProjectRadarQuery falls back for generic names and preserves meaningful names", () => {
  assert.equal(deriveProjectRadarQuery("default"), "agent harness LLM");
  assert.equal(deriveProjectRadarQuery("测试"), "agent harness LLM");
  assert.equal(deriveProjectRadarQuery("Agent Harness 研究"), "Agent Harness 研究");
});

test("DISCIPLINE_RADAR_PRESETS covers all discipline directions", () => {
  assert.ok(DISCIPLINE_RADAR_PRESETS.length >= 7);
  assert.ok(DISCIPLINE_RADAR_PRESETS.some((p) => p.label === "具身智能"));
  assert.ok(DISCIPLINE_RADAR_PRESETS.some((p) => p.label === "精准健康"));
});

test("classifyPaperType, detectTopVenueBadge, citation formats, disambiguation, and radar workflow work cleanly", () => {
  assert.equal(classifyPaperType({ title: "A Survey on LLM Agent Harnesses", abstract: "", topics: [] }), "survey");
  assert.equal(classifyPaperType({ title: "geo-eval-harness: Geospatial Benchmark", abstract: "", topics: [] }), "benchmark");
  assert.equal(classifyPaperType(samplePaperA), "method");

  assert.equal(detectTopVenueBadge("Advances in Neural Information Processing Systems (NeurIPS)"), "NeurIPS (CCF-A)");
  assert.equal(detectTopVenueBadge("arXiv"), null);

  const bib = formatBibtex(samplePaperA);
  assert.match(bib, /^@article\{zhang2026selfharness,/);
  assert.match(bib, /eprint = \{2606\.09498\}/);

  const gbt = formatGbt7714(samplePaperA);
  assert.match(gbt, /Alice Zhang, Bob Li\. Self-Harness.*\[EB\/OL\]/);

  const wf = buildTopicRadarWorkflow("agent harness", "ai");
  assert.equal(wf.tasks.length, 3);
  assert.ok(wf.name.includes("agent harness"));

  const disambig = detectDisambiguationOptions("harness", [
    samplePaperA,
    samplePaperB,
    { source: "pubmed", id: "1", title: "Harnessing immune therapy", abstract: "clinical patient tumor" },
    { source: "europepmc", id: "2", title: "Bio harness", abstract: "protein cell therapy" },
  ]);
  assert.ok(disambig.length >= 2);

  const diverse = pickDiverseSources(
    [
      samplePaperA,
      { ...samplePaperA, id: "2606.09499", title: "Another arXiv" },
      samplePaperB,
      { source: "openalex", id: "W123", title: "OpenAlex Paper", abstract: "" },
      { source: "semanticscholar", id: "S456", title: "S2 Paper", abstract: "" },
    ],
    4,
  );
  assert.equal(diverse.length, 4);
  assert.equal(new Set(diverse.map((p) => p.source)).size, 4);
});

test("classifyPaperType accurately catches Harness-Bench and survey self-claims without false positives", () => {
  assert.equal(
    classifyPaperType({
      title: "Harness-Bench: Evaluating Coding Agents",
      abstract: "We evaluate models.",
      topics: [],
    }),
    "benchmark",
  );
  assert.equal(
    classifyPaperType({
      title: "Code as Agent Harness",
      abstract: "In recent years coding agents evolved rapidly. This survey summarizes key designs.",
      topics: [],
    }),
    "survey",
  );
  assert.equal(
    classifyPaperType({
      title: "What makes a harness a harness",
      abstract: "We conceptualize what an evaluation harness is and mention SWE-bench as an example.",
      topics: [],
    }),
    "method",
  );
  assert.equal(
    classifyPaperType({
      title: "RadPaws LED Harness Review",
      abstract: "A buying guide for dog harness lighting.",
      topics: [],
    }),
    "method",
  );
});

test("detectDisambiguationOptions counts sum exactly to papers length and semantic clusters update graph", () => {
  const mixed = [
    samplePaperA,
    samplePaperB,
    { source: "pubmed", id: "1", title: "Clinical therapy", abstract: "patient immune" },
    { source: "crossref", id: "2", title: "Automotive wiring", abstract: "cable assembly" },
    { source: "core", id: "3", title: "Random note", abstract: "general topic" },
  ];
  const opts = detectDisambiguationOptions("harness", mixed);
  const totalCount = opts.reduce((acc, o) => acc + o.count, 0);
  assert.equal(totalCount, mixed.length);

  const batchBib = formatBatchBibtex([samplePaperA, samplePaperB]);
  assert.match(batchBib, /zhang2026selfharness/);
  assert.match(batchBib, /author2026harnesstax/);

  const graphResp = {
    graph: {
      nodes: [
        {
          key: "p0",
          paperIndex: 0,
          source: "alphaxiv",
          id: "1",
          title: "P0",
          clusterId: "other",
          clusterLabel: "其他方向",
          kind: "paper",
          hasCode: false,
          hasOa: false,
        },
        {
          key: "topic:other",
          source: "openalex",
          id: "other",
          title: "其他方向",
          clusterId: "other",
          clusterLabel: "其他方向",
          kind: "topic",
          hasCode: false,
          hasOa: false,
          count: 1,
        },
      ],
      edges: [
        { id: "e0", source: "topic:other", target: "p0", kind: "belongs_to", weight: 1 },
      ],
      clusters: [{ id: "other", label: "其他方向", count: 1, representativeKeys: ["p0"] }],
    },
    summary: {
      totalPapers: 1,
      openSourceCount: 0,
      openAccessCount: 0,
      anchorCount: 0,
      clusters: [{ id: "other", label: "其他方向", count: 1, representativeKeys: ["p0"] }],
    },
  };
  const upgraded = applySemanticClustersToGraph(
    graphResp,
    [{ id: "llm-0-agent", label: "Agent 架构", count: 1, paperIndices: [0] }],
    "harness",
  );
  assert.equal(upgraded.summary.clusterMode, "llm");
  assert.deepEqual(upgraded.summary.clusters[0].paperIndices, [0]);
  assert.equal(upgraded.summary.clusters[0].label, "Agent 架构");
  assert.equal(upgraded.graph.nodes.find((n) => n.key === "p0")?.clusterLabel, "Agent 架构");
});
