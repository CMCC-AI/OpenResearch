import assert from "node:assert/strict";
import test from "node:test";
import {
  DISCIPLINE_RADAR_PRESETS,
  buildComparePrompt,
  buildTopicRadarWorkflow,
  classifyPaperType,
  deriveProjectRadarQuery,
  detectDisambiguationOptions,
  detectTopVenueBadge,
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
