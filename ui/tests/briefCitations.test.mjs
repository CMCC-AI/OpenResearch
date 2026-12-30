import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { briefParagraphs, briefWithReferences, isPublishedBrief } from "../src/product/briefPublication.ts";

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../src/components/DiscoverBriefPanel.tsx", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source + "\nexport { BriefCitationAside, renderBriefInlineTokens };", {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
});
const components = {};
new Function("require", "exports", outputText)(
  (id) => id.startsWith(".") || id.startsWith("@tanstack/") ? {} : require(id),
  components,
);

const item = {
  num: 1, paperIndex: 4, paperTitle: "Study", basis: "fulltext",
  page: 2, lineStart: 2, lineEnd: 2, lines: ["before", "original sentence", "after"],
};
function aside(fields) {
  return renderToStaticMarkup(createElement(components.BriefCitationAside, { item: { ...item, ...fields } }));
}

test("only matched quotes highlight the original lines, including when restoring old snapshots", () => {
  const matched = aside({ quoteStatus: "matched", matchedQuote: "original sentence" });
  assert.match(matched, /<blockquote[^>]*>original sentence/);
  assert.match(matched, /bg-primary-subtle text-primary/);
  for (const quoteStatus of ["unquoted", "mismatch", undefined]) {
    const html = aside({ quoteStatus });
    assert.doesNotMatch(html, /判定|未匹配|核对|证据不足|与引文矛盾/);
    assert.doesNotMatch(html, /bg-primary-subtle text-primary|<blockquote/);
  }
  const abstract = aside({ quoteStatus: "matched", matchedQuote: "abstract quote", basis: "abstract", excerpt: "abstract quote" });
  assert.match(abstract, /仅摘要/);
  assert.doesNotMatch(abstract, /original sentence/);
});

test("pending references cannot jump to a paper and paper references use their mapped index", () => {
  const citations = new Map();
  let jumped;
  const render = () => components.renderBriefInlineTokens([{ kind: "citations", numbers: [1] }], {
    citations, allowPaperFallback: false, onJumpToPaper: (index) => { jumped = index; },
  })[0].props.children[0];
  assert.equal(render().type, "span");
  citations.set(1, { ...item, quoteStatus: "paper", basis: "paper", page: 0 });
  render().props.onClick();
  assert.equal(jumped, 4);
  citations.set(1, { ...item, quoteStatus: "matched" });
  assert.match(render().props["aria-label"], /查看引文原文.*Study.*第 2 页/);
});

test("structured XML references report paragraph ordinals, never PDF pages", () => {
  const html = aside({ basis: "xml", page: 12, quoteStatus: "matched", matchedQuote: "original sentence" });
  assert.match(html, /Europe PMC · 正文第 12 段/);
  assert.doesNotMatch(html, /第 12 页/);
});

test("brief request preserves cluster ranking and streams registration before cited claims", async () => {
  const api = readFileSync(new URL("../src/api.ts", import.meta.url), "utf8");
  const file = ts.createSourceFile("api.ts", api, ts.ScriptTarget.ES2022);
  const fn = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === "streamDiscoverBrief");
  assert.ok(fn);
  const js = ts.transpileModule(fn.getText(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const client = {};
  const requests = [];
  let stream = [
    ["stage", { message: "已登记 1 条引文" }],
    ["delta", { text: "研究结果 [1]" }],
    ["citations", { items: [{ ...item, quoteStatus: "matched", matchedQuote: "original sentence" }] }],
    ["reviews", { items: [{ id: 1, text: "研究结果 [1]", citations: [1], status: "insufficient", reason: "仅提供摘要" }] }],
    ["done", { mode: "llm", publicationVersion: 1 }],
  ].map(([name, payload]) => `event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`).join("");
  new Function("exports", "projectRequest", js)(client, async (url, init) => {
    assert.equal(url, "/api/papers/discover/brief");
    requests.push(JSON.parse(init.body));
    return new Response(stream);
  });
  const events = [];
  const options = {
    query: "evaluation",
    papers: Array.from({ length: 5 }, (_, i) => ({ id: String(i) })),
    onStage: (message) => events.push(message),
  };
  const group = { label: "评测", paperIndices: [4, 2, 3, 1, 0] };
  const result = await client.streamDiscoverBrief({ ...options, clusters: [{ ...group, id: "topic" }] });
  assert.deepEqual(requests[0].clusters, [group]);
  assert.deepEqual(events, ["已登记 1 条引文"]);
  assert.equal(result.briefText, "研究结果 [1]");
  assert.equal(result.citations[0].paperIndex, 4);
  assert.equal(result.reviews, undefined);
  stream = stream.replace(',"publicationVersion":1', "");
  assert.equal(await client.streamDiscoverBrief({ ...options, clusters: [{ label: "旧记录" }] }), null);
  assert.equal(requests[1].clusters, undefined);
  stream = stream.split("event: done")[0];
  await assert.rejects(client.streamDiscoverBrief(options), /生成中断/);
});

test("only complete publications reach the panel, export or follow-up", () => {
  const ref = { ...item, paperId: "a", quoteStatus: "matched", matchedQuote: "original sentence" };
  const brief = { publicationVersion: 1, briefText: "### 研究发现与局限\n\n- 结论。[1]", citations: [ref] };
  assert.ok(isPublishedBrief(brief));
  assert.match(briefWithReferences(brief), /Study.*第 2 页.*\n\n> original sentence/);
  const paragraph = "甲研究报告了结果。[1]在另一组实验中，准确率为 82.5%。[1][2]";
  const citations = [ref, { ...ref, num: 2, paperId: "b" }];
  assert.ok(briefWithReferences({ ...brief, citations, briefText: paragraph }).startsWith(paragraph));
  const old = "- 甲研究报告了结果。[1]\n\n- 在另一组实验中，准确率为 82.5%[1][2]";
  assert.ok(briefWithReferences({ ...brief, citations, briefText: old }).startsWith(paragraph));
  for (const briefText of ["无来源。结论。[1]", "甲。[1]乙。", "甲。[1]乙。[3]"]) {
    assert.equal(briefWithReferences({ ...brief, briefText }), "");
  }
  const abs = { ...ref, basis: "abstract", excerpt: ref.matchedQuote, page: 0, lines: [] };
  assert.ok(isPublishedBrief({ ...brief, citations: [abs] }));
  for (const change of [
    { publicationVersion: undefined, reviews: [{ status: "supported" }] },
    { briefText: "- 结论[2]" }, { briefText: "- 无来源\n- 结论[1]" },
    { citations: [{ ...ref, matchedQuote: "wrong quote" }] },
    { citations: [{ ...ref, quoteStatus: "mismatch" }] },
    { citations: [{ ...ref, lineEnd: 9 }] }, { citations: [] },
  ]) {
    assert.equal(briefWithReferences({ ...brief, ...change }), "");
  }
});


test("long sections break between sentences without separating adjacent citations", () => {
  const sentence = "第一项工作描述了实验设置。[1][2]";
  const body = sentence.repeat(7);
  const paragraphs = briefParagraphs(body).split("\n\n");
  assert.deepEqual(paragraphs, [sentence.repeat(3), sentence.repeat(2), sentence.repeat(2)]);
  assert.equal(paragraphs.join(""), body);
});
