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
import * as graph from "../src/workflow/graph.ts";
import * as research from "../src/research.ts";
import * as canvasText from "../src/workflow/canvasText.ts";
import * as tidy from "../src/workflow/tidy.ts";
import * as agentAvatar from "../src/workflow/agentAvatar.ts";
import * as agentDisplay from "../src/workflow/agentDisplay.ts";
const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../src/workflow/WorkflowCanvas.tsx", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
// 面板分区零件（FormSection/EmptyHint）已抽成共享模块：加载真实现，分区头按真实 DOM 渲染。
const formParts = {};
new Function("require", "exports", ts.transpileModule(readFileSync(new URL("../src/workflow/formParts.tsx", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText)(id => require(id), formParts);
function elements(tree) {
  if (!React.isValidElement(tree)) return [];
  // children 之外，元素值的 prop（如 FormSection 的 action 标题行动作）也走一遍，贴近真实渲染。
  const extra = Object.entries(tree.props ?? {}).filter(([key, value]) => key !== "children" && React.isValidElement(value)).map(([, value]) => value);
  return [tree, ...React.Children.toArray(tree.props.children).flatMap(elements), ...extra.flatMap(elements)];
}
/** 元素里的全部文字，含 Fragment 里的（<Button><图标/>文字</Button> 这种写法 children 是一个 Fragment）。 */
function textOf(tree) {
  const out = [];
  React.Children.forEach(tree, (child) => { if (typeof child === "string") out.push(child); else if (React.isValidElement(child)) out.push(...textOf(child.props.children)); });
  return out;
}
function harness(startDraft = model.createLiteratureDraft(), agents = [], extras = {}) {
  let draft = startDraft, cursor = 0;
  const slots = [], exported = {}, writes = [];
  // AI 润色换成可控桩：测试按需替换 handler，决定回什么、何时回、是否报错。
  const polish = { handler: async () => "", calls: [] };
  const state = initial => { const index = cursor++; if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial; return [slots[index], next => { slots[index] = typeof next === "function" ? next(slots[index]) : next; }]; };
  const mocks = {
    react: { ...React, useState: state, useEffect() {}, useMemo: fn => fn(), useCallback: fn => fn, useRef: value => state(() => ({ current: value }))[0] },
    "@xyflow/react": { ReactFlow: "Flow", Handle: "Handle", Controls: "Controls", Background: "Background", MarkerType: { ArrowClosed: "arrow" }, Position: { Top: "top", Bottom: "bottom" } },
    "./model": model, "./graph": graph, "./SystemNode": { SystemNodeCard: "SystemNode" }, "../research": research,
    "../components/ui": { Button: "Button", Spinner: "Spinner", Tooltip: "Tooltip" }, "../components/ui/Switch": { Switch: "Switch" },
    "./canvasText": canvasText, "./tidy": tidy, "./canvasNodeTypes": { workflowNodeTypes: {} }, "./formParts": formParts, "./WorkflowEdge": { WorkflowEdge: "WorkflowEdge" }, "./agentAvatar": agentAvatar, "./agentDisplay": agentDisplay,
    "../locale": { useLocale: () => "zh-CN" },
    "../paraglide/messages.js": { m: zhMessages },
    "../api": { polishRouteCriteria: (body, signal) => { polish.calls.push(body); return polish.handler(body, signal); } },
  };
  new Function("require", "exports", code)(id => id in mocks ? mocks[id] : require(id), exported);
  function render() { cursor = 0; return elements(exported.WorkflowCanvas({ draft, agents, onChange: next => { writes.push(next); draft = next; }, ...extras })); }
  return { render, writes, flow: () => render().find(node => node.type === "Flow").props, draft: () => draft, polish };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const G1 = graph.systemNodeIds.scope, G4 = graph.systemNodeIds.delivery;
const customAgent = (id, name) => ({ id, name, description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 });
/** 画布上的连线错误提示：画布容器里那个内容为字符串的 alert。 */
const lineError = (h) => h.render().find((node) => node.props.role === "alert" && typeof node.props.children === "string")?.props.children;

test("system nodes cannot be deleted; the editor wires checkpoints into the chain automatically", () => {
  const h = harness(), original = structuredClone(h.draft().tasks), flow = h.flow();
  // 系统节点都不可删；G1/G4 和任务检查点都在画布上。
  assert.ok(flow.nodes.filter(node => node.type === "system").every(node => node.deletable === false && node.connectable === true));
  const gateId = graph.approvalNodeId("search-strategy");
  // 检查点自动接进链路：入线（任务→检查点）不可删、不对应依赖；出线记真实依赖，删线即改依赖。
  const gateIn = flow.edges.find((edge) => edge.target === gateId);
  assert.equal(gateIn.source, "search-strategy");
  assert.ok(!gateIn.dependency && !gateIn.systemLink);
  assert.equal(gateIn.deletable, false);
  const gateOut = flow.edges.find((edge) => edge.source === gateId);
  assert.deepEqual(gateOut.dependency, { source: "search-strategy", target: "literature-discovery" });
  assert.equal(gateOut.deletable, true);
  // 除检查点入线外，每条线都对应真实依赖或手动连线。
  assert.ok(flow.edges.filter((edge) => edge !== gateIn).every((edge) => edge.dependency || edge.systemLink));
  flow.onNodesChange([{ type: "remove", id: graph.systemNodeIds.scope }]);
  assert.equal(h.writes.length, 0);
  flow.onEdgesChange([{ type: "remove", id: "search-strategy->literature-discovery" }]);
  assert.deepEqual(h.draft().tasks[1].dependsOn, []);
  assert.deepEqual(h.draft().tasks[0], original[0]);
});

test("clicking an edge selects it for keyboard deletion, dependency or hand-drawn alike", () => {
  const h = harness();
  // 手动连一条系统线，和草稿里的依赖线一起测选中态。
  h.flow().onConnect({ source: G1, target: "literature-discovery" });
  const dependencyId = "search-strategy->literature-discovery";
  const systemId = h.flow().edges.find(edge => !edge.dependency).id;
  // 受控组件必须如实保存选中态：Delete 键靠它才知道要删哪条线。
  h.flow().onEdgesChange([{ type: "select", id: dependencyId, selected: true }]);
  assert.equal(h.flow().edges.find(edge => edge.id === dependencyId).selected, true);
  h.flow().onEdgesChange([{ type: "select", id: systemId, selected: true }]);
  assert.equal(h.flow().edges.find(edge => edge.id === systemId).selected, true);
  // 点击别处取消选中：两条线都要回到未选中。
  h.flow().onEdgesChange([{ type: "select", id: dependencyId, selected: false }, { type: "select", id: systemId, selected: false }]);
  assert.ok(h.flow().edges.every(edge => !edge.selected));
  // 选中依赖线后按 Delete：remove 事件删掉依赖，同时不残留幽灵选中。
  h.flow().onEdgesChange([{ type: "select", id: dependencyId, selected: true }]);
  h.flow().onEdgesChange([{ type: "remove", id: dependencyId }]);
  assert.deepEqual(h.draft().tasks[1].dependsOn, []);
  h.flow().onEdgesChange([{ type: "select", id: systemId, selected: true }]);
  assert.ok(h.flow().edges.filter(edge => edge.selected).every(edge => edge.id === systemId));
});

test("clicking an edge thickens and colors it instead of adding a text label", () => {
  const h = harness();
  const id = "search-strategy->literature-discovery";
  const before = h.flow().edges.find(edge => edge.id === id);
  assert.equal(before.label, undefined);
  assert.equal(before.style?.stroke, undefined);
  h.flow().onEdgesChange([{ type: "select", id, selected: true }]);
  const selected = h.flow().edges.find(edge => edge.id === id);
  // 选中只打 selected 标记：加粗变色由 WorkflowEdge 的 CSS 接管，不写内联样式，也不铺文字说明。
  assert.equal(selected.label, undefined);
  assert.equal(selected.type, "workflow");
  assert.equal(selected.selected, true);
  assert.equal(selected.style?.stroke, undefined);
  // 取消选中后恢复普通线条。
  h.flow().onEdgesChange([{ type: "select", id, selected: false }]);
  const restored = h.flow().edges.find(edge => edge.id === id);
  assert.equal(restored.selected, false);
  assert.equal(restored.style?.stroke, undefined);
  assert.equal(restored.label, undefined);
});

test("right-click opens an in-canvas menu offering deletion for every canvas line", () => {
  const h = harness();
  // 手动连一条系统线：右键它和依赖线都应给出「删除连线」。
  h.flow().onConnect({ source: G1, target: "literature-discovery" });
  const dependencyEdge = h.flow().edges.find(edge => edge.dependency);
  const systemEdge = h.flow().edges.find(edge => edge.systemLink);
  const prevented = [];
  const fire = (edge) => h.flow().onEdgeContextMenu({ preventDefault: () => prevented.push(edge.id), clientX: 120, clientY: 90 }, edge);
  // 右键实线：拦截浏览器默认菜单，画布内出现「删除连线」。
  fire(dependencyEdge);
  assert.deepEqual(prevented, [dependencyEdge.id]);
  let menu = h.render().find(node => node.props["data-edge-menu"]);
  assert.ok(menu, "菜单应挂在画布容器里");
  assert.equal(menu.props.style.left, 120);
  const item = elements(menu).find(node => node.type === "button");
  assert.equal(item.props.children.at(-1), "删除连线");
  item.props.onClick();
  assert.deepEqual(h.draft().tasks[1].dependsOn, []);
  // 删除后菜单随手收起。
  assert.ok(!h.render().some(node => node.props["data-edge-menu"]));
  // 右键手动连出的系统线：同样给删除按钮，删掉即从草稿撤掉这条记录。
  fire(systemEdge);
  menu = h.render().find(node => node.props["data-edge-menu"]);
  const systemItem = elements(menu).find(node => node.type === "button");
  assert.equal(systemItem.props.children.at(-1), "删除连线");
  systemItem.props.onClick();
  assert.deepEqual(h.draft().systemLinks, []);
});

test("adding and cancelling a checkpoint only changes requiresApproval, while dragging persists presentation coordinates", () => {
  const h = harness(), before = structuredClone(h.draft().tasks);
  h.flow().onNodesChange([{ type: "select", id: "literature-discovery", selected: true }]);
  h.render().find(node => node.type === "button" && JSON.stringify(node.props.children).includes("任务后人工确认")).props.onClick();
  assert.deepEqual(h.draft().tasks[1], { ...before[1], requiresApproval: true });
  h.flow().onNodesChange([{ type: "position", id: graph.approvalNodeId("literature-discovery"), position: { x: 123, y: -456 } }]);
  assert.deepEqual(h.draft().positions[graph.approvalNodeId("literature-discovery")], { x: 123, y: -456 });
  h.render().find(node => node.type === "Button" && node.props.children === "取消该任务的人工确认").props.onClick();
  assert.deepEqual(h.draft().tasks[1], { ...before[1], requiresApproval: false });
  assert.equal(h.draft().objective, "");
  assert.equal(h.draft().tasks.length, before.length);
});

test("switching selection keeps the inspector when React Flow batches the old node's deselect last", () => {
  const h = harness();
  const inspector = () => h.render().some((node) => node.type === "aside" && node.props.className?.includes("p-4"));
  const selected = () => h.flow().nodes.filter((node) => node.selected).map((node) => node.id);
  // 先点靠后的任务：属性栏正常出现。
  h.flow().onNodesChange([{ type: "select", id: "literature-discovery", selected: true }]);
  assert.deepEqual(selected(), ["literature-discovery"]);
  assert.equal(inspector(), true);
  // 切换选中时 React Flow 按节点数组顺序发批次：新节点在前、旧节点在后。
  h.flow().onNodesChange([
    { type: "select", id: "search-strategy", selected: true },
    { type: "select", id: "literature-discovery", selected: false },
  ]);
  assert.deepEqual(selected(), ["search-strategy"], "旧节点的取消选中不能覆盖新选中");
  assert.equal(inspector(), true);
  // 真正取消当前节点时属性栏照常关闭。
  h.flow().onNodesChange([{ type: "select", id: "search-strategy", selected: false }]);
  assert.deepEqual(selected(), []);
  assert.equal(inspector(), false);
});

test("a drag writes the draft once on release, not on every pointer move", () => {
  const h = harness();
  const id = "literature-discovery";
  const before = structuredClone(h.draft().positions);
  const position = () => h.flow().nodes.find(node => node.id === id).position;
  // 拖动过程中 React Flow 连续发 dragging=true 的坐标：节点跟手，但草稿不动。
  h.flow().onNodesChange([{ type: "position", id, position: { x: 10, y: 20 }, dragging: true }]);
  assert.deepEqual(position(), { x: 10, y: 20 });
  h.flow().onNodesChange([{ type: "position", id, position: { x: 30, y: 40 }, dragging: true }]);
  assert.deepEqual(position(), { x: 30, y: 40 });
  assert.deepEqual(h.draft().positions, before);
  assert.equal(h.writes.length, 0);
  // 松手后的最终坐标照常落盘。
  h.flow().onNodesChange([{ type: "position", id, position: { x: 30, y: 40 }, dragging: false }]);
  assert.deepEqual(h.draft().positions[id], { x: 30, y: 40 });
  assert.equal(h.writes.length, 1);
});

test("the editor canvas pins G1/G4 at the ends without lines; only the run view draws the fixed chain", () => {
  const editor = { fixedChain: "never" };
  const blank = graph.buildWorkflowGraph([], {}, editor);
  // G1/G4 固定在画布首尾：空白画布也有这两个节点，但不带线。
  assert.deepEqual(blank.systemNodes.map(node => node.id), [G1, G4]);
  assert.deepEqual(blank.edges, []);
  const agent = { id: "agent-solo", name: "Solo analyst", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 };
  const withTask = model.addAgentTask(model.createBlankDraft(), agent);
  const started = graph.buildWorkflowGraph(withTask.tasks, withTask.positions, editor);
  // 点一个专家只加一个任务节点：画布仍只有固定的 G1/G4，零系统连线。
  assert.deepEqual(started.systemNodes.map(node => node.id), [G1, G4]);
  assert.deepEqual(started.edges, []);
  // 显式开启「完成后需研究负责人确认」才生成检查点节点。
  const gated = { ...withTask, tasks: withTask.tasks.map(task => ({ ...task, requiresApproval: true })) };
  const gatedGraph = graph.buildWorkflowGraph(gated.tasks, gated.positions, editor);
  assert.deepEqual(gatedGraph.systemNodes.map(node => node.id), [G1, graph.approvalNodeId("task-1"), G4]);
  // 运行视图不传开关：始终渲染固定链路。
  assert.equal(graph.buildWorkflowGraph([], {}).systemNodes.length, 3);
});

test("a blank draft keeps the pipeline library visible while the canvas pins the two confirmations", () => {
  const h = harness(model.createBlankDraft());
  const flow = h.flow();
  // 空画布没有任务，但 G1/G4 固定在首尾；两者不可删，也不带线。
  assert.deepEqual(flow.nodes.map(node => [node.id, node.type, node.deletable]), [[G1, "system", false], [G4, "system", false]]);
  assert.deepEqual(flow.edges, []);
  const labels = () => h.render().map(node => JSON.stringify(node.props.children ?? "")).join("\n");
  let text = labels();
  assert.ok(text.includes("阶段分组") && text.includes("研究开始") && text.includes("研究结束"));
  // 节点库不再提供 G1/G4 条目，也不用一段说明复述首尾两个逻辑节点；名称只来自画布节点本身。
  assert.ok(!text.includes("从画布移除"));
  assert.ok(!text.includes("已固定在画布首尾"));
  // 研究交付是运行时结果出口，不出现在编辑画布。
  assert.ok(!text.includes("研究交付"));
  // 逐项处理与事件等待已下线：节点库只剩条件分流、实验节点和人工任务三种非专家条目。
  assert.ok(!text.includes("逐项处理") && !text.includes("事件等待"));
  assert.ok(text.includes("条件分流") && text.includes("实验节点") && text.includes("等你完成的一项"));
  // 画布与左侧专家库都不再压空态提示或重复的拖拽说明。
  assert.ok(!text.includes("从左侧把专家拖到画布上"));
  assert.ok(text.includes("专家"));
  // 已下线的画布连线提示不再出现。
  assert.ok(!text.includes("点选实线按 Delete 删除"));
  assert.ok(!text.includes("约束线自动生成"));
  // 选中画布上的逻辑节点：属性面板给出静态说明。
  h.flow().onNodesChange([{ type: "select", id: G1, selected: true }]);
  text = labels();
  assert.ok(text.includes("逻辑节点 · 仅作展示"));
  assert.ok(text.includes("计划登记后自动开跑，无需人工确认"));
});

test("selected agent entries are drag sources; dropping on the canvas adds the dragged agent", () => {
  const agent = { id: "agent-solo", name: "Solo analyst", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 };
  const h = harness(model.addAgentTask(model.createBlankDraft(), agent), [agent]);
  const entry = h.render().find(node => node.props.draggable && JSON.stringify(node.props.children).includes("Solo analyst"));
  assert.ok(entry, "专家条目应作为拖拽源渲染");
  let transferred = null;
  entry.props.onDragStart({ dataTransfer: { setData: (type, value) => { transferred = { type, value }; }, effectAllowed: "" } });
  assert.deepEqual(transferred, { type: "application/x-orx-agent", value: "agent-solo" });
  const canvas = h.render().find(node => node.props.onDrop);
  assert.ok(canvas, "画布容器应接受拖放");
  const data = { types: ["application/x-orx-agent"], getData: type => (type === "application/x-orx-agent" ? "agent-solo" : ""), dropEffect: "none" };
  canvas.props.onDragOver({ dataTransfer: data, preventDefault() {} });
  assert.ok(h.render().some(node => typeof node.props.className === "string" && node.props.className.includes("border-dashed")), "拖拽悬停时画布应显示落点提示");
  // harness 无真实画布实例（screenToFlowPosition 不可用）：回退自动排位，不因缺落点丢任务。
  canvas.props.onDrop({ dataTransfer: data, preventDefault() {}, clientX: 0, clientY: 0 });
  assert.equal(h.draft().tasks.length, 2);
  assert.equal(h.draft().tasks[1].role, "agent-solo");
  assert.deepEqual(h.draft().positions["task-2"], { x: 0, y: 380 });
  assert.ok(!h.render().some(node => typeof node.props.className === "string" && node.props.className.includes("border-dashed")), "落放后提示应消失");
});

test("expert panel starts empty and lists only selected agents with local remove actions", () => {
  const custom = { ...customAgent("agent-solo", "Solo analyst"), description: "独立检查分析结论。" };
  const builtin = { ...customAgent("agent-builtin", "Built-in reviewer"), builtIn: true, description: "负责审查研究结果。" };
  const opened = [], removed = [];
  const empty = harness(model.createBlankDraft(), [custom, builtin]);
  assert.equal(empty.render().filter(node => node.props.role === "listitem").length, 0);
  assert.ok(!empty.render().some(node => typeof node.props.children === "string" && node.props.children.includes("从 Agents 中选择")), "专家区不再显示引导说明");

  const draft = { ...model.createBlankDraft(), expertIds: [custom.id, builtin.id] };
  const h = harness(draft, [custom, builtin], {
    onAddAgents: () => opened.push("add"),
    onRemoveAgent: agent => removed.push(agent.id),
  });
  // 左侧沿用简洁的纵向列表，只展示已选择的两项，不泄露整个 Agents 库。
  const rows = h.render().filter(node => node.props.role === "listitem");
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.props.className.includes("wf-palette-item")));
  assert.ok(!h.render().some(node => node.props["aria-label"] === "添加专家 Solo analyst 到画布"));
  assert.equal(h.draft().tasks.length, 0, "选择候选专家不直接创建画布任务");
  h.render().find(node => node.type === "Button" && JSON.stringify(node.props.children).includes("添加")).props.onClick();
  assert.deepEqual(opened, ["add"]);
  // 内置和自定义专家都可从当前工作流移除；不会调用全局 Agent 删除 API。
  h.render().find(node => node.props["aria-label"] === "移除专家 Built-in reviewer").props.onClick();
  h.render().find(node => node.props["aria-label"] === "移除专家 Solo analyst").props.onClick();
  assert.deepEqual(removed, [builtin.id, custom.id]);
});

test("stage group entries are drag sources; dropping on the canvas places the frame at the drop point", () => {
  const h = harness(model.createBlankDraft());
  const entry = h.render().find(node => node.props.draggable && JSON.stringify(node.props.children).includes("添加阶段分组"));
  assert.ok(entry, "阶段分组条目应作为拖拽源渲染");
  let transferred = null;
  entry.props.onDragStart({ dataTransfer: { setData: (type, value) => { transferred = { type, value }; }, effectAllowed: "" } });
  assert.deepEqual(transferred, { type: "application/x-orx-frame-node", value: "frame" });
  const canvas = h.render().find(node => node.props.onDrop);
  assert.ok(canvas, "画布容器应接受拖放");
  const data = { types: ["application/x-orx-frame-node"], getData: type => (type === "application/x-orx-frame-node" ? "frame" : ""), dropEffect: "none" };
  canvas.props.onDragOver({ dataTransfer: data, preventDefault() {} });
  assert.ok(h.render().some(node => typeof node.props.className === "string" && node.props.className.includes("border-dashed")), "拖拽悬停时画布应显示落点提示");
  // harness 无真实画布实例（screenToFlowPosition 不可用）：分组框中心回退对准原点，不因缺落点丢框。
  canvas.props.onDrop({ dataTransfer: data, preventDefault() {}, clientX: 0, clientY: 0 });
  assert.equal(h.draft().frames.length, 1);
  assert.deepEqual(h.draft().frames[0], { id: "stage-1", title: "阶段 1", x: -240, y: -180, width: 480, height: 360 });
  // 非节点库条目拖进画布不产生写入。
  canvas.props.onDrop({ dataTransfer: { types: ["text/plain"], getData: () => "" }, preventDefault() {}, clientX: 0, clientY: 0 });
  assert.equal(h.draft().frames.length, 1);
  assert.ok(!h.render().some(node => typeof node.props.className === "string" && node.props.className.includes("border-dashed")), "落放后提示应消失");
});

test("the pinned gates start without lines in the editor; only hand-drawn links show", () => {
  const editor = { fixedChain: "never" };
  const agent = customAgent("agent-solo", "Solo analyst");
  const withTask = model.addAgentTask(model.createBlankDraft(), agent);
  const placed = { ...withTask.positions, [G1]: { x: -200, y: -100 }, [G4]: { x: -200, y: 300 } };
  const placedGraph = graph.buildWorkflowGraph(withTask.tasks, placed, editor);
  assert.deepEqual(placedGraph.systemNodes.map(node => node.id), [G1, G4]);
  assert.deepEqual(placedGraph.systemNodes.find(node => node.id === G1).position, { x: -200, y: -100 });
  // 画布上的 G1/G4 默认不带线：约束线只画在运行视图。
  assert.deepEqual(placedGraph.edges, []);
  const links = [{ source: G1, target: "task-1" }, { source: "task-1", target: G4 }, { source: G1, target: "task-9" }];
  const linked = graph.buildWorkflowGraph(withTask.tasks, placed, { ...editor, systemLinks: links });
  assert.deepEqual(linked.edges.map(edge => [edge.source, edge.target]), [[G1, "task-1"], ["task-1", G4]]);
  assert.deepEqual(linked.edges[0].systemLink, links[0]);
  // 没保存坐标时 G1/G4 按默认位置渲染，手动连线照常画出：两个闸门始终算在画布上。
  const unplaced = graph.buildWorkflowGraph(withTask.tasks, withTask.positions, { ...editor, systemLinks: links });
  assert.deepEqual(unplaced.edges.map(edge => [edge.source, edge.target]), [[G1, "task-1"], ["task-1", G4]]);
  assert.ok(!linked.systemNodes.some(node => node.id === graph.systemNodeIds.output));
  // 运行视图不受手动连线影响：首尾逻辑节点不带自动连线，只剩研究结束 → 研究交付。
  const run = graph.buildWorkflowGraph(withTask.tasks, placed, { systemLinks: links });
  assert.deepEqual(run.edges.map(edge => [edge.source, edge.target]), [[G4, graph.systemNodeIds.output]]);
  assert.ok(run.edges.every(edge => edge.systemLink === undefined));
});

test("the pinned G1/G4 take hand-drawn lines in one direction only and keep them out of the plan", () => {
  const agent = customAgent("agent-solo", "Solo analyst");
  const draft = model.addAgentTask(model.createBlankDraft(), agent);
  const h = harness(draft, [agent]);
  // 固定的系统环节不可删但可连：G1 只能连出去，G4 只能连进来。
  assert.deepEqual(h.flow().nodes.filter(node => node.type === "system").map(node => [node.id, node.deletable, node.connectable, node.data.connect]), [[G1, false, true, "out"], [G4, false, true, "in"]]);
  h.flow().onConnect({ source: G1, target: "task-1" });
  let edge = h.flow().edges[0];
  assert.deepEqual(h.draft().systemLinks, [{ source: G1, target: "task-1" }]);
  assert.deepEqual(edge.systemLink, { source: G1, target: "task-1" });
  assert.equal(edge.dependency, undefined);
  assert.equal(edge.deletable, true);
  assert.equal(edge.reconnectable, true);
  // 这条线只表达画布上的先后：任务照旧没有前置。
  assert.deepEqual(h.draft().tasks[0].dependsOn, []);
  h.flow().onConnect({ source: "task-1", target: G4 });
  h.flow().onConnect({ source: "task-1", target: G4 });
  assert.equal(h.flow().edges.length, 2, "同一条线不重复登记");
  assert.equal(h.draft().systemLinks.length, 2);
  assert.equal(lineError(h), undefined);
});

test("lines to G1/G4 refuse the wrong direction and so do lines between checkpoints", () => {
  const agent = customAgent("agent-solo", "Solo analyst");
  const base = model.addAgentTask(model.createBlankDraft(), agent);
  const h = harness(base, [agent]);
  h.flow().onConnect({ source: "task-1", target: G1 });
  assert.match(lineError(h), /「研究开始」在流程最前面，只能从它连向任务/);
  h.flow().onConnect({ source: G4, target: "task-1" });
  assert.match(lineError(h), /「研究结束」在流程最后面，只能从任务连向它/);
  h.flow().onConnect({ source: G1, target: G4 });
  assert.match(lineError(h), /「研究开始」和「研究结束」之间要先放任务/);
  assert.equal(h.draft().systemLinks, undefined, "方向不对的线不登记");
  // 检查点不直接连 G4：从它连向 G4 会被当成「任务 → 研究结束」拒绝。
  const gated = { ...base, tasks: base.tasks.map((task) => ({ ...task, requiresApproval: true })) };
  const approval = harness(gated, [agent]);
  approval.flow().onConnect({ source: graph.approvalNodeId("task-1"), target: G4 });
  assert.match(lineError(approval), /只能从任务连向「研究结束」/);
  assert.equal(approval.draft().systemLinks, undefined);
});

test("checkpoints are wired automatically; manual checkpoint lines are rejected", () => {
  const agent = customAgent("agent-solo", "Solo analyst");
  let draft = model.addAgentTask(model.createBlankDraft(), agent);
  draft = model.addAgentTask(draft, customAgent("agent-second", "Second"));
  draft = { ...draft, tasks: draft.tasks.map((task) => task.id === "task-1" ? { ...task, requiresApproval: true } : task) };
  const h = harness(draft, [agent]);
  const gateId = graph.approvalNodeId("task-1");
  // 手动连检查点两个方向都被拒绝：它已经自动接在任务和下游之间。
  h.flow().onConnect({ source: "task-1", target: gateId });
  assert.match(lineError(h), /不用手动连线/);
  h.flow().onConnect({ source: gateId, target: "task-2" });
  assert.match(lineError(h), /不用手动连线/);
  assert.equal(h.draft().systemLinks, undefined);
  // 建好依赖后自动接线：任务→检查点（不可删）+ 检查点→下游（记真实依赖，可删），不重复画线。
  h.flow().onConnect({ source: "task-1", target: "task-2" });
  const gateIn = h.flow().edges.find((edge) => edge.target === gateId);
  const gateOut = h.flow().edges.find((edge) => edge.source === gateId);
  assert.equal(gateIn.deletable, false);
  assert.deepEqual(gateOut.dependency, { source: "task-1", target: "task-2" });
  assert.equal(h.flow().edges.length, 2);
  assert.equal(h.draft().tasks[1].dependsOn.length, 1);
});

test("a hand-drawn system line can be deleted from the keyboard or the context menu", () => {
  const agent = customAgent("agent-solo", "Solo analyst");
  const base = model.addAgentTask(model.createBlankDraft(), agent);
  const h = harness({ ...base, positions: { ...base.positions, [G1]: { x: 0, y: -200 }, [G4]: { x: 0, y: 400 } } }, [agent]);
  h.flow().onConnect({ source: G1, target: "task-1" });
  h.flow().onEdgesChange([{ type: "remove", id: h.flow().edges[0].id }]);
  assert.deepEqual(h.draft().systemLinks, []);
  assert.deepEqual(h.flow().edges, []);
  // 再连一条，右键菜单也给「删除连线」。
  h.flow().onConnect({ source: "task-1", target: G4 });
  h.flow().onEdgeContextMenu({ preventDefault() {}, clientX: 10, clientY: 10 }, h.flow().edges[0]);
  const menu = h.render().find(node => node.props["data-edge-menu"]);
  const item = elements(menu).find(node => node.type === "button");
  assert.equal(item.props.children.at(-1), "删除连线");
  item.props.onClick();
  assert.deepEqual(h.draft().systemLinks, []);
  // 检查点自动接进链路：入线随任务配置存在、不可删；出线记真实依赖，删掉即断开依赖。
  let gated = model.addAgentTask(base, customAgent("agent-second", "Second"));
  gated = { ...gated, tasks: gated.tasks.map((task) => task.id === "task-1" ? { ...task, requiresApproval: true } : task) };
  gated = model.connectWorkflowTasks(gated, "task-1", "task-2");
  const kept = harness(gated);
  const gateId = graph.approvalNodeId("task-1");
  const checkpointIn = kept.flow().edges.find((edge) => edge.target === gateId);
  const checkpointOut = kept.flow().edges.find((edge) => edge.source === gateId);
  assert.equal(checkpointIn.deletable, false);
  assert.equal(checkpointOut.deletable, true);
  kept.flow().onEdgesChange([{ type: "remove", id: checkpointOut.id }]);
  assert.deepEqual(kept.draft().tasks[1].dependsOn, []);
  assert.equal(kept.draft().systemLinks, undefined);
});

test("dragging a system line's endpoint re-registers it; removing a task clears its lines while the gates stay", () => {
  const agent = customAgent("agent-solo", "Solo analyst");
  let draft = model.addAgentTask(model.createBlankDraft(), agent);
  draft = model.addAgentTask(draft, customAgent("agent-second", "Second"));
  const h = harness(draft, [agent]);
  h.flow().onConnect({ source: G1, target: "task-1" });
  const before = h.flow().edges[0];
  h.flow().onReconnect(before, { source: G1, target: "task-2" });
  assert.deepEqual(h.draft().systemLinks, [{ source: G1, target: "task-2" }]);
  // 把线尾从 G1 改到任务：变成一条普通依赖线，原来的手动连线不再保留。
  h.flow().onReconnect(h.flow().edges[0], { source: "task-1", target: "task-2" });
  assert.deepEqual(h.draft().systemLinks, []);
  assert.deepEqual(h.draft().tasks[1].dependsOn, ["task-1"]);
  // 删掉连着线的任务，线一起清掉。
  h.flow().onConnect({ source: "task-1", target: G4 });
  h.flow().onNodesChange([{ type: "remove", id: "task-1" }]);
  assert.deepEqual(h.draft().systemLinks, []);
  // G1/G4 固定在画布上：键盘删除不产生写入，手动连线保留。
  h.flow().onConnect({ source: "task-2", target: G4 });
  const writesBefore = h.writes.length;
  h.flow().onNodesChange([{ type: "remove", id: G4 }]);
  assert.equal(h.writes.length, writesBefore);
  assert.deepEqual(h.draft().systemLinks, [{ source: "task-2", target: G4 }]);
});

test("the library has no gate entries; the old system-node drop is a no-op and the gates stay pinned", () => {
  const h = harness(model.createBlankDraft());
  const canvas = h.render().find(node => node.type === "div" && node.props.onDrop);
  // 旧的系统环节拖拽类型不再被接受：不产生写入。
  canvas.props.onDrop({
    preventDefault() {}, clientX: 300, clientY: 200,
    dataTransfer: { types: ["application/x-orx-system-node"], getData: (type) => type === "application/x-orx-system-node" ? graph.systemNodeIds.scope : "" },
  });
  assert.equal(h.writes.length, 0);
  // 两个确认环节固定在画布上，不可删除。
  const flow = h.flow();
  assert.deepEqual(flow.nodes.filter(node => node.type === "system").map(node => [node.id, node.deletable, typeof node.data.onDelete]), [[graph.systemNodeIds.scope, false, "undefined"], [graph.systemNodeIds.delivery, false, "undefined"]]);
});

/** 检索 → 智能体判断的分流 → 两条分支各接一位专家；选中分流节点后的属性面板。 */
function judgedHarness() {
  const reader = { id: "agent-reader", name: "Reader", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 };
  let draft = model.addAgentTask(model.createBlankDraft(), reader);
  draft.tasks[0].outputs = ["papers.md"];
  draft = model.addRouteTask(draft);
  const routeId = draft.tasks.at(-1).id;
  draft = model.connectWorkflowTasks(draft, "task-1", routeId);
  const agents = [reader];
  for (const role of ["deep", "widen"]) {
    const agent = { ...reader, id: `agent-${role}`, name: role };
    agents.push(agent);
    draft = model.addAgentTask(draft, agent);
    draft = model.connectWorkflowTasks(draft, routeId, draft.tasks.at(-1).id);
  }
  draft = { ...draft, tasks: draft.tasks.map((task) => task.id === routeId ? { ...task, brief: "材料够不够精读", route: { ...task.route, criteria: "看命中量" } } : task) };
  const h = harness(draft, agents);
  h.flow().onNodesChange([{ type: "select", id: routeId, selected: true }]);
  // 面板里「标签 + 控件」的标签结构：<label>文字控件</label>，控件是第二个孩子；
  // 带操作按钮的字段（判断标准）标题在输入框外面，输入框用 aria-label 标注。
  const control = (text) => {
    const tree = h.render();
    const label = tree.find((node) => node.type === "label" && Array.isArray(node.props.children) && node.props.children[0] === text);
    if (label) return label.props.children[1];
    const field = tree.find((node) => node.props["aria-label"] === text);
    assert.ok(field, `应渲染「${text}」`);
    return field;
  };
  const input = (name) => {
    const field = h.render().find((node) => node.type === "input" && node.props["aria-label"] === name);
    assert.ok(field, `应渲染「${name}」`);
    return field;
  };
  const button = (name) => {
    const found = h.render().find((node) => node.type === "Button" && (node.props["aria-label"] === name || node.props.children?.[1] === name));
    assert.ok(found, `应渲染「${name}」按钮`);
    return found;
  };
  /** 属性面板里按文字找的 AI 润色按钮：空闲时叫「AI 润色」，请求中叫「AI 正在润色…」。 */
  const polishButton = (label) => {
    const found = h.render().find((node) => node.type === "Button" && textOf(node).includes(label));
    assert.ok(found, `应渲染「${label}」按钮`);
    return found;
  };
  return { h, routeId, control, input, button, polishButton, polish: h.polish, route: () => h.draft().tasks.find((task) => task.id === routeId) };
}

test("the agent-judged route inspector edits criteria, reading list and fallback", () => {
  const { h, control, route } = judgedHarness();
  assert.equal(route().route.on, "agent");
  // 判断标准原样写入分流定义。
  const criteria = control("判断标准");
  assert.equal(criteria.props.value, "看命中量");
  criteria.props.onChange({ target: { value: "命中量不少于 10 篇" } });
  assert.equal(route().route.criteria, "命中量不少于 10 篇");
  // 判断时要看：第一次连线时默认全选（专门的用例在后面）。
  assert.deepEqual(route().inputs, ["papers.md"]);
  // 判断不了时怎么办：留空 = 停下来等我，否则直接继续所选下游任务。
  const children = h.draft().tasks.filter((task) => task.dependsOn.includes(route().id)).map((task) => task.id);
  const fallback = control("判断不了时怎么办");
  assert.deepEqual(fallback.props.children.flat().map((option) => option.props.value), ["", ...children]);
  assert.equal(fallback.props.value, "");
  fallback.props.onChange({ target: { value: children[1] } });
  assert.equal(route().route.defaultBranch, children[1]);
  control("判断不了时怎么办").props.onChange({ target: { value: "" } });
  assert.equal(route().route.defaultBranch, undefined);
});

test("the judge's reading list defaults to every prerequisite output and can be trimmed", () => {
  const { h, route } = judgedHarness();
  // 产物勾选行收在 OutputCheckRow 组件里：断言行组件的选中态与切换回调。
  const row = () => h.render().find((node) => typeof node.type === "function" && node.type.name === "OutputCheckRow");
  assert.ok(row(), "应渲染产物勾选行");
  assert.equal(row().props.checked, true);
  row().props.onToggle(false);
  assert.deepEqual(route().inputs, []);
  h.render().find((node) => typeof node.type === "function" && node.type.name === "OutputCheckRow").props.onToggle(true);
  assert.deepEqual(route().inputs, ["papers.md"]);
});

test("the route inspector has no judgement mode, no branch editors and folds the secondary settings away by default", () => {
  const { h } = judgedHarness();
  const text = JSON.stringify(h.render());
  // 判断方式不再是面板里的选项：分流统一由流程管控智能体判断；分支不再单列，选项就是连出去的线。
  assert.ok(!text.includes("判断方式") && !text.includes("固定规则") && !text.includes("读取哪个结论"));
  assert.ok(!text.includes("分支走向") && !text.includes("加一条分支") && !text.includes("删除分支"));
  assert.ok(text.includes("判断标准") && text.includes("AI 润色"));
  const details = h.render().find((node) => node.type === "details");
  assert.ok(details, "次要设置应收进折叠区");
  assert.equal(details.props.open, undefined, "默认收起");
  const folded = JSON.stringify(elements(details).map((node) => node.props.children ?? ""));
  assert.ok(folded.includes("判断时要看") && folded.includes("判断不了时怎么办"));
});

test("AI polish sends the route's context, fills the criteria in place and reports a failure without touching it", async () => {
  const { h, route, polish, polishButton, control } = judgedHarness();
  assert.equal(typeof polishButton("AI 润色").props.onClick, "function");
  polish.handler = async () => "命中量不少于 10 篇走「task-3」；否则走「task-4」";
  polishButton("AI 润色").props.onClick();
  // 请求期间按钮显示进行中，输入框和按钮一起锁住，免得结果盖住刚敲的字。
  assert.equal(polishButton("AI 正在润色…").props.disabled, true);
  assert.equal(control("判断标准").props.disabled, true);
  await settle();
  assert.equal(route().route.criteria, "命中量不少于 10 篇走「task-3」；否则走「task-4」");
  assert.equal(polishButton("AI 润色").props.disabled, false);
  assert.equal(control("判断标准").props.disabled, false);
  // 请求带上界面语言、分流名、现有标准、下游选项和直接前置任务，模型据此润色或起草。
  assert.deepEqual(polish.calls, [{
    locale: "zh-CN",
    name: "材料够不够精读",
    criteria: "看命中量",
    options: [{ id: "task-3", name: "deep" }, { id: "task-4", name: "widen" }],
    upstream: [{ name: "Reader", brief: "请完成“Reader”承担的科研任务，并记录使用的方法、证据和限制。", outputs: ["papers.md"] }],
  }]);
  // 失败：原位给出原因，判断标准保持原样。
  polish.handler = async () => { throw new Error("没有可用的对话引擎；请先在对话设置里登录一个引擎"); };
  polishButton("AI 润色").props.onClick();
  await settle();
  assert.equal(route().route.criteria, "命中量不少于 10 篇走「task-3」；否则走「task-4」");
  assert.ok(h.render().some((node) => node.props.role === "alert" && node.props.children === "没有可用的对话引擎；请先在对话设置里登录一个引擎"));
  assert.equal(polishButton("AI 润色").props.disabled, false);
});

test("a polish result lands on the route that asked, and nowhere once that route is gone", async () => {
  const { h, route, routeId, polish, polishButton } = judgedHarness();
  let resolve;
  polish.handler = () => new Promise((done) => { resolve = done; });
  polishButton("AI 润色").props.onClick();
  // 等待期间选中了别的节点：结果仍然写回发起润色的那个分流。
  h.flow().onNodesChange([{ type: "select", id: "task-1", selected: true }]);
  h.render();
  resolve("新标准");
  await settle();
  assert.equal(route().route.criteria, "新标准");
  // 等待期间分流被删掉：不写回，也不触发自动保存。
  polish.handler = () => new Promise((done) => { resolve = done; });
  h.flow().onNodesChange([{ type: "select", id: routeId, selected: true }]);
  polishButton("AI 润色").props.onClick();
  const writesBefore = h.writes.length;
  h.flow().onNodesChange([{ type: "remove", id: routeId }]);
  const writesAfterDelete = h.writes.length;
  // 重新渲染取最新闭包，模拟真实应用里删除先落屏、网络响应后到的事件间隔。
  h.render();
  resolve("给一个不存在的分流");
  await settle();
  assert.equal(h.writes.length, writesAfterDelete);
  assert.equal(writesAfterDelete, writesBefore + 1, "删节点本身只写一次");
  assert.equal(h.draft().tasks.some((task) => task.id === routeId), false);
});

test("the node library and the agent card use the research team's expert avatars instead of a grip icon", () => {
  assert.ok(!source.includes("GripVertical"), "节点库不再用六点抓取图标");
  const builtIn = { id: "as-research-planner", name: "研究规划专家", description: "", prompt: "", version: 1, builtIn: true, createdAt: 1, updatedAt: 1 };
  const custom = customAgent("agent-solo", "Solo analyst");
  let draft = model.addAgentTask(model.createBlankDraft(), builtIn);
  draft = model.addAgentTask(draft, custom);
  const h = harness(draft, [builtIn, custom]);
  const rows = (name) => elements(h.render().find((node) => node.props.draggable && JSON.stringify(node.props.children).includes(name)));
  // 内置专家用专家团面板里的头像；自定义专家按 id 从头像池里稳定分一张。
  assert.equal(rows("研究规划专家").find((node) => node.type === "img").props.src, "/research-experts/as-research-planner.png");
  const soloAvatar = agentAvatar.agentAvatarSrc("agent-solo");
  assert.ok(soloAvatar && soloAvatar.startsWith("/research-experts/"), "自定义专家应有池内头像");
  assert.equal(rows("Solo analyst").find((node) => node.type === "img").props.src, soloAvatar);
  assert.equal(h.flow().nodes.find((node) => node.id === "task-1").data.avatar, "/research-experts/as-research-planner.png");
  assert.equal(h.flow().nodes.find((node) => node.id === "task-2").data.avatar, soloAvatar);
});

test("the route card states the judge and criteria; edges carry no branch labels", () => {
  const { h, routeId } = judgedHarness();
  const card = h.flow().nodes.find((node) => node.id === routeId);
  assert.equal(card.data.agent, true);
  assert.equal(card.data.branches, undefined);
  assert.match(card.data.condition, /流程管控智能体按标准判断：看命中量/);
  const edges = h.flow().edges.filter((edge) => edge.source === routeId);
  assert.deepEqual(edges.map((edge) => edge.label), [undefined, undefined]);
  // 连线统一实线、不带标签：选项就是连线指向的任务本身。
  assert.equal(edges[0].style, undefined);
  assert.equal(edges[1].style, undefined);
});

test("a fresh canvas fits the whole flow into view but never shrinks nodes below a readable size", () => {
  // 实机暴露的问题：8 节点流程打开时 fitView 把节点缩到 0.2 倍（约 52px 宽），字看不清。
  const fresh = harness({ ...model.createBlankDraft(), viewport: null });
  const fit = fresh.flow();
  assert.equal(fit.fitView, true);
  assert.equal(fit.fitViewOptions.minZoom, 0.55);
  // 自动适配有下限，但用户手动缩放的范围不变：仍能自己缩小看全貌。
  assert.equal(fit.minZoom, 0.2);
  assert.equal(fit.maxZoom, 1.5);
  // 已保存过视口的草稿不再自动适配，沿用用户上次的位置和缩放。
  const saved = harness({ ...model.createBlankDraft(), viewport: { x: 40, y: -60, zoom: 0.9 } });
  const resumed = saved.flow();
  assert.equal(resumed.fitView, false);
  assert.deepEqual(resumed.defaultViewport, { x: 40, y: -60, zoom: 0.9 });
});

test("validation issues light up the offending node card and edge with counts and reasons", () => {
  // 冗余连线：search-strategy → paper-evidence 多余（已经由 literature-discovery 可达）。
  const draft = model.createLiteratureDraft();
  const evidence = draft.tasks.find((task) => task.id === "paper-evidence");
  evidence.dependsOn = [...evidence.dependsOn, "search-strategy"];
  // 专家名册配齐，避免「专家已经不在了」盖住要验证的连线问题。
  const agents = draft.tasks.map((task) => customAgent(task.role, task.role));
  const issues = model.validateWorkflowDraft(draft, agents);
  const h = harness(draft, agents, { issues });
  const flow = h.flow();
  // 持线任务标上问题数与原因；无问题的任务不挂 errors。
  const marked = flow.nodes.find((node) => node.id === "paper-evidence");
  assert.equal(marked.data.errors.count, 1);
  assert.match(marked.data.errors.messages[0], /连线是多余的/);
  assert.equal(flow.nodes.find((node) => node.id === "search-strategy").data.errors, undefined);
  // 冗余那条线标上问题数；其他依赖线不受影响。
  const edge = flow.edges.find((candidate) => candidate.dependency?.source === "search-strategy" && candidate.dependency?.target === "paper-evidence");
  assert.equal(edge.data.errors.count, 1);
  const clean = flow.edges.find((candidate) => candidate.dependency?.source === "search-strategy" && candidate.dependency?.target === "literature-discovery");
  assert.equal(clean.data.errors, undefined);
});
