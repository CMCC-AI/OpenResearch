import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import ts from "typescript";
import { zhMessages } from "./paraglideMock.mjs";
import { overwriteGetLocale } from "../src/paraglide/runtime.js";
overwriteGetLocale(() => "zh-CN");
import * as model from "../src/workflow/model.ts";
import * as tidy from "../src/workflow/tidy.ts";
const require = createRequire(import.meta.url);
const code = ts.transpileModule(readFileSync(new URL("../src/workflow/WorkflowStudio.tsx", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const agents = [{ id: "as-experiment-designer", name: "实验设计" }];
const validDraft = {
  ...model.createBlankDraft(),
  tasks: [{ id: "t1", role: "as-experiment-designer", brief: "设计实验", dependsOn: [], outputs: ["design.md"] }],
};
function nodes(tree) { return React.isValidElement(tree) ? [tree, ...React.Children.toArray(tree.props.children).flatMap(nodes)] : []; }
const settle = () => new Promise((resolve) => setImmediate(resolve));

function harness({ projectId, sessionId = null, nameSlot = null, savedDraft = null, initialDraftId, workflows = [] } = {}) {
  let cursor = 0;
  const slots = [], calls = [], exported = {}, effects = [];
  let hookOptions = null;
  const state = (initial) => {
    const index = cursor++;
    if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
    return [slots[index], (next) => { slots[index] = typeof next === "function" ? next(slots[index]) : next; }];
  };
  const ref = (initial) => {
    const index = cursor++;
    if (!(index in slots)) slots[index] = { current: initial };
    return slots[index];
  };
  const query = (data = []) => ({ data, isPending: false, error: null, refetch() {} });
  new Function("require", "exports", code)(name => {
    // effect 先收着不跑：大多数用例只关心渲染结果，需要时用 runEffects 手动触发。
    if (name === "react") return { ...React, useState: state, useRef: ref, useEffect: (effect) => { effects.push(effect); }, useContext: () => nameSlot, useMemo: (factory) => factory() };
    if (name === "react-dom") return { createPortal: (children, target) => React.createElement("portal", { "data-target": target }, children) };
    if (name === "@tanstack/react-query") return { useQuery: (options) => {
      const key = options.queryKey.join(":");
      if (key.startsWith("workflowAgents")) return query(agents);
      if (key.startsWith("workflowDraft")) return query(savedDraft);
      if (key.startsWith("workflowList")) return query(workflows);
      if (key.startsWith("scientificOperatorsCatalog")) return query({ runtime: { baseUrl: "" }, domains: [], operators: [] });
      return query();
    } };
    if (name === "../queries/client") return { workspaceKey: (...parts) => parts, queryClient: { invalidateQueries() {} } };
    if (name === "../queries/projects") return { listProjectsQuery: () => ({ queryKey: ["projects"] }) };
    if (name === "../components/ui") return { Button: "Button", Spinner: "Spinner", showAlert: (...args) => calls.push(["alert", ...args]) };
    if (name === "../components/ConfirmDialog") return { ConfirmDialog: "ConfirmDialog" };
    if (name === "../components/ErrorState") return { ErrorState: "ErrorState" };
    if (name === "./model") return model;
    // 落稿前会真的跑一次整理：用真实模块，顺带验证生成稿拿到的是分层坐标。
    if (name === "./tidy") return tidy;
    if (name === "./AgentLibrary") return { AgentLibrary: "AgentLibrary" };
    if (name === "./AgentPicker") return { AgentPicker: "AgentPicker" };
    if (name === "./AiWorkflowPrompt") return { AiWorkflowPrompt: "AiWorkflowPrompt" };
    if (name === "./SkillsLibrary") return { SkillsLibrary: "SkillsLibrary" };
    if (name === "./McpLibrary") return { McpLibrary: "McpLibrary" };
    if (name === "./WorkflowCanvas") return { WorkflowCanvas: "WorkflowCanvas" };
    if (name === "./WorkflowIssueDialog") return { WorkflowIssueDialog: "WorkflowIssueDialog" };
    if (name === "./WorkflowLibrary") return { WorkflowLibrary: "WorkflowLibrary" };
    if (name === "./ScientificOperatorLibrary") return { ScientificOperatorLibrary: "ScientificOperatorLibrary" };
    if (name === "./scientificOperators") return {
      listScientificOperators: async () => ({ runtime: { baseUrl: "" }, domains: [], operators: [] }),
      resolveOperatorBaseUrl: () => "/scientific-operators",
    };
    if (name === "./nameSlot") return { WorkflowNameSlot: {} };
    if (name === "./autosave") return { createAutosave: () => ({
      schedule: () => calls.push(["schedule"]),
      cancel: () => calls.push(["cancel"]),
      flush: async () => { calls.push(["flush"]); },
      dispose: async () => {},
    }) };
    if (name === "./pendingUse") return { stagePendingWorkflowUse: (workflow) => calls.push(["pending", workflow.id, workflow.name]) };
    if (name === "./conversation") return { stageWorkflowConversation: (projectId, sessionId, workflow) => calls.push(["stage", projectId, sessionId, workflow.id]) };
    // 生成编排是异步 + SSE 的，这里换成可控桩：测试按需触发 onGenerated/onError。
    if (name === "./useWorkflowDraftGeneration") return {
      WORKFLOW_DRAFT_STAGES: [{ key: "writing", label: "AI 正在编排流程" }],
      useWorkflowDraftGeneration: (options) => {
        hookOptions = options;
        return {
          running: false,
          stage: "inventory",
          elapsed: 0,
          thinking: "",
          previewTasks: [],
          start: (intent) => calls.push(["start", intent]),
          stop: () => calls.push(["stop"]),
        };
      },
    };
    if (name === "../api") return {
      createWorkflow: async (input, projectId) => { calls.push(["create", input.name, projectId]); return { ...input, id: "wf1", projectId, createdAt: 1, updatedAt: 1 }; },
      saveWorkflow: async (id, input) => { calls.push(["save", id, input.name]); return { ...input, id, projectId: "", createdAt: 1, updatedAt: 1 }; },
      getWorkflow: async () => null,
      listWorkflows: async () => [],
      listWorkflowAgents: async () => agents,
      listWorkflowSkills: async () => [],
      listMcpServers: async () => [],
    };
    if (name === "../paraglide/messages.js") return { m: zhMessages };
    if (name === "../locale") return { useLocale: () => "zh-CN" };
    return require(name);
  }, exported);
  // 工作流库是字符串桩：手动触发 onEdit 进入编辑器。渲染始终从
  // WorkflowStudio 进入再调起内层组件，保证 hook 槽位顺序与 React 一致。
  const studioProps = { projectId, sessionId, initialDraftId, onOpenSession: (...args) => calls.push(["open", ...args]), onOpenChats: () => calls.push(["chats"]) };
  const render = () => {
    cursor = 0;
    effects.length = 0;
    const tree = nodes(exported.WorkflowStudio(studioProps));
    const editorElement = tree.find(node => typeof node.type === "function" && node.type.name === "WorkflowEditor");
    if (!editorElement) return tree;
    return [...tree, ...nodes(editorElement.type(editorElement.props))];
  };
  const openEditor = (draftId) => {
    render().find(node => node.type === "WorkflowLibrary").props.onEdit(draftId);
    return { render, calls };
  };
  /** 跑掉最近一次渲染登记的 effect（按声明顺序），相当于 React 提交后的那一步。 */
  const runEffects = () => effects.splice(0).map((effect) => effect());
  return { openEditor, render, calls, hook: () => hookOptions, runEffects };
}

test("editor opens with the default name and drops the removed chrome", () => {
  const { render, calls } = harness().openEditor(null);
  const tree = render();
  const toolbar = tree.find(node => node.type === "header");
  assert.ok(!String(toolbar.props.className).includes("win-titlebar:pt-"), "编辑器页头不加 win-titlebar 顶距");
  assert.ok(String(toolbar.props.className).includes("win-titlebar:pe-38"), "无全局页头时编辑器顶栏自行避让 Windows 右上角窗口按钮");
  const nameInput = tree.find(node => node.type === "input" && node.props["aria-label"] === "工作流名称");
  assert.equal(nameInput.props.value, "未命名工作流");
  const text = JSON.stringify(tree);
  assert.ok(!text.includes("保存草稿"));
  assert.ok(!text.includes("选择使用项目"));
  assert.ok(!text.includes("新建项目"));
  assert.ok(!text.includes("自由组合专家与依赖"));
  assert.ok(!text.includes("专家与依赖自由组合"));
  assert.ok(!text.includes("在聊天中提出需求"));
  assert.ok(!text.includes("保存并返回"));
  assert.deepEqual(calls, []);
});

test("renaming schedules the autosave and going back flushes it", async () => {
  const h = harness();
  const { render } = h.openEditor(null);
  const nameInput = () => render().find(node => node.type === "input" && node.props["aria-label"] === "工作流名称");
  nameInput().props.onChange({ target: { value: "通路梳理" } });
  assert.deepEqual(h.calls, [["schedule"]]);
  render().find(node => node.type === "Button" && JSON.stringify(node.props.children).includes("返回工作流库")).props.onClick();
  await settle();
  assert.deepEqual(h.calls, [["schedule"], ["flush"]]);
  // 返回后回到工作流库总览（onBack 只是路由状态回退）。
  assert.ok(render().some(node => node.type === "WorkflowLibrary"));
});

test("duplicate workflow name shows a non-blocking hint with the (1) target and clears once unique", () => {
  assert.equal(model.nextAvailableWorkflowName("通路梳理", ["通路梳理"]), "通路梳理 (1)");
  assert.equal(model.nextAvailableWorkflowName("通路梳理", ["通路梳理", "通路梳理 (1)"]), "通路梳理 (2)");
  assert.equal(model.nextAvailableWorkflowName("通路梳理 (1)", ["通路梳理 (1)"]), "通路梳理 (2)");
  assert.equal(model.nextAvailableWorkflowName("新名字", ["通路梳理"]), "新名字");
  // 与后端 workflow_name_stem / unique_workflow_name 对齐：括号前无空格不剥后缀，词干按 196 字节预算截断。
  assert.equal(model.nextAvailableWorkflowName("流程(1)", ["流程(1)"]), "流程(1) (1)");
  const longStem = "代".repeat(66);
  const longTarget = `${"代".repeat(65)} (1)`;
  assert.equal(model.nextAvailableWorkflowName(longStem, [longStem]), longTarget);
  assert.ok(new TextEncoder().encode(longTarget).length <= 200);

  const h = harness({ nameSlot: { id: "slot" }, workflows: [{ id: "other", name: "通路梳理" }] });
  const { render } = h.openEditor(null);
  const portalText = () => JSON.stringify(render().find(node => node.type === "portal"));
  const input = () => {
    const find = (tree) => (Array.isArray(tree) ? tree.flatMap(find) : tree && tree.type === "input" ? [tree] : React.Children.toArray(tree?.props?.children).flatMap(find));
    return find(render().find(node => node.type === "portal"))[0];
  };
  assert.ok(!portalText().includes("重名，保存时加序号"));
  input().props.onChange({ target: { value: "通路梳理" } });
  assert.ok(portalText().includes("重名，保存时加序号"));
  assert.ok(input().props.title.includes("通路梳理 (1)"));
  assert.ok(h.calls.includes("schedule") || h.calls.some(call => Array.isArray(call) && call[0] === "schedule"));
  // 改成未占用的名字后提示立即消失。
  input().props.onChange({ target: { value: "通路梳理复现" } });
  assert.ok(!portalText().includes("重名，保存时加序号"));
});

test("the name moves into the page-header slot when the shell provides one", () => {
  const slot = { id: "page-header" };
  const h = harness({ nameSlot: slot });
  const { render } = h.openEditor(null);
  const nameInputs = (tree) => (Array.isArray(tree) ? tree.flatMap(nodes) : nodes(tree)).filter(node => node.type === "input" && node.props["aria-label"] === "工作流名称");
  const tree = render();
  // 名称投进页头槽位，工具栏不再重复一份。
  const portal = tree.find(node => node.type === "portal");
  assert.ok(portal, "名称没有投到页头槽位");
  assert.deepEqual(portal.props["data-target"], slot);
  const portalInputs = nameInputs(portal);
  assert.equal(portalInputs.length, 1);
  assert.equal(portalInputs[0].props.value, "未命名工作流");
  const toolbar = tree.find(node => node.type === "header");
  assert.equal(nameInputs(toolbar).length, 0);
  // 仍走同一套受控改名：输入触发自动保存，新名字回写到投出去的输入框。
  portalInputs[0].props.onChange({ target: { value: "通路梳理" } });
  assert.deepEqual(h.calls, [["schedule"]]);
  assert.equal(nameInputs(render().find(node => node.type === "portal"))[0].props.value, "通路梳理");
});

test("submitting a global workflow stages pending use and heads to the chats page", async () => {
  const h = harness();
  const { render } = h.openEditor(null);
  render().find(node => node.type === "WorkflowCanvas").props.onChange({ ...validDraft, name: "" });
  assert.deepEqual(h.calls, [["schedule"]]);
  render().find(node => node.type === "Button" && JSON.stringify(node.props.children).includes("在对话中使用")).props.onClick();
  await settle();
  assert.deepEqual(h.calls, [["schedule"], ["cancel"], ["create", "未命名工作流", ""], ["pending", "wf1", "未命名工作流"], ["chats"]]);
});

test("submitting inside a project without a session stages pending use for the new chat", async () => {
  const h = harness({ projectId: "p1" });
  const { render } = h.openEditor(null);
  render().find(node => node.type === "WorkflowCanvas").props.onChange(validDraft);
  render().find(node => node.type === "Button" && JSON.stringify(node.props.children).includes("在对话中使用")).props.onClick();
  await settle();
  assert.ok(h.calls.some(call => call[0] === "create" && call[2] === "p1"));
  assert.deepEqual(h.calls.filter(call => ["pending", "open", "stage", "chats"].includes(call[0])), [["pending", "wf1", "未命名工作流"], ["open", "new", "p1"]]);
});

test("invalid drafts block submission with the error list instead of saving", async () => {
  const h = harness();
  const { render } = h.openEditor(null);
  render().find(node => node.type === "Button" && JSON.stringify(node.props.children).includes("在对话中使用")).props.onClick();
  await settle();
  assert.deepEqual(h.calls, []);
  // 横幅不再常驻画布：问题清单注入节点红标，完整列表只在提交弹窗里展示。
  assert.ok(render().find(node => node.type === "WorkflowCanvas").props.issues.some((issue) => issue.message.includes("画布上还没有任务")), "校验问题注入画布红标");
  // 校验不过同时弹统一弹窗，问题清单跟着弹窗走。
  const dialog = render().find(node => node.type === "WorkflowIssueDialog");
  assert.ok(dialog, "校验不过应弹出问题清单弹窗");
  assert.equal(dialog.props.title, "还不能在对话中使用");
  assert.ok(dialog.props.issues.some((issue) => issue.message.includes("画布上还没有任务")));
});

// ---- AI 排流程：入口在编排页，确认在开始前，生成稿由编排 hook 交回落盘 ----

const generated = model.generatedToDraftInput({
  name: "综述流水线",
  tasks: ["search", "read", "write"].map((id, index) => ({ id, role: "as-experiment-designer", brief: "b", dependsOn: index ? [["search", "read", "write"][index - 1]] : [], outputs: [`${id}.md`] })),
});
const promptOf = (render) => render().find(node => node.type === "AiWorkflowPrompt");
const canvasDraft = (render) => render().find(node => node.type === "WorkflowCanvas").props.draft;
// 页头里按出现顺序排列的入口文字；AI 排流程在测试里是字符串桩，没有 children。
const headerLabels = (render) => nodes(render().find(node => node.type === "header")).flatMap((node) => {
  if (node.type === "AiWorkflowPrompt") return ["AI 排流程"];
  return node.type === "Button" ? [React.Children.toArray(node.props.children).find((child) => typeof child === "string")?.trim()].filter(Boolean) : [];
});

test("the canvas page hosts the AI prompt and lands a generated flow on the blank canvas", async () => {
  const h = harness();
  const { render } = h.openEditor(null);
  assert.ok(promptOf(render), "编排页缺少 AI 排流程入口");
  assert.equal(promptOf(render).props.disabled, false);
  // 空画布不问替换，直接把句子交给生成编排。
  assert.equal(promptOf(render).props.onGenerate("先检索再精读最后成稿"), true);
  assert.deepEqual(h.calls, [["start", "先检索再精读最后成稿"]]);
  // 生成完成：算一次编辑，草稿整份换成生成稿。
  render();
  await h.hook().onGenerated(generated);
  assert.deepEqual(h.calls, [["start", "先检索再精读最后成稿"], ["schedule"]]);
  assert.equal(canvasDraft(render).name, "综述流水线");
  assert.deepEqual(canvasDraft(render).tasks.map(task => task.id), ["search", "read", "write"]);
  // 生成稿直接是整理后的坐标：G1 在链首、三层自上而下，不用用户再点一次「整理布局」。
  const positions = canvasDraft(render).positions;
  assert.ok(positions[":system:G1"].y < positions.search.y);
  assert.ok(positions.search.y < positions.read.y && positions.read.y < positions.write.y);
  assert.equal(positions.search.x, positions.read.x);
});

test("generating over an existing flow asks before starting and keeps the workflow's own name", async () => {
  globalThis.window = { confirm: () => false };
  const h = harness();
  const { render } = h.openEditor(null);
  render().find(node => node.type === "WorkflowCanvas").props.onChange({ ...validDraft, name: "我的流程" });
  assert.equal(promptOf(render).props.onGenerate("换一版"), false);
  // 拒绝替换：不启动生成，画布保持原样。
  assert.deepEqual(h.calls, [["schedule"]]);
  assert.equal(canvasDraft(render).name, "我的流程");
  assert.deepEqual(canvasDraft(render).tasks.map(task => task.id), ["t1"]);
  globalThis.window.confirm = () => true;
  assert.equal(promptOf(render).props.onGenerate("换一版"), true);
  assert.deepEqual(h.calls, [["schedule"], ["start", "换一版"]]);
  // 已确认过替换：落稿时不再问第二遍，且工作流已有的名字不被顺手改掉。
  render();
  await h.hook().onGenerated(generated);
  assert.deepEqual(h.calls, [["schedule"], ["start", "换一版"], ["schedule"]]);
  assert.equal(canvasDraft(render).name, "我的流程");
  assert.deepEqual(canvasDraft(render).tasks.map(task => task.id), ["search", "read", "write"]);
  delete globalThis.window;
});

test("landing a generation over existing work offers a persistent way back", async () => {
  globalThis.window = { confirm: () => true };
  const h = harness();
  const { render } = h.openEditor(null);
  render().find(node => node.type === "WorkflowCanvas").props.onChange({ ...validDraft, name: "我的流程" });
  promptOf(render).props.onGenerate("换一版");
  render();
  await h.hook().onGenerated(generated);
  // 落稿后浮条常驻：不设定时器，等用户自己拿主意。
  const undoButton = () => render().find(node => node.type === "button" && node.props.children === "回到上一版");
  assert.ok(undoButton(), "替换旧画布后应出现「回到上一版」");
  assert.ok(render().find(node => node.type === "button" && node.props.children === "知道了"), "浮条应带手动关闭");
  undoButton().props.onClick();
  // 整份换回旧画布；撤销本身算一次编辑，照常自动保存。
  assert.deepEqual(h.calls, [["schedule"], ["start", "换一版"], ["schedule"], ["schedule"]]);
  assert.equal(canvasDraft(render).name, "我的流程");
  assert.deepEqual(canvasDraft(render).tasks.map(task => task.id), ["t1"]);
  // 撤销后快照作废，浮条退场。
  assert.equal(undoButton(), undefined);
  // 空画布上的首次生成没有可丢内容，不出浮条。
  const blank = harness();
  const { render: renderBlank } = blank.openEditor(null);
  promptOf(renderBlank).props.onGenerate("来一条流程");
  renderBlank();
  await blank.hook().onGenerated(generated);
  assert.equal(renderBlank().find(node => node.type === "button" && node.props.children === "回到上一版"), undefined);
  delete globalThis.window;
});

test("a failed generation reports the reason without touching the canvas", () => {
  const h = harness();
  const { render } = h.openEditor(null);
  promptOf(render).props.onGenerate("来一条流程");
  render();
  h.hook().onError("没有可用的对话引擎");
  assert.deepEqual(h.calls, [["start", "来一条流程"]]);
  // 失败走统一弹窗：一句话原因加「重试」，画布保持原样。
  const dialog = render().find(node => node.type === "WorkflowIssueDialog");
  assert.ok(dialog, "失败后应弹出错误弹窗");
  assert.equal(dialog.props.title, "AI 排流程没有成功");
  assert.equal(dialog.props.message, "没有可用的对话引擎");
  assert.equal(dialog.props.retryLabel, "重试");
  assert.deepEqual(canvasDraft(render).tasks, []);
  // 重试按同一句话重新发起生成。
  dialog.props.onRetry();
  assert.deepEqual(h.calls, [["start", "来一条流程"], ["start", "来一条流程"]]);
});

test("the AI prompt sits before the resource tabs and only on the canvas page", () => {
  const { render } = harness().openEditor(null);
  // 入口紧跟「返回工作流库」，画布标签页在入口之后、资源标签页之前。
  assert.deepEqual(headerLabels(render).slice(0, 6), ["返回工作流库", "AI 排流程", "工作流", "Agents", "Skills", "MCP"]);
  // 切到资源标签页后入口不占位，页头只剩返回、画布和资源标签页。
  render().find(node => node.type === "Button" && JSON.stringify(node.props.children).includes("Agents")).props.onClick();
  assert.equal(promptOf(render), undefined);
  assert.deepEqual(headerLabels(render), ["返回工作流库", "工作流", "Agents", "Skills", "MCP", "科学工具算子库"]);
});

// ---- Agents 标签沿用专家团图标；打开已保存流程时的迁移 ----

test("the Agents tab carries the research team icon rather than a generic bot", () => {
  // 与垫片同一个 lucide 实例（CJS），才能按组件身份比较。
  const { Users, Bot } = require("lucide-react");
  const { render } = harness().openEditor(null);
  const tab = render().find(node => node.type === "Button" && JSON.stringify(node.props.children).includes("Agents"));
  const icon = React.Children.toArray(tab.props.children)[0];
  assert.equal(icon.type, Users);
  assert.notEqual(icon.type, Bot);
});

test("opening a saved flow converts legacy fixed-rule routes, keeps hand-drawn gate lines and schedules a save", () => {
  const original = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  try {
    // 一条旧的固定规则分流（读上游结论），外加一条 G1 的手动连线。
    let legacy = model.addAgentTask(model.createBlankDraft(), { id: "as-experiment-designer", name: "实验设计", description: "", prompt: "", version: 1, builtIn: true, createdAt: 1, updatedAt: 1 });
    legacy = model.addRouteTask(legacy);
    const routeId = legacy.tasks.at(-1).id;
    legacy = model.connectWorkflowTasks(legacy, "task-1", routeId);
    // 存档里还是旧的固定规则分流：读上游结论。
    legacy = { ...legacy, tasks: legacy.tasks.map((task) => task.id === routeId ? { ...task, route: { on: "verdict", source: "task-1/result.md", verdictIs: "blocked" } } : task) };
    const link = { source: ":system:G1", target: "task-1" };
    legacy = { ...legacy, positions: { ...legacy.positions, ":system:G1": { x: 0, y: -200 } }, systemLinks: [link] };
    const saved = { ...legacy, id: "wf9", projectId: "", createdAt: 1, updatedAt: 1 };
    // 直接以 initialDraftId 进入编辑器：draftId 同步 effect 会把 onEdit 的导航回退掉。
    const h = harness({ savedDraft: saved, initialDraftId: "wf9" });
    h.render();
    assert.deepEqual(h.calls, [], "渲染本身不触发保存");
    h.runEffects();
    // 判断方式变了算一次编辑：自动保存排上，转换不只停留在内存里。
    assert.deepEqual(h.calls, [["schedule"]]);
    const draft = canvasDraft(h.render);
    const route = draft.tasks.find((task) => task.id === routeId);
    assert.equal(route.route.on, "agent");
    assert.deepEqual(route.route, { on: "agent", criteria: "" });
    // 手动连线随草稿回读，不丢。
    assert.deepEqual(draft.systemLinks, [link]);
    // 没有旧分流的已保存流程打开时不算编辑。
    const clean = harness({ savedDraft: { ...model.createBlankDraft(), ...validDraft, id: "wf2", projectId: "", createdAt: 1, updatedAt: 1 } });
    clean.openEditor("wf2");
    clean.render();
    clean.runEffects();
    assert.deepEqual(clean.calls, []);
  } finally {
    if (original === undefined) delete globalThis.window;
    else globalThis.window = original;
  }
});
