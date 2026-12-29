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
const { WorkflowCardIcon, WORKFLOW_BADGE_VARIANT_COUNT } = exported; // exported 上另有 workflowBadgeVariant

const render = (props) => renderToStaticMarkup(React.createElement(WorkflowCardIcon, props));

test("badge family keeps one identical outer tile and offers at least 100 distinct inner shapes", () => {
  assert.ok(WORKFLOW_BADGE_VARIANT_COUNT >= 100, "徽标内造型至少 100 种");
  assert.equal(WORKFLOW_BADGE_VARIANT_COUNT, 120);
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
    // 只取 back + front 几何（不含渐变 id 与白色小图标），保证 120 种是真的图形不同
    const backStart = outerEnd;
    const backEnd = html.indexOf("<defs>", backStart);
    const frontStart = html.indexOf("</defs>", backEnd) + "</defs>".length;
    const frontEnd = html.lastIndexOf("<svg");
    const back = html.slice(backStart, backEnd);
    const front = html.slice(frontStart, frontEnd);
    inners.add(back + front);
    assertInnerBounds(back, front);
  }
  assert.equal(outers.size, 1, "所有徽标的外框必须完全一致");
  assert.ok([...outers][0].startsWith('<rect width="44" height="44" rx="12" fill="#F2F7FB"'));
  assert.equal(inners.size, WORKFLOW_BADGE_VARIANT_COUNT, "120 种内叠片几何必须两两不同");
});

// 解析 back 的局部形状包围盒，经 rotate/translate 后检查整体不越出浅蓝圆角外框的安全区。
function assertInnerBounds(back, front) {
  const g = back.match(/<g transform="translate\(([-\d.]+) ([-\d.]+)\) rotate\(([-\d.]+)\)">/);
  assert.ok(g, `back 必须带位移旋转：${back}`);
  const [, tx, ty, deg] = g.map(Number);
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const grow = (x, y, pad) => {
    const rx = x * cos - y * sin + tx;
    const ry = x * sin + y * cos + ty;
    minX = Math.min(minX, rx - pad); maxX = Math.max(maxX, rx + pad);
    minY = Math.min(minY, ry - pad); maxY = Math.max(maxY, ry + pad);
  };
  for (const m of back.matchAll(/<circle cx="([-\d.]+)" cy="([-\d.]+)" r="([-\d.]+)"/g)) {
    const [, cx, cy, r] = m.map(Number);
    for (const dx of [-r, r]) for (const dy of [-r, r]) grow(cx + dx, cy + dy, 0);
  }
  for (const m of back.matchAll(/<rect x="([-\d.]+)" y="([-\d.]+)" width="([-\d.]+)" height="([-\d.]+)"/g)) {
    const [, x, y, w, h] = m.map(Number);
    for (const dx of [0, w]) for (const dy of [0, h]) grow(x + dx, y + dy, 0);
  }
  for (const m of back.matchAll(/<path d="([^"]+)"[^>]*stroke-width="([\d.]+)"/g)) {
    const nums = m[1].match(/-?\d+(?:\.\d+)?/g).map(Number);
    const pad = Number(m[2]) / 2;
    for (let i = 0; i < nums.length; i += 2) grow(nums[i], nums[i + 1], pad);
  }
  assert.ok(minX >= 4.5 && maxX <= 39.5 && minY >= 4.5 && maxY <= 39.5,
    `底层叠片应留在圆角外框内，实际 bbox=[${minX.toFixed(2)}, ${minY.toFixed(2)}, ${maxX.toFixed(2)}, ${maxY.toFixed(2)}]`);
}

test("variant hashing spreads sequential draft ids across at least 100 buckets", () => {
  const buckets = new Set();
  for (let i = 0; i < 200; i += 1) buckets.add(exported.workflowBadgeVariant(`draft-${i}-9f3c2a`));
  assert.ok(buckets.size >= 100, `200 个连续种子应覆盖至少 100 个桶，实际 ${buckets.size}`);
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
