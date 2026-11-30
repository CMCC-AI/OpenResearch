import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as overview from "../src/workflow/overview.ts";
import * as research from "../src/research.ts";
import * as graph from "../src/workflow/graph.ts";
import * as canvasText from "../src/workflow/canvasText.ts";

const require = createRequire(import.meta.url);
const compile = (file) => ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const load = (file, mocks) => {
  const exported = {};
  new Function("require", "exports", compile(file))((id) => (id in mocks ? mocks[id] : require(id)), exported);
  return exported;
};
const count = (markup, needle) => markup.split(needle).length - 1;

// 一份带确认点、分流、跳过分支、人工任务和实验节点的小流程，状态覆盖执行中与已跳过。
const fixture = () => {
  const agent = (id, name) => ({ id, name, version: 1, prompt: "" });
  const task = (id, extra) => ({ id, role: "expert", brief: `简报 ${id}`, dependsOn: [], outputs: [`${id}.md`], state: "pending", sessionId: null, summary: null, artifacts: [], runIds: [], ...extra });
  const tasks = [
    task("search", { brief: "制定检索策略", requiresApproval: true, state: "completed", agent: agent("strategist", "文献策略师") }),
    task("route", { kind: "route", role: "router", brief: "是否达标", dependsOn: ["search"], state: "completed", route: { on: "agent", criteria: "证据的方法和样本都达标", branches: [{ id: "yes", label: "达标" }, { id: "no", label: "不达标" }] } }),
    task("yes", { dependsOn: ["route"], routeBranch: "yes", state: "running", agent: agent("writer", "证据写作专家") }),
    task("no", { dependsOn: ["route"], routeBranch: "no", state: "skipped" }),
    task("human", { kind: "human", role: "human", brief: "补充样本信息", dependsOn: ["yes"], state: "pending" }),
    task("exp", { kind: "experiment", role: "experiment", brief: "运行统计检验", dependsOn: ["human"], state: "pending" }),
  ];
  const scope = JSON.stringify({ taskId: "search", summary: null, artifacts: [] });
  const study = { id: "study", projectId: "project", sessionId: "session", mode: "literature", objective: "研究目标", status: "active", plans: [{ version: 3, summary: "计划", workflowSource: { id: "wf", name: "数据流程", updatedAt: 0 }, tasks }], decisions: [
      { id: "d0", version: 3, gate: "G1", scope: "{}", scopeHash: "hash", status: "approved", reason: null },
      { id: "d1", version: 3, gate: "G5:search", scope, scopeHash: "hash", status: "approved", reason: null },
    ], claims: [] };
  // 画布上把「不达标」分支排在「达标」分支前面：同一层的先后沿用画布顺序，而不是计划里的声明顺序。
  const draft = { name: "数据流程", objective: "", summary: "", workflow: "custom", frames: [], positions: { search: { x: 0, y: 0 }, route: { x: 300, y: 0 }, no: { x: 600, y: 0 }, yes: { x: 600, y: 300 }, human: { x: 900, y: 0 }, exp: { x: 1200, y: 0 } }, tasks: tasks.map(({ state, sessionId, summary, artifacts, runIds, agent: _agent, ...rest }) => rest) };
  const agents = [agent("strategist", "文献策略师"), agent("writer", "证据写作专家")];
  return { study, draft, agents, tasks };
};

test("the overview renders one readable card per node and wires that end on the target's top edge", () => {
  const { WorkflowOverview } = load("../src/workflow/WorkflowOverview.tsx", { "./overview": overview, "./WorkflowOverview.css": {} });
  const { items, links } = (() => {
    const items = [{ id: "a" }, { id: "p", pill: true }, { id: "b" }, { id: "c" }, { id: "d" }, { id: "e" }];
    const links = [{ source: "a", target: "p" }, { source: "p", target: "b" }, { source: "p", target: "c" }, { source: "b", target: "d", label: "成立" }, { source: "c", target: "d", label: "不成立" }, { source: "b", target: "e" }];
    return { items, links };
  })();
  const nodes = [
    { id: "a", kind: "agent", title: "文献策略师", hint: "制定检索策略", state: "completed" },
    { id: "p", kind: "approval", title: "人工确认", state: "blocked", detail: "任务后人工确认 · 等待你确认" },
    { id: "b", kind: "route", title: "是否达标", state: "completed" },
    { id: "c", kind: "human", title: "补充信息", state: "optional" },
    { id: "d", kind: "experiment", title: "运行统计", state: "running" },
    { id: "e", kind: "output", title: "研究交付", state: "waiting" },
  ];
  const edges = links.map((link, index) => ({ ...link, dashed: index % 2 === 0, active: index === 2, animated: index === 4, muted: index === 4 }));
  const markup = renderToStaticMarkup(React.createElement(WorkflowOverview, { nodes, edges, selected: "a", currentIds: ["d"], onSelect() {} }));
  // 每个节点是一枚可以点选的按钮，带完整说明；状态只落在小圆点和边框上。
  assert.equal(count(markup, "data-overview-node="), nodes.length);
  assert.equal(count(markup, "<button"), nodes.length);
  assert.equal(count(markup, 'type="button"'), nodes.length);
  assert.equal(count(markup, 'aria-pressed="true"'), 1, "只有选中的节点带选中态");
  assert.match(markup, /aria-label="任务后人工确认 · 等待你确认"/);
  assert.match(markup, /aria-label="文献策略师 · 制定检索策略"/, "没有单独说明时用标题加说明");
  assert.match(markup, /role="group" aria-label="工作流总览"/);
  assert.match(markup, /lucide-split/, "分流节点用分流图标");
  assert.match(markup, /lucide-package-check/, "研究交付用交付图标");
  assert.match(markup, /lucide-shield-check[\s\S]*人工确认/, "人工确认画成细条");
  const card = (id) => markup.slice(markup.lastIndexOf("<button", markup.indexOf(`data-overview-node="${id}"`)), markup.indexOf("</button>", markup.indexOf(`data-overview-node="${id}"`)));
  assert.match(card("d"), /border-primary[\s\S]*animate-pulse/, "执行中的节点描主色边、圆点呼吸");
  assert.match(card("p"), /border-accent-amber/);
  assert.match(card("c"), /opacity-60[\s\S]*line-through/, "已跳过的节点变淡并划掉");
  assert.match(card("e"), /border-border/);
  // 连线：每条依赖一段带箭头的路径，跨行依赖另有一条共用竖线；箭头标记只挂在依赖自己的那段上。
  const expected = routeCount(items, links);
  // 图标自己也有 <path>，只数带描边色的连线。
  assert.equal((markup.match(/<path [^>]*class="stroke-(?:primary|border)/g) ?? []).length, expected.wires);
  assert.equal((markup.match(/class="fill-(?:primary|border)"/g) ?? []).length, 2, "两种颜色的箭头各一个标记");
  assert.equal((markup.match(/marker-?[Ee]nd=/g) ?? []).length, links.length);
  assert.equal((markup.match(/stroke-?[Dd]asharray="5 4"/g) ?? []).length, edges.filter((edge) => edge.dashed && !edge.animated).length, "虚线约束线保持虚线");
  assert.equal(count(markup, "workflow-overview-flow"), edges.filter((edge) => edge.animated).length);
  assert.match(markup, /<text[\s\S]*?>成立<\/text>/);
  assert.match(markup, /fill-subtext"[\s\S]*?>不成立</, "不是首选的分支用次要颜色");
});

function routeCount(items, links) {
  const layout = overview.layoutOverview(items, links, { width: 360, height: 600 });
  const routes = overview.routeOverview(layout, links);
  return { wires: routes.edges.length + routes.trunks.length };
}

test("the pane hands the overview the plan's nodes and links with runtime state, and no longer shrinks an editing canvas into the sidebar", () => {
  const { study, draft, agents } = fixture();
  const seen = [];
  const data = { researchStudy: { study, runs: [] }, workflowDraft: draft, workflowAgents: agents };
  const { WorkflowPane } = load("../src/workflow/WorkflowPane.tsx", {
    "@tanstack/react-query": { useQuery: (options) => ({ data: data[options.queryKey[0]], isSuccess: true, isPending: false }) },
    "../api": { getResearchStudy() {}, getWorkflow() {}, listWorkflowAgents() {} },
    "../queries/client": { workspaceKey: (...parts) => parts },
    "../appBasePath": { appHref: (path) => path },
    "../research": research, "./graph": graph, "./canvasText": canvasText,
    "../components/ui": { Button: ({ variant: _variant, size: _size, active: _active, ...props }) => React.createElement("button", { type: "button", ...props }) },
    "../components/ResearchWorkflow": { TaskDetails: () => null },
    "./WorkflowOverview": { WorkflowOverview: (props) => { seen.push(props); return null; } },
    "../components/ResearchTeamDag.css": {},
  });
  const markup = renderToStaticMarkup(React.createElement(WorkflowPane, { sessionId: "session", onOpenStudio() {} }));
  assert.equal(seen.length, 1);
  const [props] = seen;
  const node = (id) => props.nodes.find((entry) => entry.id === id);
  const edge = (source, target) => props.edges.find((entry) => entry.source === source && entry.target === target);
  const { scope, delivery, output } = graph.systemNodeIds;
  assert.deepEqual(props.nodes.map((entry) => entry.id), [scope, "search", graph.approvalNodeId("search"), "route", "no", "yes", "human", "exp", delivery, output], "确认点紧跟任务，收尾节点排在最后，同层沿用画布顺序");
  assert.equal(node(scope).kind, "approval");
  assert.equal(node(scope).pill, false);
  assert.equal(node(graph.approvalNodeId("search")).pill, true);
  assert.equal(node(graph.approvalNodeId("search")).title, "人工确认");
  assert.equal(node(graph.approvalNodeId("search")).state, "completed", "已批准的确认点跟着完成");
  assert.deepEqual([node("search").kind, node("search").title, node("search").hint, node("search").state], ["agent", "文献策略师", "制定检索策略", "completed"]);
  assert.deepEqual([node("route").kind, node("route").title, node("route").hint], ["route", "是否达标", "达标 / 不达标"]);
  assert.match(node("route").detail, /证据的方法和样本都达标/, "分流详情带上草稿里的判断标准");
  assert.deepEqual([node("human").hint, node("exp").hint], ["等你提交后继续", "你确认后自动开跑"]);
  assert.equal(node("no").state, "optional");
  assert.equal(node("yes").state, "running");
  assert.equal(node(output).kind, "output");
  assert.ok(props.nodes.every((entry) => typeof entry.title === "string" && entry.title.length > 0), "每个节点都有标题");
  // 5 条任务依赖，加上研究范围确认 → 首个任务、任务 → 确认点、两个叶子 → 交付确认、交付确认 → 研究交付。
  assert.equal(props.edges.length, 10);
  assert.deepEqual([edge(scope, "search").dashed, edge("search", graph.approvalNodeId("search")).dashed, edge(graph.approvalNodeId("search"), "route").dashed, edge("exp", delivery).dashed, edge(delivery, output).dashed], [true, true, false, true, true]);
  assert.deepEqual(edge("route", "yes"), { source: "route", target: "yes", label: "达标", dashed: false, active: true, animated: true, muted: false });
  assert.equal(edge("route", "no").muted, true);
  assert.equal(edge("route", "no").active, false, "没走的分支不点亮");
  assert.equal(edge(graph.approvalNodeId("search"), "route").active, true, "走过的线保持点亮");
  assert.deepEqual(props.currentIds, ["yes"]);
  assert.equal(props.selected, null);
  assert.equal(props.freezeHeight, false);
  assert.equal(typeof props.onSelect, "function");
  assert.doesNotMatch(compile("../src/workflow/WorkflowPane.tsx"), /@xyflow\/react/, "侧栏不再整体缩放编辑画布");
  assert.match(markup, /定位当前/, "定位当前的入口保留在进度行");
  assert.match(markup, /工作流 · 数据流程/);
});

test("without a saved draft the pane still lists the plan's nodes in plan order and says the workflow is gone", () => {
  const { study, agents } = fixture();
  const seen = [];
  const { WorkflowPane } = load("../src/workflow/WorkflowPane.tsx", {
    "@tanstack/react-query": { useQuery: (options) => ({ data: options.queryKey[0] === "researchStudy" ? { study, runs: [] } : options.queryKey[0] === "workflowAgents" ? agents : undefined, isSuccess: true, isPending: false }) },
    "../api": {}, "../queries/client": { workspaceKey: (...parts) => parts }, "../appBasePath": { appHref: (path) => path },
    "../research": research, "./graph": graph, "./canvasText": canvasText,
    "../components/ui": { Button: ({ variant: _variant, size: _size, active: _active, ...props }) => React.createElement("button", { type: "button", ...props }) },
    "../components/ResearchWorkflow": { TaskDetails: () => null },
    "./WorkflowOverview": { WorkflowOverview: (props) => { seen.push(props); return null; } },
    "../components/ResearchTeamDag.css": {},
  });
  const markup = renderToStaticMarkup(React.createElement(WorkflowPane, { sessionId: "session", onOpenStudio() {} }));
  assert.match(markup, /原工作流已被删除/);
  assert.deepEqual(seen[0].nodes.filter((entry) => !entry.id.startsWith(":system:")).map((entry) => entry.id), ["search", "route", "yes", "no", "human", "exp"], "没有画布坐标时同一层按计划顺序排");
  assert.equal(seen[0].nodes.find((entry) => entry.id === "yes").title, "证据写作专家");
});

test("the trunk stays solid and the flow animation only runs on wires that end at the running node", () => {
  const { WorkflowOverview } = load("../src/workflow/WorkflowOverview.tsx", { "./overview": overview, "./WorkflowOverview.css": {} });
  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const links = [{ source: "a", target: "b" }, { source: "a", target: "c" }, { source: "b", target: "c" }];
  const nodes = [
    { id: "a", kind: "agent", title: "上游", state: "completed" },
    { id: "b", kind: "agent", title: "旁支", state: "completed" },
    { id: "c", kind: "agent", title: "在走", state: "running" },
  ];
  const edges = [
    { source: "a", target: "b", dashed: false, active: true, animated: false },
    { source: "a", target: "c", dashed: false, active: true, animated: true },
    { source: "b", target: "c", dashed: false, active: true, animated: true },
  ];
  const markup = renderToStaticMarkup(React.createElement(WorkflowOverview, { nodes, edges, selected: null, currentIds: ["c"], onSelect() {} }));
  const routes = (() => {
    const layout = overview.layoutOverview(items, links, { width: 360, height: 600 });
    return overview.routeOverview(layout, links);
  })();
  assert.equal(routes.trunks.length, 1, "样本里有一条跨行干线");
  // 干线只是点亮；流动虚线只出现在终于在走节点的那几段，数出来正好是动画边的条数。
  assert.equal(count(markup, "workflow-overview-flow"), edges.filter((edge) => edge.animated).length);
  assert.equal(count(markup, 'class="stroke-primary "'), 2, "干线与直连线照旧点亮为实线");
});
