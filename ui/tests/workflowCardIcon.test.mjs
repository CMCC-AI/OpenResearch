import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);
const code = ts.transpileModule(readFileSync(new URL("../src/workflow/WorkflowCardIcon.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const exported = {};
new Function("require", "exports", code)((name) => require(name), exported);
const { WorkflowCardIcon, WORKFLOW_BADGE_VARIANT_COUNT } = exported;

const render = (props) => renderToStaticMarkup(React.createElement(WorkflowCardIcon, props));

test("badge family keeps one identical outer tile and varies the inner overlapping shapes", () => {
  assert.equal(WORKFLOW_BADGE_VARIANT_COUNT, 8);
  const outers = new Set();
  const inners = new Set();
  for (let variant = 0; variant < WORKFLOW_BADGE_VARIANT_COUNT; variant += 1) {
    const html = render({ name: "通用流程", seed: "s", variant });
    assert.ok(html.includes('fill="#A9C6FF"'));
    assert.ok(html.includes('#1560F7'));
    assert.ok(html.includes('#5C92FF'));
    assert.ok(html.includes(`url(#wf-card-grad-${variant}-`));
    const outerStart = html.indexOf(">") + 1;
    const outerEnd = html.indexOf("</rect>", outerStart) + "</rect>".length;
    outers.add(html.slice(outerStart, outerEnd));
    inners.add(html.slice(outerEnd, html.lastIndexOf("<svg")));
  }
  assert.equal(outers.size, 1, "8 个徽标的外框必须完全一致");
  assert.ok([...outers][0].startsWith('<rect width="44" height="44" rx="12" fill="#F2F7FB"'));
  assert.equal(inners.size, WORKFLOW_BADGE_VARIANT_COUNT);
});

test("same seed and name render identically and gradient ids do not collide across seeds", () => {
  assert.equal(render({ name: "数据分析", seed: "a" }), render({ name: "数据分析", seed: "a" }));
  const ids = new Set();
  for (const seed of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
    const match = render({ name: "数据分析", seed }).match(/id="([^"]+)"/);
    ids.add(match[1]);
  }
  assert.equal(ids.size, 8);
});

test("inner white glyph follows workflow name semantics", () => {
  const cases = [
    ["科学数据分析与绘图", "lucide-chart-column"],
    ["靶向 LC-MS 代谢组定量表处理", "lucide-flask-conical"],
    ["文献综述流程", "lucide-book-open"],
    ["领域核心论文讲解复现与组会汇报", "lucide-presentation"],
    ["文献格式排版", "lucide-file-text"],
    ["自定义编排方法", "lucide-workflow"],
  ];
  for (const [name, cls] of cases) {
    const html = render({ name, seed: name });
    assert.ok(html.includes(cls), `${name} 应使用 ${cls}`);
  }
});
