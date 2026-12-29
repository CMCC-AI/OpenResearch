import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { pathToFileURL } from "node:url";

function loadTsx(url) {
  const filename = typeof url === "string" ? url : url.pathname;
  const code = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const localRequire = createRequire(filename);
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)((id) => {
    if (id.endsWith(".png")) return id;
    if (id.startsWith(".")) {
      for (const ext of [".tsx", ".ts"]) {
        const target = new URL(id + ext, pathToFileURL(filename));
        try { return loadTsx(target); } catch { /* try next extension */ }
      }
    }
    return localRequire(id);
  }, mod, mod.exports);
  return mod.exports;
}

const { CapabilityTile } = loadTsx(new URL("../src/workflow/CapabilityTile.tsx", import.meta.url));
const { SchemeCBadgeBackground, SCHEME_C_VARIANT_COUNT, schemeCBadgeVariant } = loadTsx(new URL("../src/workflow/schemeCBadgeBackground.tsx", import.meta.url));

const render = (props) => renderToStaticMarkup(React.createElement(CapabilityTile, props));

test("skill tiles use swapped Scheme-C layered blue background with white skill semantic glyph, no gray override", () => {
  const html = render({ kind: "skill", name: "orx-lit-review", size: "list" });
  assert.ok(html.includes('fill="#F2F7FB"') && html.includes('fill="#A9C6FF"') && html.includes('#1560F7') && html.includes('#5C92FF'), "技能磁贴应使用互换来的方案 C 浅蓝叠片背景");
  assert.ok(!html.includes("<image"), "技能磁贴不再用 V1.0 玻璃底图");
  assert.ok(html.includes('stroke="#FFFFFF"'), "图标描边应为白色");
  assert.ok(html.includes("lucide-book-marked"), "仍沿用语义 lucide 图标（orx-lit-review -> BookMarked）");
  assert.ok(!html.includes("bg-skill-blue-subtle"), "不使用旧的单色蓝底类");
  assert.equal(html, render({ kind: "skill", name: "orx-lit-review", size: "list" }), "同名技能渲染确定性一致");
});

test("swapped Scheme-C background keeps 120 distinct inner shapes and safe bounds", () => {
  assert.equal(SCHEME_C_VARIANT_COUNT, 120);
  const inners = new Set();
  for (let variant = 0; variant < SCHEME_C_VARIANT_COUNT; variant += 1) {
    const html = renderToStaticMarkup(React.createElement("svg", { viewBox: "0 0 44 44" }, React.createElement(SchemeCBadgeBackground, { variant, idPrefix: "t" })));
    assert.ok(html.includes('fill="#A9C6FF"') && html.includes('#1560F7'));
    const outerStart = html.indexOf(">") + 1;
    const outerEnd = html.indexOf("</rect>", outerStart) + "</rect>".length;
    assert.ok(html.slice(outerStart - 60, outerStart).includes('fill="#F2F7FB"') || html.includes('<rect width="44" height="44" rx="12" fill="#F2F7FB"'));
    const backStart = outerEnd;
    const backEnd = html.indexOf("<defs>", backStart);
    const frontStart = html.indexOf("</defs>", backEnd) + "</defs>".length;
    const back = html.slice(backStart, backEnd);
    const front = html.slice(frontStart, html.lastIndexOf("</svg>"));
    inners.add(back + front);
    assertInnerBounds(back, front);
  }
  assert.equal(inners.size, 120, "120 种内叠片几何必须两两不同");

  const used = new Set();
  for (let i = 0; i < 200; i += 1) used.add(schemeCBadgeVariant(`skill-${i}`));
  assert.ok(used.size >= 90, `200 个技能名种子应覆盖至少 90 个造型桶（随机期望约 97），实际 ${used.size}`);
});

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

test("skill tiles scale front badge and glyph together by 1.2 within the 44x44 outer frame", () => {
  const html = render({ kind: "skill", name: "orx-paper", size: "list" });
  assert.ok(html.includes('transform="translate(24 21) scale(1.2) translate(-24 -21)"'), "前景叠片与图标应有 1.2 倍整体变换");
  assert.ok(html.indexOf('transform="translate(24 21)') < html.indexOf("lucide-"), "图标必须位于缩放分组内部一起放大");
});

test("non-skill tiles keep original blue tile styling, and CSS no longer forces skill tiles gray", () => {
  const agentHtml = render({ kind: "agent", name: "实验设计专家", size: "list" });
  assert.ok(agentHtml.includes("bg-skill-blue-subtle text-skill-blue"));
  assert.ok(!agentHtml.includes("<linearGradient"));

  const css = readFileSync(new URL("../src/theme.css", import.meta.url), "utf8");
  assert.ok(!/\.skill-card-tile\s*>\s*span\s*\{[^}]*--subtext/.test(css), "CSS 不应再把技能卡磁贴压成灰色");
  const skillsSrc = readFileSync(new URL("../src/workflow/SkillsLibrary.tsx", import.meta.url), "utf8");
  assert.ok(!skillsSrc.includes("skill-card-tile library-tile"), "技能卡磁贴外层不应再挂灰色 library-tile 类");
});
