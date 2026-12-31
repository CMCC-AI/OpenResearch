import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";

import * as realPendingUse from "../src/workflow/pendingUse.ts";

function loadProjectsHome(stashes, navigate, effectsRun) {
  const source = readFileSync(new URL("../src/components/ProjectsHome.tsx", import.meta.url), "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const values = [];
  let cursor = 0;
  const pendingEffects = [];
  const react = {
    ...React,
    useState: (initial) => {
      const index = cursor++;
      if (!(index in values)) values[index] = typeof initial === "function" ? initial() : initial;
      return [values[index], (next) => { values[index] = typeof next === "function" ? next(values[index]) : next; }];
    },
    useRef: (value) => ({ current: value }),
    useEffect: (fn) => { if (effectsRun) pendingEffects.push(fn); },
  };
  const mocks = {
    react,
    "react/jsx-runtime": jsxRuntime,
    "@tanstack/react-query": { useQuery: () => ({ data: [] }) },
    "@tanstack/react-router": { useNavigate: () => navigate },
    "../queries/projects": { listProjectActivityQuery: () => ({}) },
    "../paraglide/messages.js": { m: new Proxy({}, { get: (_, key) => () => key }) },
    "../api": { isQuickChatProject: (project) => project.id === "quick-chat" },
    "./NewProjectForm": { NewProjectForm: "NewProjectForm" },
    "./ui": { Button: "button", showAlert: () => {} },
    "../composerStash": { getComposerStashStore: () => stashes },
    "../queries/client": { getWorkspaceGeneration: () => 1 },
    "../product/ResearchStartPanel": { ResearchStartPanel: "ResearchStartPanel", ResearchCases: "ResearchCases" },
    "./LocalEngineBanner": { LocalEngineBanner: "LocalEngineBanner" },
    "../workflow/pendingUse": realPendingUse,
  };
  const exports = {};
  new Function("require", "exports", code)((id) => (id in mocks ? mocks[id] : {}), exports);
  return {
    render: (props) => {
      cursor = 0;
      const tree = exports.ProjectsHome({ projects: [], preferredAgent: null, onCreated: () => {}, onResume: () => {}, onStartQuickChat: () => {}, ...props });
      for (const run of pendingEffects.splice(0)) run();
      return tree;
    },
  };
}

function findType(node, type) {
  if (!node || typeof node !== "object") return [];
  const children = React.Children.toArray(node.props?.children);
  return [...(node.type === type ? [node] : []), ...children.flatMap((child) => findType(child, type))];
}

test("home handoff preselects workflow across project switches, and manual mode change releases it", () => {
  const stashes = new Map();
  const navigations = [];
  const navigate = (options) => { navigations.push(options); };
  const pendingInitial = { draftId: "wf-example", name: "科学数据分析与绘图" };
  let pending = pendingInitial;
  const onPendingWorkflowClear = () => { pending = null; };

  // 首页原本留着普通模式的文本草稿，点「在对话中使用」后必须预选工作流且保留已输入文本。
  stashes.set("research-home", { draft: "已写好的目标", attachments: [], annotations: [], workMode: "normal", workflowDraftId: null });
  const first = loadProjectsHome(stashes, navigate, true).render({ pendingWorkflow: pending, onPendingWorkflowClear });
  const firstPanel = findType(first, "ResearchStartPanel")[0].props;
  assert.equal(firstPanel.workMode, "workflow");
  assert.equal(firstPanel.workflowDraftId, "wf-example");
  assert.equal(firstPanel.draft, "已写好的目标");

  // 切换项目导致 ProjectsHome 以新 key 重挂载：沿用 ProjectsPage 保留下来的 pendingWorkflow，仍然预选。
  const second = loadProjectsHome(stashes, navigate, true).render({ initialProjectId: "p1", pendingWorkflow: pending, onPendingWorkflowClear });
  const secondPanel = findType(second, "ResearchStartPanel")[0].props;
  assert.equal(secondPanel.workMode, "workflow");
  assert.equal(secondPanel.workflowDraftId, "wf-example");
  secondPanel.onSelectProject("p2");
  assert.deepEqual(navigations.at(-1), { to: "/projects", search: { project: "p2" } });
  assert.equal(pending?.draftId, "wf-example", "切换项目本身不能清除待选手动预选");

  // 用户手动切走工作流模式后清掉 pending，之后进新项目不再被强行改回工作流。
  secondPanel.onWorkModeChange("normal");
  assert.equal(pending, null);
  const third = loadProjectsHome(stashes, navigate, true).render({ initialProjectId: "p2", pendingWorkflow: pending, onPendingWorkflowClear });
  const thirdPanel = findType(third, "ResearchStartPanel")[0].props;
  assert.equal(thirdPanel.workMode, "normal");
  assert.equal(thirdPanel.workflowDraftId, null);
});
