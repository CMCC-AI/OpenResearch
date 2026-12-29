import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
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

const exported = loadTsx(new URL("../src/workflow/WorkflowCardIcon.tsx", import.meta.url));
const { WorkflowCardIcon, WORKFLOW_GLASS_BACKGROUNDS, WORKFLOW_ICON_POOL } = exported;
const render = (props) => renderToStaticMarkup(React.createElement(WorkflowCardIcon, props));

test("workflow icon catalog offers at least 150 genuinely distinct icon shapes (aliases excluded)", () => {
  assert.ok(WORKFLOW_ICON_POOL.length >= 150, `图标池至少 150 个导出，实际 ${WORKFLOW_ICON_POOL.length}`);
  const shapes = new Set();
  for (const Icon of WORKFLOW_ICON_POOL) {
    const svg = renderToStaticMarkup(React.createElement(Icon, { size: 20 })).replace(/ class="[^"]*"/g, "");
    shapes.add(svg);
  }
  assert.ok(shapes.size >= 150, `图标池渲染出的不同 SVG 形状至少 150 个，实际 ${shapes.size}`);
});

test("workflow card badges use glass backgrounds and decorrelated glyph+background combinations", () => {
  assert.equal(WORKFLOW_GLASS_BACKGROUNDS.length, 5);
  const backgroundsUsed = new Set();
  const combos = new Set();
  const glyphsUsed = new Set();
  const topics = ["数据分析", "代谢定量", "基因蛋白", "文献综述", "排版格式", "代码仓库", "大模型智能", "算力集群", "审稿质控", "分支路由", "搜索探索", "任务计划", "版本复现", "成果交付", "自由方法"];
  for (let i = 0; i < 450; i += 1) {
    const html = render({ name: `${topics[i % topics.length]} ${i} 号`, seed: `draft-${i}-abc` });
    assert.ok(html.includes("background-image:url("));
    const bg = html.match(/background-image:url\(([^)]+)\)/)[1].replace(/"/g, "");
    backgroundsUsed.add(bg);
    const iconSvg = html.slice(html.indexOf("<svg"));
    glyphsUsed.add(iconSvg);
    combos.add(bg + "|" + iconSvg);
  }
  assert.equal(backgroundsUsed.size, 5, "底图应覆盖全部 5 套");
  assert.ok(combos.size >= 250, `450 个跨类工作流应产生至少 250 种图标+底图组合，实际 ${combos.size}`);
  assert.ok(glyphsUsed.size >= 125, `450 个跨类工作流应覆盖至少 125 种不同图标形状，实际 ${glyphsUsed.size}`);
});

test("identically named workflow drafts with distinct seeds no longer collapse to one icon", () => {
  const dataGlyphs = new Set();
  for (let i = 0; i < 30; i += 1) {
    const html = render({ name: "科学数据分析与绘图", seed: `wf-unique-${i}` });
    dataGlyphs.add(html.slice(html.indexOf("<svg")));
  }
  assert.ok(dataGlyphs.size >= 6, `30 个同名数据分析草稿应至少抽到 6 种不同图标，实际 ${dataGlyphs.size}`);

  const labGlyphs = new Set();
  for (let i = 0; i < 30; i += 1) {
    const html = render({ name: "靶向LC-MS代谢组定量表处理", seed: `wf-lc-${i}` });
    labGlyphs.add(html.slice(html.indexOf("<svg")));
  }
  assert.ok(labGlyphs.size >= 6, `30 个同名代谢组草稿应至少抽到 6 种不同图标，实际 ${labGlyphs.size}`);
  // 确定性：同 seed 同名字结果完全稳定
  assert.equal(render({ name: "科学数据分析与绘图", seed: "fixed" }), render({ name: "科学数据分析与绘图", seed: "fixed" }));
});
