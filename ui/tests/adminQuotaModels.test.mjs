import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { zhMessages } from "./paraglideMock.mjs";

const require = createRequire(import.meta.url);

function loadCatalog() {
  const code = ts.transpileModule(
    readFileSync(new URL("../src/product/quotaProviderCatalog.ts", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const exports = {};
  const mocks = {
    "../paraglide/messages.js": zhMessages,
  };
  new Function("require", "exports", code)((id) => (id in mocks ? mocks[id] : require(id)), exports);
  return exports;
}

function renderAdminQuotaModels(settings) {
  const catalogExports = loadCatalog();
  const code = ts.transpileModule(
    readFileSync(new URL("../src/product/AdminQuotaModels.tsx", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;
  const exports = {};
  const mocks = {
    "lucide-react": new Proxy({}, {
      get: (_, name) => (props) => React.createElement("svg", { "data-icon": String(name), ...props }),
    }),
    "../components/ui": {
      Badge: ({ children }) => React.createElement("span", { "data-badge": "1" }, children),
      Button: ({ children, ...props }) => React.createElement("button", props, children),
      Input: (props) => React.createElement("input", props),
      Switch: ({ checked, ...props }) =>
        React.createElement("button", { role: "switch", "aria-checked": checked, ...props }),
    },
    "./featuredCasesApi": {
      caseWrite: async () => settings,
    },
    "./quotaProviderCatalog": catalogExports,
    "../paraglide/messages.js": zhMessages,
  };
  new Function("require", "exports", code)((id) => (id in mocks ? mocks[id] : require(id)), exports);
  return renderToStaticMarkup(React.createElement(exports.AdminQuotaModels, { settings, base: "/mobilesci" }));
}

test("resolveConnectedProviders merges saved, catalog, and discovered models per provider", () => {
  const { resolveConnectedProviders, buildModelAlias } = loadCatalog();
  const settings = {
    enabled: true,
    backend: "quota",
    revision: "rev-1",
    providers: [
      {
        id: "custom-gw",
        name: "Custom Gateway",
        baseUrl: "https://gw.example.com/v1",
        hasApiKey: true,
        discoveredModels: ["qwen-custom-72b"],
      },
    ],
    models: [
      {
        id: "kimi-k2.6",
        name: "Kimi K2.6",
        providerId: "moonshotai-cn",
        providerName: "Kimi / Moonshot",
        model: "kimi-k2.6",
        baseUrl: "https://api.moonshot.cn/v1",
        contextTokens: 131072,
        maxOutputTokens: 8192,
        hasApiKey: true,
      },
    ],
  };

  const resolved = resolveConnectedProviders(settings, {});
  assert.equal(resolved.length, 2);

  const moonshot = resolved.find((p) => p.id === "moonshotai-cn");
  assert.ok(moonshot);
  assert.equal(moonshot.enabledCount, 1);
  assert.ok(moonshot.models.some((m) => m.model === "kimi-k2.6" && m.enabled && m.isDefault));
  assert.ok(moonshot.models.some((m) => m.model === "kimi-k3" && !m.enabled && m.source === "catalog" && !m.needsLimitConfirmation));

  const custom = resolved.find((p) => p.id === "custom-gw");
  assert.ok(custom);
  const discovered = custom.models.find((m) => m.model === "qwen-custom-72b");
  assert.ok(discovered);
  assert.equal(discovered.enabled, false);
  assert.equal(discovered.needsLimitConfirmation, true);

  assert.equal(buildModelAlias("moonshotai-cn", "kimi-k2.6", settings.models), "kimi-k2.6");
  assert.equal(buildModelAlias("deepseek", "kimi-k2.6", settings.models), "deepseek:kimi-k2.6");
});

test("AdminQuotaModels renders OpenCode-style provider/model tabs and switch toggles", () => {
  const html = renderAdminQuotaModels({
    enabled: true,
    backend: "quota",
    revision: "rev-1",
    discoverDefaultModel: "moonshotai-cn/kimi-k2.6",
    models: [
      {
        id: "kimi-k2.6",
        name: "Kimi K2.6",
        providerId: "moonshotai-cn",
        providerName: "Kimi / Moonshot",
        model: "kimi-k2.6",
        baseUrl: "https://api.moonshot.cn/v1",
        contextTokens: 131072,
        maxOutputTokens: 8192,
        hasApiKey: true,
      },
    ],
  });

  assert.match(html, /role="tab"[^>]*>提供商</);
  assert.match(html, /role="tab"[^>]*>模型</);
  assert.match(html, /role="tab"[^>]*>免费模型</);
  assert.doesNotMatch(html, /OpenCode/);
  assert.match(html, /Kimi \/ Moonshot/);
  assert.match(html, /默认模型/);
  assert.match(html, /论文发现默认模型/);
  assert.match(html, /论文发现默认/);
  assert.match(html, /role="switch"/);
  assert.match(html, /aria-checked="true"/);
  assert.match(html, /aria-checked="false"/);
});

test("resolveOpenCodeFreeModels merges presets, backend list, and custom enabled ids", () => {
  const { resolveOpenCodeFreeModels, normalizeOpenCodeFreeModelId } = loadCatalog();
  assert.equal(normalizeOpenCodeFreeModelId("opencode/big-pickle"), "big-pickle");
  assert.equal(normalizeOpenCodeFreeModelId("  beam-free "), "beam-free");

  const resolved = resolveOpenCodeFreeModels({
    enabled: true,
    backend: "quota",
    revision: "rev-1",
    models: [],
    opencodeFreeModels: ["opencode/big-pickle", "custom-free-v1"],
  });

  const bigPickle = resolved.find((m) => m.id === "big-pickle");
  assert.ok(bigPickle);
  assert.equal(bigPickle.enabled, true);
  assert.equal(bigPickle.isCustom, false);

  const custom = resolved.find((m) => m.id === "custom-free-v1");
  assert.ok(custom);
  assert.equal(custom.enabled, true);
  assert.equal(custom.isCustom, true);

  const beam = resolved.find((m) => m.id === "beam-free");
  assert.ok(beam);
  assert.equal(beam.enabled, false);
});
