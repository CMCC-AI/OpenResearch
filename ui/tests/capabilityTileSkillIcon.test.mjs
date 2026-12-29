import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

const require = createRequire(import.meta.url);
const code = ts.transpileModule(readFileSync(new URL("../src/workflow/CapabilityTile.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
const exported = {};
new Function("require", "exports", code)((name) => (name.endsWith(".png") ? name : require(name)), exported);
const { CapabilityTile, SKILL_TILE_BACKGROUNDS, skillTilePaletteIndex } = exported;

const render = (props) => renderToStaticMarkup(React.createElement(CapabilityTile, props));

test("skill tiles use the Figma V1.0 glass background images with white semantic glyph, no gradients or gray override", () => {
  assert.equal(SKILL_TILE_BACKGROUNDS.length, 5);
  const html = render({ kind: "skill", name: "orx-lit-review", size: "list" });
  assert.ok(html.includes("background-image:url("), "技能磁贴背景应使用背景素材图");
  assert.ok(html.includes(SKILL_TILE_BACKGROUNDS[skillTilePaletteIndex("orx-lit-review")]), "背景应来自 5 套原稿底图");
  assert.ok(!html.includes("<linearGradient") && !html.includes("gradient:"), "底图直接贴背景，不叠加 CSS/SVG 渐变");
  assert.ok(html.includes('stroke="#FFFFFF"'), "图标描边应为白色");
  assert.ok(html.includes("lucide-book-marked"), "应沿用语义 lucide 图标（orx-lit-review 映射为 BookMarked）");
  assert.ok(!html.includes("bg-skill-blue-subtle"), "技能磁贴不再用统一单色蓝底类");
  assert.equal(html, render({ kind: "skill", name: "orx-lit-review", size: "list" }), "同名技能渲染确定性一致");
});

test("palette hashing spreads builtin and custom skills across the 5 backgrounds", () => {
  const names = [
    "orx-research-team", "orx-experiment-tree", "orx-git", "orx-agent-delegation",
    "orx-compute", "orx-instances", "orx-logs", "orx-results", "orx-reports", "orx-figures",
    "orx-paper", "orx-customize", "orx-skill-creator", "orx-lit-review", "orx-feedback", "orx-create",
    "metabolomics-correct", "metabolomics-qc", "metabolomics-qc-review", "qc-data-clean",
  ];
  const used = new Set(names.map(skillTilePaletteIndex));
  assert.ok(used.size >= 4, `20 个真实风格技能名应覆盖至少 4 套底图，实际 ${used.size}`);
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
