import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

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
    assert.match(html, /仅供核对/);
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
});

test("structured XML references report paragraph ordinals, never PDF pages", () => {
  const html = aside({ basis: "xml", page: 12, quoteStatus: "matched", matchedQuote: "original sentence" });
  assert.match(html, /Europe PMC · 正文第 12 段/);
  assert.doesNotMatch(html, /第 12 页/);
});
