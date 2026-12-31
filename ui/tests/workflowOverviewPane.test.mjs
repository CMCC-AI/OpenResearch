import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { zhMessages } from "./paraglideMock.mjs";
import { overwriteGetLocale } from "../src/paraglide/runtime.js";
overwriteGetLocale(() => "zh-CN");
import * as overview from "../src/workflow/overview.ts";
import * as research from "../src/research.ts";
import * as graph from "../src/workflow/graph.ts";
import * as canvasText from "../src/workflow/canvasText.ts";
import * as taskTiming from "../src/taskTiming.ts";
import * as useNowModule from "../src/useNow.ts";

const require = createRequire(import.meta.url);
const compile = (file) => ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const load = (file, mocks) => {
  const exported = {};
  new Function("require", "exports", compile(file))((id) => (id in mocks ? mocks[id] : id === "../paraglide/messages.js" ? { m: zhMessages } : require(id)), exported);
  return exported;
};
const count = (markup, needle) => markup.split(needle).length - 1;

// 一份带确认点、分流、跳过分支、人工任务和实验节点的小流程，状态覆盖执行中与已跳过。
const fixture = () => {
  const agent = (id, name) => ({ id, name, version: 1, prompt: "" });
  const task = (id, extra) => ({ id, role: "expert", brief: `简报 ${id}`, dependsOn: [], outputs: [`${id}.md`], state: "pending", sessionId: null, summary: null, artifacts: [], runIds: [], ...extra });
  const tasks = [
    task("search", { brief: "制定检索策略", requiresApproval: true, state: "completed", agent: agent("strategist", "文献策略师") }),
    task("route", { kind: "route", role: "router", brief: "是否达标", dependsOn: ["search"], state: "completed", route: { on: "agent", criteria: "证据的方法和样本都达标" } }),
    task("yes", { dependsOn: ["route"], state: "running", agent: agent("writer", "证据写作专家") }),
    task("no", { dependsOn: ["route"], state: "skipped" }),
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
  const { WorkflowOverview } = load("../src/workflow/WorkflowOverview.tsx", { "./overview": overview, "./overviewElk": { layoutOverviewElk() {} }, "./WorkflowOverview.css": {} });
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
  const edges = links.map((link, index) => ({ ...link, active: index === 2, animated: index === 4, muted: index === 4 }));
  const markup = renderToStaticMarkup(React.createElement(WorkflowOverview, { nodes, edges, selected: "a", currentIds: ["d"], onSelect() {} }));
  // 每个节点是一枚可以点选的按钮，带完整说明；状态只落在小圆点和边框上。
  assert.equal(count(markup, "data-overview-node="), nodes.length);
  assert.equal(count(markup, "<button"), nodes.length);
  assert.equal(count(markup, 'type="button"'), nodes.length);
  assert.equal(count(markup, 'aria-pressed="true"'), 1, "只有选中的节点带选中态");
  assert.match(markup, /aria-label="任务后人工确认 · 等待你确认"/);
  assert.match(markup, /aria-label="文献策略师 · 制定检索策略"/, "没有单独说明时用标题加说明");
  assert.match(markup, /role="group" aria-label="工作流总览"/);
  assert.match(markup, /lucide-diamond/, "分流节点用流程图菱形图标");
  assert.match(markup, /lucide-package-check/, "研究交付用交付图标");
  assert.match(markup, /lucide-shield-check[\s\S]*人工确认/, "人工确认画成细条");
  const card = (id) => markup.slice(markup.lastIndexOf("<button", markup.indexOf(`data-overview-node="${id}"`)), markup.indexOf("</button>", markup.indexOf(`data-overview-node="${id}"`)));
  assert.match(card("d"), /border-primary[\s\S]*animate-pulse/, "执行中的节点描主色边、圆点呼吸");
  assert.match(card("p"), /border-accent-amber/);
  assert.match(card("c"), /opacity-60[\s\S]*line-through/, "已跳过的节点变淡并划掉");
  assert.match(card("e"), /border-border/);
  // 连线：每条依赖都是一段从上游到目标的完整路径，并且只有一个终点箭头。
  const expected = routeCount(items, links);
  // 图标自己也有 <path>，只数带描边色的连线。
  assert.equal((markup.match(/<path [^>]*class="stroke-(?:primary|border)/g) ?? []).length, expected.wires);
  assert.equal((markup.match(/class="fill-(?:primary|border|accent-amber)"/g) ?? []).length, 3, "普通、点亮和循环连线各一个箭头标记");
  assert.equal((markup.match(/marker-?[Ee]nd=/g) ?? []).length, links.length);
  assert.equal((markup.match(/stroke-?[Dd]asharray="5 4"/g) ?? []).length, 0, "静态连线统一实线，不再区分任务与系统环节");
  assert.equal(count(markup, "workflow-overview-flow"), edges.filter((edge) => edge.animated).length);
  assert.match(markup, /<text[\s\S]*?>成立<\/text>/);
  assert.match(markup, /fill-subtext"[\s\S]*?>不成立</, "不是首选的分支用次要颜色");
});

function routeCount(items, links) {
  const layout = overview.layoutOverview(items, links, { width: 360, height: 600 });
  const routes = overview.routeOverview(layout, links);
  return { wires: routes.edges.length };
}

test("the pane hands the overview the plan's nodes and links with runtime state, and no longer shrinks an editing canvas into the sidebar", () => {
  const { study, draft, agents, tasks } = fixture();
  const seen = [];
  const data = { researchStudy: { study, runs: [] }, workflowDraft: draft, workflowAgents: agents };
  const { WorkflowPane } = load("../src/workflow/WorkflowPane.tsx", {
    "@tanstack/react-query": { useQuery: (options) => ({ data: data[options.queryKey[0]], isSuccess: true, isPending: false }) },
    "../api": { getResearchStudy() {}, getWorkflow() {}, listWorkflowAgents() {}, interruptChat() {} },
    "../queries/client": { workspaceKey: (...parts) => parts },
    "../appBasePath": { appHref: (path) => path },
    "../research": research, "./graph": graph, "./canvasText": canvasText,
    "../taskTiming": taskTiming, "../useNow": useNowModule,
    "../components/ui": { Button: ({ variant: _variant, size: _size, active: _active, ...props }) => React.createElement("button", { type: "button", ...props }) },
    "../components/ResearchWorkflow": { TaskDetails: () => null },
    "../components/ResearchWorkflowParts": { TaskDetails: () => null },
    "../components/ReadOnlyWorkspace": { useReadOnlyWorkspace: () => null },
    "../components/ResearchPanel": { ResearchPanel: ({ placement }) => React.createElement("div", { "data-pane-records": placement }) },
    "../components/ErrorState": { ErrorState: "ErrorState" },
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
  assert.equal(node(scope).kind, "start");
  assert.equal(node(scope).pill, false);
  assert.equal(node(graph.approvalNodeId("search")).pill, true);
  assert.equal(node(graph.approvalNodeId("search")).title, "人工确认");
  assert.equal(node(graph.approvalNodeId("search")).state, "completed", "已批准的确认点跟着完成");
  assert.deepEqual([node("search").kind, node("search").title, node("search").hint, node("search").state], ["agent", "文献策略师", "制定检索策略", "completed"]);
  assert.deepEqual([node("route").kind, node("route").title, node("route").hint], ["route", "是否达标", "选项 · 简报 yes / 简报 no"]);
  assert.match(node("route").detail, /证据的方法和样本都达标/, "分流详情带上草稿里的判断标准");
  assert.deepEqual([node("human").hint, node("exp").hint], ["等你提交后继续", "你确认后自动开跑"]);
  assert.equal(node("no").state, "optional");
  assert.equal(node("yes").state, "running");
  assert.equal(node(output).kind, "output");
  assert.ok(props.nodes.every((entry) => typeof entry.title === "string" && entry.title.length > 0), "每个节点都有标题");
  // 5 条任务依赖（search 的出线经过确认点），加上任务 → 确认点、研究结束 → 研究交付；
  // 首尾逻辑节点不进底层图，但缩略图另补 G1 → 起点任务、叶子任务 → G4（fixture 有 2 个叶子）。
  assert.equal(props.edges.length, 10);
  assert.ok(edge(scope, "search"), "缩略图把研究开始接到起点任务");
  assert.ok(edge("no", delivery) && edge("exp", delivery), "缩略图把每个叶子任务接到研究结束");
  const runGraph = graph.buildWorkflowGraph(tasks, draft.positions, { fixedChain: "always" });
  assert.equal(runGraph.edges.length, 7, "首尾连线只用于缩略图，不改变底层图结构");
  assert.ok(!runGraph.edges.some((entry) => entry.source === scope || entry.target === delivery), "底层图仍不把 G1/G4 接进任务链");
  assert.ok(props.edges.every((entry) => !("dashed" in entry)), "缩略图不再给系统环节附加虚线语义");
  assert.deepEqual(edge("route", "yes"), { source: "route", target: "yes", active: true, animated: true });
  assert.equal(edge("route", "no").active, false, "没选中的任务不点亮");
  assert.equal(edge("route", "no").animated, false);
  assert.equal(edge(graph.approvalNodeId("search"), "route").active, true, "走过的线保持点亮");
  assert.deepEqual(props.currentIds, ["yes"]);
  assert.equal(props.selected, null);
  assert.equal(props.freezeHeight, false);
  assert.equal(typeof props.onSelect, "function");
  assert.doesNotMatch(compile("../src/workflow/WorkflowPane.tsx"), /@xyflow\/react/, "侧栏不再整体缩放编辑画布");
  assert.match(markup, /定位当前/, "定位当前的入口保留在进度行");
  assert.match(markup, /工作流 · 数据流程/);
  assert.match(markup, /aria-label="连线图例"[\s\S]*执行方向[\s\S]*条件分支[\s\S]*循环返回/);
  // 主对话按群聊时间线展示后，确认记录收在页签底部：没选节点时也露出来。
  assert.match(markup, /data-pane-records="records"/);
  assert.match(markup, /<section class="[^"]*" aria-label="节点详情">/, "有确认记录时底部区域不收起");
});

test("without a saved draft the pane still lists the plan's nodes in plan order and says the workflow is gone", () => {
  const { study, agents } = fixture();
  const seen = [];
  const { WorkflowPane } = load("../src/workflow/WorkflowPane.tsx", {
    "@tanstack/react-query": { useQuery: (options) => ({ data: options.queryKey[0] === "researchStudy" ? { study, runs: [] } : options.queryKey[0] === "workflowAgents" ? agents : undefined, isSuccess: true, isPending: false }) },
    "../api": { interruptChat() {} }, "../queries/client": { workspaceKey: (...parts) => parts }, "../appBasePath": { appHref: (path) => path },
    "../research": research, "./graph": graph, "./canvasText": canvasText,
    "../taskTiming": taskTiming, "../useNow": useNowModule,
    "../components/ui": { Button: ({ variant: _variant, size: _size, active: _active, ...props }) => React.createElement("button", { type: "button", ...props }) },
    "../components/ResearchWorkflow": { TaskDetails: () => null },
    "../components/ResearchWorkflowParts": { TaskDetails: () => null },
    "../components/ReadOnlyWorkspace": { useReadOnlyWorkspace: () => null },
    "../components/ResearchPanel": { ResearchPanel: ({ placement }) => React.createElement("div", { "data-pane-records": placement }) },
    "../components/ErrorState": { ErrorState: "ErrorState" },
    "./WorkflowOverview": { WorkflowOverview: (props) => { seen.push(props); return null; } },
    "../components/ResearchTeamDag.css": {},
  });
  const markup = renderToStaticMarkup(React.createElement(WorkflowPane, { sessionId: "session", onOpenStudio() {} }));
  assert.match(markup, /原工作流已被删除/);
  assert.deepEqual(seen[0].nodes.filter((entry) => !entry.id.startsWith(":system:")).map((entry) => entry.id), ["search", "route", "yes", "no", "human", "exp"], "没有画布坐标时同一层按计划顺序排");
  assert.equal(seen[0].nodes.find((entry) => entry.id === "yes").title, "证据写作专家");
});

test("running nodes carry an elapsed line: experts by session start, experiments by earliest run", () => {
  const { study, draft, agents } = fixture();
  study.plans[0].tasks.find((task) => task.id === "yes").sessionId = "expert-yes";
  const exp = study.plans[0].tasks.find((task) => task.id === "exp");
  exp.state = "running";
  exp.runIds = ["r1", "r2"];
  const seen = [];
  const data = { researchStudy: { study, runs: [{ id: "r1", createdAt: Date.now() - 5 * 60_000 }, { id: "r2", createdAt: Date.now() - 2 * 60_000 }] }, workflowDraft: draft, workflowAgents: agents };
  const { WorkflowPane } = load("../src/workflow/WorkflowPane.tsx", {
    "@tanstack/react-query": { useQuery: (options) => ({ data: data[options.queryKey[0]], isSuccess: true, isPending: false }) },
    "../api": { getResearchStudy() {}, getWorkflow() {}, listWorkflowAgents() {}, interruptChat() {} },
    "../queries/client": { workspaceKey: (...parts) => parts },
    "../appBasePath": { appHref: (path) => path },
    "../research": research, "./graph": graph, "./canvasText": canvasText,
    "../taskTiming": taskTiming, "../useNow": useNowModule,
    "../components/ui": { Button: ({ variant: _variant, size: _size, active: _active, ...props }) => React.createElement("button", { type: "button", ...props }) },
    "../components/ResearchWorkflow": { TaskDetails: () => null },
    "../components/ResearchWorkflowParts": { TaskDetails: () => null },
    "../components/ReadOnlyWorkspace": { useReadOnlyWorkspace: () => null },
    "../components/ResearchPanel": { ResearchPanel: ({ placement }) => React.createElement("div", { "data-pane-records": placement }) },
    "../components/ErrorState": { ErrorState: "ErrorState" },
    "./WorkflowOverview": { WorkflowOverview: (props) => { seen.push(props); return null; } },
    "../components/ResearchTeamDag.css": {},
  });
  const render = (sessions) => {
    seen.length = 0;
    renderToStaticMarkup(React.createElement(WorkflowPane, { sessionId: "session", sessions, onOpenStudio() {} }));
    return seen[0];
  };
  const withSessions = render([{ id: "expert-yes", createdAt: Date.now() - 12 * 60_000 }]);
  assert.match(withSessions.nodes.find((entry) => entry.id === "yes").detail, /已运行 12 分钟$/, "专家节点按会话创建时刻报时长");
  assert.match(withSessions.nodes.find((entry) => entry.id === "exp").detail, /已运行 5 分钟$/, "实验节点按最早一次运行报时长");
  assert.doesNotMatch(withSessions.nodes.find((entry) => entry.id === "yes").detail, /最近输出/, "总览不加载专家消息，不冒充「最近输出」");
  const without = render(undefined);
  assert.doesNotMatch(without.nodes.find((entry) => entry.id === "yes").detail, /已运行/, "拿不到会话时刻就不报时长");
  assert.match(without.nodes.find((entry) => entry.id === "exp").detail, /已运行 5 分钟$/, "实验时长来自 runs，不依赖 sessions");
});

test("a cross-row dependency is one continuous wire and only target-bound wires animate", () => {
  const { WorkflowOverview } = load("../src/workflow/WorkflowOverview.tsx", { "./overview": overview, "./overviewElk": { layoutOverviewElk() {} }, "./WorkflowOverview.css": {} });
  const items = [{ id: "a" }, { id: "x" }, { id: "b" }, { id: "d" }];
  const links = [{ source: "x", target: "b" }, { source: "a", target: "d" }, { source: "b", target: "d" }];
  const nodes = [
    { id: "a", kind: "agent", title: "跨层上游", state: "completed" },
    { id: "x", kind: "agent", title: "另一上游", state: "completed" },
    { id: "b", kind: "agent", title: "中间任务", state: "completed" },
    { id: "d", kind: "agent", title: "在走", state: "running" },
  ];
  const edges = [
    { source: "x", target: "b", active: true, animated: false },
    { source: "a", target: "d", active: true, animated: true },
    { source: "b", target: "d", active: true, animated: true },
  ];
  const markup = renderToStaticMarkup(React.createElement(WorkflowOverview, { nodes, edges, selected: null, currentIds: ["d"], onSelect() {} }));
  const routes = (() => {
    const layout = overview.layoutOverview(items, links, { width: 360, height: 600 });
    return overview.routeOverview(layout, links);
  })();
  assert.equal(routes.edges.length, links.length, "跨行依赖不额外生成干线");
  // 每条依赖保留自己的颜色和动画；正在走向执行节点的整条连线都会流动。
  assert.equal(count(markup, "workflow-overview-flow"), edges.filter((edge) => edge.animated).length);
  assert.equal(count(markup, 'class="stroke-primary'), links.length, "三条点亮的依赖各自画一条完整路径");
});

test("the component does not draw a redundant direct edge when a forward path already connects the same nodes", () => {
  const { WorkflowOverview } = load("../src/workflow/WorkflowOverview.tsx", { "./overview": overview, "./overviewElk": { layoutOverviewElk() {} }, "./WorkflowOverview.css": {} });
  const nodes = [
    { id: "a", kind: "agent", title: "上游", state: "completed" },
    { id: "p", kind: "approval", title: "人工确认", state: "completed", pill: true },
    { id: "b", kind: "agent", title: "下游", state: "waiting" },
  ];
  const edges = [{ source: "a", target: "p" }, { source: "p", target: "b" }, { source: "a", target: "b" }];
  const markup = renderToStaticMarkup(React.createElement(WorkflowOverview, { nodes, edges, selected: null, currentIds: [], onSelect() {} }));
  assert.equal((markup.match(/marker-?[Ee]nd=/g) ?? []).length, 2);
  assert.equal(count(markup, "data-overview-node="), 3, "省略重复连线不会省略节点");
});

test("return wires are amber and labelled as loops instead of using another static dash", () => {
  const { WorkflowOverview } = load("../src/workflow/WorkflowOverview.tsx", { "./overview": overview, "./overviewElk": { layoutOverviewElk() {} }, "./WorkflowOverview.css": {} });
  const nodes = [
    { id: "a", kind: "agent", title: "上游", state: "completed" },
    { id: "b", kind: "agent", title: "下游", state: "waiting" },
  ];
  const edges = [{ source: "a", target: "b" }, { source: "b", target: "a" }];
  const markup = renderToStaticMarkup(React.createElement(WorkflowOverview, { nodes, edges, selected: null, currentIds: [], onSelect() {} }));
  const back = markup.match(/<path [^>]*class="stroke-accent-amber[^>]*>/g) ?? [];
  assert.equal(back.length, 1);
  assert.doesNotMatch(back[0], /stroke-dasharray/, "静态回边同样使用实线");
  assert.match(back[0], /stroke-width="2"/);
  assert.match(markup, /fill-accent-amber[\s\S]*?>循环返回<\/text>/);
});

test("pane focus visit locates after async study mounts WorkflowOverview and only once per visit", () => {
  const { study, draft, agents } = fixture();
  const locateCalls = [];
  const handle = { locate: (id) => locateCalls.push(id) };
  let cursor = 0;
  const slots = [];
  let pendingEffects = [];
  let studyPending = true;
  const hooks = {
    useState: (initial) => {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], (next) => { slots[i] = typeof next === "function" ? next(slots[i]) : next; }];
    },
    useRef: (initial) => {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
    useMemo: (factory, deps) => {
      const i = cursor++;
      if (!(i in slots) || !deps || !slots[i].deps || deps.some((d, k) => !Object.is(d, slots[i].deps[k]))) {
        slots[i] = { deps, value: factory() };
      }
      return slots[i].value;
    },
    useCallback: (fn, deps) => hooks.useMemo(() => fn, deps),
    useEffect: (effect, deps) => {
      const i = cursor++;
      const prev = slots[i];
      if (!prev || !deps || !prev.deps || deps.some((d, k) => !Object.is(d, prev.deps[k]))) {
        slots[i] = { deps };
        pendingEffects.push(effect);
      }
    },
  };
  const { WorkflowPane } = load("../src/workflow/WorkflowPane.tsx", {
    react: hooks,
    "@tanstack/react-query": {
      useQuery: (options) => {
        const key = options.queryKey[0];
        if (key === "researchStudy") return studyPending ? { data: undefined, isPending: true, isSuccess: false, error: null } : { data: { study, runs: [] }, isPending: false, isSuccess: true, error: null };
        if (key === "workflowDraft") return { data: draft, isPending: false, isSuccess: true, error: null };
        return { data: agents, isPending: false, isSuccess: true, error: null };
      },
    },
    "../api": { getResearchStudy() {}, getWorkflow() {}, listWorkflowAgents() {}, interruptChat() {} },
    "../queries/client": { workspaceKey: (...parts) => parts },
    "../appBasePath": { appHref: (path) => path },
    "../research": research, "./graph": graph, "./canvasText": canvasText,
    "../taskTiming": taskTiming, "../useNow": { useNow: () => 0 },
    "../components/ui": { Button: "button" },
    "../components/ResearchWorkflowParts": { TaskDetails: "TaskDetails" },
    "../components/ReadOnlyWorkspace": { useReadOnlyWorkspace: () => false },
    "../components/ResearchPanel": { ResearchPanel: "ResearchPanel" },
    "../components/ErrorState": { ErrorState: "ErrorState" },
    "./WorkflowOverview": { WorkflowOverview: "WorkflowOverview" },
    "../components/ResearchTeamDag.css": {},
  });
  const findOverview = (node) => {
    if (!React.isValidElement(node)) return undefined;
    if (node.type === "WorkflowOverview") return node;
    for (const child of React.Children.toArray(node.props.children)) {
      const found = findOverview(child);
      if (found) return found;
    }
    return undefined;
  };
  const render = (pending, focusTask) => {
    studyPending = pending;
    cursor = 0;
    pendingEffects = [];
    const tree = WorkflowPane({ sessionId: "session", onOpenStudio() {}, focusTask });
    const el = findOverview(tree);
    const ref = el && (el.props.ref ?? el.ref);
    if (ref) ref.current = handle;
    for (const effect of pendingEffects.splice(0)) effect();
  };

  const focusTask = { taskId: "yes", visit: 1 };
  render(true, focusTask);
  assert.deepEqual(locateCalls, [], "study 仍在加载、总览未挂载时不调用 locate");
  render(false, focusTask);
  assert.deepEqual(locateCalls, ["yes"], "study/graph 就绪挂载总览后补一次定位");
  // 2.5s 轮询刷新 study 引用 → graph 重算、effect 依赖变化，但同一 visit 不重滚。
  render(false, { ...focusTask });
  assert.deepEqual(locateCalls, ["yes"], "同一 focusVisit 不因后续重渲染重复定位");
  render(false, { taskId: "yes", visit: 2 });
  assert.deepEqual(locateCalls, ["yes", "yes"], "新的 visit 仍可再次定位");
});
