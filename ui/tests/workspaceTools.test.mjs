import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import ts from "typescript";

const require = createRequire(import.meta.url);
function transpile(path) {
  return ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
}
const code = transpile("../src/components/WorkspaceTools.tsx");

// 研究状态可按用例改写：null 表示无研究（普通对话），否则带计划的工作流绑定状态。
let study = null;
const exported = {};
new Function("require", "exports", code)((name) => {
  if (name === "react") return { ...React, useEffect: () => {}, useMemo: (fn) => fn(), useRef: (value) => ({ current: value }) };
  if (name === "lucide-react") return new Proxy({}, { get: (_, icon) => (props) => React.createElement("i", { "data-icon": String(icon), ...props }) });
  if (name === "./ReadOnlyWorkspace") return { useReadOnlyWorkspace: () => false };
  if (name === "../api") return { getResearchStudy: async () => ({ study, runs: [] }), runDisplayStatus: () => "", fmtNumber: (value) => String(value) };
  if (name === "../workspaceRuns") return { activeWorkspaceRuns: () => [] };
  if (name === "./StatusBadge") return { statusLabel: () => "" };
  if (name === "@tanstack/react-query") return { useQuery: () => ({ data: { study, runs: [] }, isPending: false, error: null, refetch() {} }) };
  if (name === "../queries/client") return { workspaceKey: (...parts) => parts.join(":") };
  if (name === "../queries/files") return { getSessionWorktreeQuery: () => ({ queryKey: [], queryFn: () => null }) };
  if (name === "./GitDiff") return { countChanges: () => ({ additions: 0, deletions: 0 }), parseDiffFiles: () => ({ failed: true, files: [] }) };
  if (name === "../paraglide/messages.js") return { m: new Proxy({}, { get: (_t, key) => () => key === "app_tab_workflow" ? "工作流" : String(key) }) };
  if (name === "./ui") return { IconButton: "IconButton", MenuItem: "MenuItem", StatusIndicator: "StatusIndicator" };
  if (name === "./ResearchPanel") return { ResearchPanel: "ResearchPanel" };
  if (name === "./EndResearchControl") return { EndResearchControl: "EndResearchControl" };
  if (name === "./ModelPicker") return { usePopover: () => ({ open: false, setOpen() {}, ref: { current: null } }) };
  if (name === "./SideChatMenu") return { SideChatMenu: "SideChatMenu" };
  return require(name);
}, exported);

function nodes(tree) {
  if (!React.isValidElement(tree)) return [];
  if (typeof tree.type === "function") return nodes(tree.type(tree.props));
  return [tree, ...React.Children.toArray(tree.props.children).flatMap(nodes)];
}
function render(sessionId) {
  const noop = () => {};
  return nodes(exported.WorkspaceTools({
    expanded: false, experiments: [], runs: [], onOpenExperiment: noop, activeView: null,
    onResearch: noop, onMaterials: noop, onWorkflow: noop, sessionId, busy: false,
    onChanges: noop, onFiles: noop, onTerminal: noop, onArtifacts: noop, onExperiments: noop,
    sessions: [], onSelectSideChat: noop,
  }));
}
const workflowEntries = (tree) => tree.filter((node) => node.props?.["aria-label"] === "工作流");

test("新会话（无 sessionId）显示通用「工作流」入口", () => {
  study = null;
  assert.equal(workflowEntries(render(null)).length, 1);
});

test("普通对话（无研究）不再显示「工作流」入口", () => {
  study = null;
  assert.equal(workflowEntries(render("s-normal")).length, 0);
});

test("专家团对话（研究未绑定工作流）不显示「工作流」入口", () => {
  study = { status: "active", plans: [{ version: 1, tasks: [], workflowSource: null }] };
  assert.equal(workflowEntries(render("s-team")).length, 0);
});

test("工作流绑定对话由研究面板行承担入口，通用项同样让位", () => {
  study = { status: "active", plans: [{ version: 1, tasks: [], workflowSource: { id: "wf-1", name: "文献流水线" } }] };
  assert.equal(workflowEntries(render("s-workflow")).length, 0);
});
