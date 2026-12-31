import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as materialNavigation from "../src/materialNavigation.ts";

const require = createRequire(import.meta.url);
const code = ts.transpileModule(
  readFileSync(new URL("../src/components/MaterialChip.tsx", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } },
).outputText;
const exported = {};
new Function("require", "exports", code)((id) => {
  if (id === "react") return { ...React, useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot() };
  if (id === "../materialNavigation") return materialNavigation;
  if (id === "../queries/client") return { getWorkspaceGeneration: () => 0, subscribeWorkspace: () => () => {} };
  if (id === "../paraglide/messages.js") return {
    m: new Proxy({}, { get: (_t, key) => () => key === "mat_chip_out_of_scope" ? "这份材料不在当前研究范围；需要修订计划才能让专家读到。" : String(key) }),
  };
  return require(id);
}, exported);
const { MaterialChip } = exported;
const { MaterialScopeContext } = materialNavigation;

const render = (registeredIds, id = "pkg-new") => renderToStaticMarkup(
  React.createElement(
    MaterialScopeContext.Provider,
    { value: { registeredIds } },
    React.createElement(MaterialChip, { id }),
  ),
);

test("materials uploaded after the plan was registered are marked out of scope", () => {
  assert.match(render(["pkg-old"]), /这份材料不在当前研究范围；需要修订计划才能让专家读到/);
});

test("materials already in the frozen plan scope and legacy plans show no warning", () => {
  assert.doesNotMatch(render(["pkg-new"]), /不在当前研究范围/);
  assert.doesNotMatch(render(undefined), /不在当前研究范围/);
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(MaterialChip, { id: "pkg-new" })), /不在当前研究范围/);
});
