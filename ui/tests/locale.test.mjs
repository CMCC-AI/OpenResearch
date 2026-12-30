import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import ts from "typescript";
import { enMessages, zhMessages } from "./paraglideMock.mjs";

const require = createRequire(import.meta.url);

function transpile(relPath, mocks = {}) {
  const code = ts.transpileModule(
    readFileSync(new URL(relPath, import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const exports = {};
  new Function("require", "exports", code)(
    (name) => (name in mocks ? mocks[name] : require(name)),
    exports,
  );
  return exports;
}

test("normalizeLocale maps Chinese tags to zh-CN and defaults others to en", () => {
  const mod = transpile("../src/locale.ts", {
    react: { createContext: () => ({}), createElement: () => null, useEffect: () => {}, useSyncExternalStore: () => "en" },
    "./paraglide/runtime.js": { getLocale: () => "en", setLocale: () => {} },
  });
  assert.equal(mod.normalizeLocale("zh"), "zh-CN");
  assert.equal(mod.normalizeLocale("zh-CN"), "zh-CN");
  assert.equal(mod.normalizeLocale("zh-Hans"), "zh-CN");
  assert.equal(mod.normalizeLocale("zh-TW"), "zh-CN");
  assert.equal(mod.normalizeLocale("en"), "en");
  assert.equal(mod.normalizeLocale("en-GB"), "en");
  assert.equal(mod.normalizeLocale("fr-FR"), "en");
  assert.equal(mod.normalizeLocale(null), "en");
});

test("withLocaleHeaders sets X-Orx-Locale and Accept-Language without overriding explicit values", () => {
  const mod = transpile("../src/locale.ts", {
    react: { createContext: () => ({}), createElement: () => null, useEffect: () => {}, useSyncExternalStore: () => "zh-CN" },
    "./paraglide/runtime.js": { getLocale: () => "zh-CN", setLocale: () => {} },
  });
  const defaults = mod.withLocaleHeaders({ "content-type": "application/json" });
  assert.equal(defaults.get("x-orx-locale"), "zh-CN");
  assert.equal(defaults.get("accept-language"), "zh-CN");
  assert.equal(defaults.get("content-type"), "application/json");

  const custom = mod.withLocaleHeaders({ "X-Orx-Locale": "en" });
  assert.equal(custom.get("x-orx-locale"), "en");
  assert.equal(custom.get("accept-language"), "zh-CN");
});

test("agentDisplay parses both Chinese and English built-in expert descriptions", () => {
  const mod = transpile("../src/workflow/agentDisplay.ts", {
    "../paraglide/messages.js": { m: enMessages },
    "../paraglide/runtime.js": { getLocale: () => "en" },
  });
  const enAgent = mod.agentDisplay({
    name: "Asset Auditor - Jane",
    description: "You are the Asset Auditor in the Planning Group of the AI for Science Research Team. Responsible for auditing project materials and feasibility.",
    builtIn: true,
  });
  assert.equal(enAgent.title, "Asset Auditor");
  assert.equal(enAgent.nickname, "Jane");
  assert.equal(enAgent.group, "Planning Group");
  assert.equal(enAgent.summary, "auditing project materials and feasibility");
  assert.equal(mod.expertGroupRank("Planning Group"), 0);
  assert.equal(mod.expertGroupRank("Review Group"), 5);
  assert.equal(mod.expertGroupRank("规划专家组"), 0);
});

test("isTemplatePlanSummary recognizes both Chinese and English generated summaries", () => {
  const workflows = JSON.parse(
    readFileSync(new URL("../src/researchWorkflows.json", import.meta.url), "utf8"),
  );
  const mod = transpile("../src/research.ts", {
    "./researchWorkflows.json": { default: workflows },
    "./paraglide/messages.js": { m: enMessages },
  });
  assert.equal(mod.isTemplatePlanSummary("围绕目标「测试」，各任务按依赖顺序登记产物。"), true);
  assert.equal(mod.isTemplatePlanSummary('For objective "Test", register deliverables in dependency order.'), true);
  assert.equal(mod.isTemplatePlanSummary("Custom user summary."), false);
});
