import assert from "node:assert/strict";
import test from "node:test";
import { addAgentTask, addExperimentTask, addHumanTask, addRouteBranch, addRouteTask, addWorkflowFrame, connectWorkflowTasks, createBlankDraft, createLiteratureDraft, migrateFixedRoutes, reconnectWorkflowTasks, removeRouteBranch, removeWorkflowFrame, removeWorkflowTask, routeBranches, routeDecisionPath, switchRouteMode, updateWorkflowFrame, validateWorkflowDraft, workflowDraftWarnings, MAX_ROUTE_BRANCHES } from "../src/workflow/model.ts";
import { parseDestination } from "../src/workspaceState.ts";

function agentsFor(draft) {
  return draft.tasks.map((task) => ({ id: task.role, name: task.role, description: "", prompt: "", version: 0, builtIn: true, createdAt: 0, updatedAt: 0 }));
}

test("W1 template compiles into a valid complete expert DAG; the goal is a run input, not draft content", () => {
  const draft = createLiteratureDraft();
  assert.equal(draft.tasks.length, 9);
  assert.deepEqual(draft.tasks[1].dependsOn, [draft.tasks[0].id]);
  assert.deepEqual(validateWorkflowDraft(draft, agentsFor(draft)), []);
  assert.equal(draft.objective, "");
  assert.equal(draft.summary, "");
});

test("new workflows start from a blank canvas and the first added task lands at the grid origin", () => {
  const draft = createBlankDraft();
  // 自动保存下新草稿带默认名，可随时落库；研究负责人改名直接覆盖。
  assert.equal(draft.name, "未命名工作流");
  assert.deepEqual(draft.tasks, []);
  assert.deepEqual(draft.expertIds, []);
  assert.deepEqual(draft.positions, {});
  const withTask = addAgentTask(draft, { id: "agent-solo", name: "Solo analyst", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 });
  assert.deepEqual(withTask.expertIds, ["agent-solo"]);
  assert.deepEqual(withTask.positions["task-1"], { x: 0, y: 0 });
  assert.deepEqual(validateWorkflowDraft(withTask, agentsFor(withTask)), []);
});

test("a dropped task takes the drop point; without one the next task still stacks below", () => {
  const draft = createBlankDraft();
  const solo = { id: "agent-solo", name: "Solo analyst", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 };
  const reviewer = { id: "agent-review", name: "Reviewer", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 };
  const placed = addAgentTask(draft, solo, { x: 320, y: 96 });
  assert.deepEqual(placed.positions["task-1"], { x: 320, y: 96 });
  // 拖放落点直接决定位置；缺省时仍按 x=0 纵向堆叠到现有最高节点下方。
  const stacked = addAgentTask(placed, reviewer);
  assert.deepEqual(stacked.positions["task-2"], { x: 0, y: 476 });
  assert.deepEqual(validateWorkflowDraft(stacked, agentsFor(stacked)), []);
});

test("canvas connections reject cycles and preserve parallel dependencies", () => {
  const draft = createLiteratureDraft();
  assert.throws(() => connectWorkflowTasks(draft, draft.tasks[2].id, draft.tasks[0].id), /循环/);
  const parallel = addAgentTask(draft, { id: "agent-custom", name: "Custom reviewer", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 });
  const connected = connectWorkflowTasks(parallel, draft.tasks[0].id, "task-10");
  assert.deepEqual(connected.tasks.at(-1).dependsOn, [draft.tasks[0].id]);
  assert.throws(() => connectWorkflowTasks(connected, "task-10", draft.tasks[0].id), /循环/);
});

test("dragging an edge endpoint reroutes it; swapping direction does not read as a cycle", () => {
  const draft = createLiteratureDraft();
  const [first, second, third] = draft.tasks.map((task) => task.id);
  assert.deepEqual(draft.tasks.find((task) => task.id === second).dependsOn, [first]);
  // 换下游：first→second 改接 first→third，second 不再依赖 first。
  const retargeted = reconnectWorkflowTasks(draft, { source: first, target: second }, first, third);
  assert.ok(retargeted.tasks.find((task) => task.id === third).dependsOn.includes(first));
  assert.deepEqual(retargeted.tasks.find((task) => task.id === second).dependsOn, []);
  // 换向：first→second 改成 second→first；先拆旧线再查循环，不允许误报。
  const swapped = reconnectWorkflowTasks(draft, { source: first, target: second }, second, first);
  assert.deepEqual(swapped.tasks.find((task) => task.id === first).dependsOn, [second]);
  assert.deepEqual(swapped.tasks.find((task) => task.id === second).dependsOn, []);
  // 端点没动：原样返回，不产生写入。
  assert.equal(reconnectWorkflowTasks(draft, { source: first, target: second }, first, second), draft);
  // 会成环的改接仍然拦截：second→third 改接到 second→first。
  assert.throws(() => reconnectWorkflowTasks(draft, { source: second, target: third }, second, first), /循环/);
  // G1/G4 固定在画布上：改接到 G1 直接可行，first→second 改成 G1→second，second 不再依赖 first，依赖换成一条手动连线。
  const toGate = reconnectWorkflowTasks(draft, { source: first, target: second }, ":system:G1", second);
  assert.deepEqual(toGate.tasks.find((task) => task.id === second).dependsOn, []);
  assert.deepEqual(toGate.systemLinks, [{ source: ":system:G1", target: second }]);
});

test("lines between G1/G4 and tasks are drawn by hand only, in one direction, and cleaned up with their tasks", () => {
  const solo = { id: "agent-solo", name: "Solo analyst", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 };
  const G1 = ":system:G1", G4 = ":system:G4";
  const draft = addAgentTask(createBlankDraft(), solo);
  // G1 只能连向任务，任务只能连向 G4。
  assert.throws(() => connectWorkflowTasks(draft, "task-1", G1), /只能从它连向任务/);
  assert.throws(() => connectWorkflowTasks(draft, G4, "task-1"), /只能从任务连向它/);
  assert.throws(() => connectWorkflowTasks(draft, G1, G4), /「研究范围确认」和「交付确认」之间要先放任务/);
  assert.equal(draft.systemLinks, undefined, "被拒绝的线不登记");
  const linked = connectWorkflowTasks(connectWorkflowTasks(draft, G1, "task-1"), "task-1", G4);
  assert.deepEqual(linked.systemLinks, [{ source: G1, target: "task-1" }, { source: "task-1", target: G4 }]);
  // 同一条线不重复登记，也不改动任务的依赖。
  assert.equal(connectWorkflowTasks(linked, G1, "task-1"), linked);
  assert.deepEqual(linked.tasks[0].dependsOn, []);
  // 手动连线不进入校验：没有前置的任务照旧有效，连线本身不产生报错。
  assert.deepEqual(validateWorkflowDraft(linked, agentsFor(linked)), []);
  // 删掉连着线的任务：线跟着清掉。
  assert.deepEqual(removeWorkflowTask(linked, "task-1").systemLinks, []);
  // 没有手动连线的草稿保持原样，不会凭空多出空数组。
  assert.equal("systemLinks" in removeWorkflowTask(draft, "task-1"), false);
});

test("opening a draft turns legacy fixed-rule routes into agent-judged ones and leaves the rest alone", () => {
  // 旧的分流按固定规则读结论（verdict）或看上游失败（failure）。
  const verdict = routedDraft();
  const failure = switchRouteMode(verdict, verdict.tasks.find((task) => task.kind === "route").id, "failure");
  const routeId = failure.tasks.find((task) => task.kind === "route").id;
  const withFallback = { ...failure, tasks: failure.tasks.map((task) => task.id === routeId ? { ...task, route: { ...task.route, defaultBranch: "else" } } : task) };
  const converted = migrateFixedRoutes(withFallback);
  const route = converted.tasks.find((task) => task.id === routeId);
  assert.equal(route.route.on, "agent");
  // 分支按「成立 / 不成立」对应过去，后续任务的走向和兜底分支保留。
  assert.deepEqual(route.route.branches, [{ id: "b1", label: "成立" }, { id: "b2", label: "不成立" }]);
  assert.equal(route.route.defaultBranch, "b2");
  assert.deepEqual(converted.tasks.filter((task) => task.dependsOn.includes(routeId)).map((task) => task.routeBranch), ["b1", "b2"]);
  // 判断标准留空待补：转换后提交会被提醒先写标准，而不是带着空标准直接跑。
  assert.equal(route.route.criteria, "");
  assert.ok(validateWorkflowDraft(converted, agentsFor(converted)).some((error) => error.includes("还没写判断标准")));
  // 其余任务原样；再次打开不再产生改动（幂等）。
  assert.deepEqual(converted.tasks.filter((task) => task.id !== routeId).map((task) => task.brief), withFallback.tasks.filter((task) => task.id !== routeId).map((task) => task.brief));
  assert.equal(migrateFixedRoutes(converted), converted);
  // 没有分流的草稿原样返回。
  const blank = createBlankDraft();
  assert.equal(migrateFixedRoutes(blank), blank);
});

test("removing a node removes incoming and outgoing edges without changing other tasks", () => {
  const draft = createLiteratureDraft();
  const removed = removeWorkflowTask(draft, draft.tasks[1].id);
  assert.ok(!removed.tasks.some((task) => task.id === draft.tasks[1].id));
  assert.deepEqual(removed.tasks[1].dependsOn, []);
  assert.equal(removed.positions[draft.tasks[1].id], undefined);
  // 画布草稿是自定义编排：删掉模板节点后结构仍合法，不做预设名册检查。
  assert.deepEqual(validateWorkflowDraft(removed, agentsFor(removed)), []);
});

test("workflow routes work at root and under the MobileSci prefix without reopening hidden skills", () => {
  assert.deepEqual(parseDestination("/projects/project/workflows"), { kind: "workflows", projectId: "project" });
  assert.deepEqual(parseDestination("/mobilesci/projects/project/workflows"), { kind: "workflows", projectId: "project" });
  assert.equal(parseDestination("/projects/project/skills"), null);
  // 成果页已下线：目的地解析不再认领该路径，旧地址由路由层重定向回项目会话。
  assert.equal(parseDestination("/projects/project/deliverables"), null);
});

test("W1 template enables task approval and verdict gating by default", () => {
  const draft = createLiteratureDraft();
  assert.equal(draft.tasks.find((task) => task.id === "search-strategy").requiresApproval, true);
  const review = draft.tasks.find((task) => task.id === "independent-review");
  assert.equal(review.gateDownstream, true);
  assert.equal(review.maxRework, 2);
  assert.equal(draft.tasks.find((task) => task.id === "citation-audit").gateDownstream, true);
});

test("drafts allow arbitrary expert subsets as custom compositions", () => {
  const draft = createLiteratureDraft();
  // 只留检索策略与文献发现：不需要补齐任何预设名册即可使用。
  const trimmed = { ...draft, tasks: draft.tasks.slice(0, 2) };
  assert.deepEqual(validateWorkflowDraft(trimmed, agentsFor(trimmed)), []);
});

test("input bindings and rework limits are validated against direct dependencies", () => {
  const draft = createLiteratureDraft();
  const write = draft.tasks.find((task) => task.id === "review-writing");
  // review-writing 的直接前置是 review-outline，其产物 outline/outline.md 是合法输入。
  write.inputs = ["outline/outline.md"];
  assert.deepEqual(validateWorkflowDraft(draft, agentsFor(draft)), []);
  write.inputs = ["synthesis/themes.md"];
  assert.ok(validateWorkflowDraft(draft, agentsFor(draft)).some((error) => error.includes("synthesis/themes.md 不是直接前置任务的产物")));
  write.inputs = [];
  const review = draft.tasks.find((task) => task.id === "independent-review");
  review.gateDownstream = false;
  assert.ok(validateWorkflowDraft(draft, agentsFor(draft)).some((error) => error.includes("设了自动返工") && error.includes("结论把关")));
  review.gateDownstream = true;
  review.maxRework = 4;
  assert.ok(validateWorkflowDraft(draft, agentsFor(draft)).some((error) => error.includes("返工上限要在 0–3 之间")));
});

// —— 条件分流、汇合与阶段分组（批次一）——

const gateAgent = { id: "agent-gate", name: "Gate keeper", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 };
const fixAgent = { id: "agent-fix", name: "Fixer", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 };
const keepAgent = { id: "agent-keep", name: "Keeper", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 };

function routedDraft() {
  let draft = createBlankDraft();
  draft = addAgentTask(draft, gateAgent);
  draft = addAgentTask(draft, keepAgent);
  // 把关任务不能是根节点：task-1 → task-2（结论把关）→ route → 两条分支。
  draft = connectWorkflowTasks(draft, "task-1", "task-2");
  draft.tasks[1].gateDownstream = true;
  draft.tasks[1].outputs = ["design.md"];
  draft = addRouteTask(draft);
  const routeId = draft.tasks.at(-1).id;
  draft = connectWorkflowTasks(draft, "task-2", routeId);
  draft = addAgentTask(draft, fixAgent);
  draft = addAgentTask(draft, keepAgent);
  // 从分流节点连出的两条线：第一条自动落到第一条分支，第二条落到第二条分支。
  draft = connectWorkflowTasks(draft, routeId, "task-4");
  draft = connectWorkflowTasks(draft, routeId, "task-5");
  // 旧的分流按固定规则读结论：切过去后两条分支对应「成立 / 不成立」。
  draft = switchRouteMode(draft, routeId, "verdict");
  draft = { ...draft, tasks: draft.tasks.map((task) => task.kind === "route" ? { ...task, route: { ...task.route, source: "design.md", verdictIs: "blocked" } } : task) };
  return draft;
}

test("route nodes send the first line to then and the second to else", () => {
  const draft = routedDraft();
  assert.equal(draft.tasks.find((task) => task.id === "task-4").routeBranch, "then");
  assert.equal(draft.tasks.find((task) => task.id === "task-5").routeBranch, "else");
  assert.deepEqual(validateWorkflowDraft(draft, agentsFor(draft)), []);
});

test("route drafts refuse to save without both branches or a gated source", () => {
  const draft = routedDraft();
  // 拆掉「成立」分支：每条分支都必须有后续任务。
  const missingThen = removeWorkflowTask(draft, "task-4");
  assert.ok(validateWorkflowDraft(missingThen, agentsFor(missingThen)).some((message) => message.includes("分支「成立」还没接任务")));
  // 来源任务没开结论把关：分流没有可读取的结论。
  const ungated = { ...draft, tasks: draft.tasks.map((task) => task.id === "task-2" ? { ...task, gateDownstream: false } : task) };
  assert.ok(validateWorkflowDraft(ungated, agentsFor(ungated)).some((message) => message.includes("结论把关")));
  // 来源产物不属于任何前置任务：先连线再选结论。
  const foreign = { ...draft, tasks: draft.tasks.map((task) => task.kind === "route" ? { ...task, route: { on: "verdict", source: "other.md", verdictIs: "pass" } } : task) };
  assert.ok(validateWorkflowDraft(foreign, agentsFor(foreign)).some((message) => message.includes("结论还没有来源")));
  // 分流节点不产出文件。
  const withOutputs = { ...draft, tasks: draft.tasks.map((task) => task.kind === "route" ? { ...task, outputs: ["route.md"] } : task) };
  assert.ok(validateWorkflowDraft(withOutputs, agentsFor(withOutputs)).some((message) => message.includes("不产出文件")));
});

test("removing a route node clears stale branch labels on its children", () => {
  const draft = routedDraft();
  const removed = removeWorkflowTask(draft, draft.tasks.find((task) => task.kind === "route").id);
  assert.equal(removed.tasks.find((task) => task.id === "task-4").routeBranch, undefined);
  assert.equal(removed.tasks.find((task) => task.id === "task-5").routeBranch, undefined);
});

test("route fallback branch accepts then and else, rejects other values", () => {
  const draft = routedDraft();
  const rewrite = (defaultBranch) => ({ ...draft, tasks: draft.tasks.map((task) => task.kind === "route" ? { ...task, route: { ...task.route, defaultBranch } } : task) });
  const withThen = rewrite("then");
  assert.deepEqual(validateWorkflowDraft(withThen, agentsFor(withThen)), []);
  const withElse = rewrite("else");
  assert.deepEqual(validateWorkflowDraft(withElse, agentsFor(withElse)), []);
  const invalid = rewrite("both");
  assert.ok(validateWorkflowDraft(invalid, agentsFor(invalid)).some((message) => message.includes("兜底分支无效")));
});

// —— 智能体判断的分流：流程管控智能体 ——

const reader = { id: "agent-reader", name: "Reader", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 };

/** 检索 → 智能体分流（三条命名分支）→ 三条分支各接一位专家。 */
function judgedDraft(criteria = "命中量够就走精读；不够就扩检索；材料类型不对就人工确认") {
  let draft = addAgentTask(createBlankDraft(), reader);
  draft.tasks[0].outputs = ["papers.md"];
  draft = addRouteTask(draft);
  const routeId = draft.tasks.at(-1).id;
  draft = connectWorkflowTasks(draft, "task-1", routeId);
  draft = addRouteBranch(draft, routeId);
  for (const role of ["deep", "widen", "ask"]) {
    draft = addAgentTask(draft, { ...reader, id: `agent-${role}`, name: role });
    draft = connectWorkflowTasks(draft, routeId, draft.tasks.at(-1).id);
  }
  draft = { ...draft, tasks: draft.tasks.map((task) => task.id === routeId
    ? { ...task, brief: "材料够不够精读", route: { ...task.route, criteria, branches: routeBranches(task).map((branch, index) => ({ ...branch, label: ["精读", "扩检索", "人工确认"][index] })) } }
    : task) };
  return draft;
}

test("a new route node is judged by an agent and still needs a criteria and prerequisites", () => {
  const draft = addRouteTask(createBlankDraft());
  const route = draft.tasks[0];
  assert.equal(route.kind, "route");
  assert.equal(route.route.on, "agent");
  assert.deepEqual(route.route.branches, [{ id: "b1", label: "成立" }, { id: "b2", label: "不成立" }]);
  // 判断记录由界面维护，作为唯一产物声明；判断标准要先写，前置要先连。
  assert.deepEqual(route.outputs, [routeDecisionPath(route.id)]);
  const messages = validateWorkflowDraft(draft, agentsFor(draft));
  assert.ok(messages.some((message) => message.includes("还没写判断标准")), messages.join("\n"));
  assert.ok(messages.some((message) => message.includes("还没有前置任务")), messages.join("\n"));
});

test("agent-judged routes validate criteria, branches, reading list and branch topology", () => {
  const draft = judgedDraft();
  assert.deepEqual(validateWorkflowDraft(draft, agentsFor(draft)), []);
  const rewrite = (edit) => ({ ...draft, tasks: draft.tasks.map((task) => task.kind === "route" ? edit({ ...task, route: { ...task.route } }) : task) });
  const some = (next, needle) => {
    const messages = validateWorkflowDraft(next, agentsFor(next));
    assert.ok(messages.some((message) => message.includes(needle)), messages.join("\n"));
  };
  some(rewrite((task) => ({ ...task, route: { ...task.route, criteria: "  " } })), "还没写判断标准");
  some(rewrite((task) => ({ ...task, route: { ...task.route, branches: task.route.branches.slice(0, 1) } })), "要有 2–6 条分支");
  const tooMany = rewrite((task) => ({ ...task, route: { ...task.route, branches: Array.from({ length: MAX_ROUTE_BRANCHES + 1 }, (_, index) => ({ id: `x${index}`, label: `分支 ${index}` })) } }));
  some(tooMany, "要有 2–6 条分支");
  some(rewrite((task) => ({ ...task, route: { ...task.route, branches: task.route.branches.map((branch, index) => index === 1 ? { ...branch, label: "精读" } : branch) } })), "有两条分支都叫「精读」");
  some(rewrite((task) => ({ ...task, route: { ...task.route, defaultBranch: "gone" } })), "指向一条已经不存在的分支");
  some(rewrite((task) => ({ ...task, outputs: ["route.md"] })), "判断记录被改动了");
  some(rewrite((task) => ({ ...task, route: { ...task.route, criteria: "x", source: "papers.md" } })), "用不到结论来源");
  const deep = draft.tasks.find((task) => task.role === "agent-deep").id;
  some({ ...draft, tasks: draft.tasks.map((task) => task.id === deep ? { ...task, routeBranch: "nope" } : task) }, "标的分支不在");
  some({ ...draft, tasks: draft.tasks.map((task) => task.id === deep ? { ...task, routeBranch: undefined } : task) }, "还没定走哪条分支");
  some(removeWorkflowTask(draft, deep), "分支「精读」还没接任务");
  some({ ...draft, tasks: draft.tasks.map((task) => task.kind === "route" ? { ...task, inputs: ["other.md"] } : task) }, "不是直接前置任务的产物");
});

test("lines from a route fill untouched branches first, then wrap to the first", () => {
  let draft = addAgentTask(createBlankDraft(), reader);
  draft = addRouteTask(draft);
  const routeId = draft.tasks.at(-1).id;
  draft = connectWorkflowTasks(draft, "task-1", routeId);
  draft = addRouteBranch(draft, routeId);
  const branches = routeBranches(draft.tasks.find((task) => task.id === routeId));
  const assigned = [];
  for (let index = 0; index < 4; index++) {
    draft = addAgentTask(draft, { ...reader, id: `agent-${index}`, name: `专家 ${index}` });
    draft = connectWorkflowTasks(draft, routeId, draft.tasks.at(-1).id);
    assigned.push(draft.tasks.at(-1).routeBranch);
  }
  assert.deepEqual(assigned, [branches[0].id, branches[1].id, branches[2].id, branches[0].id]);
});

test("branches can be added up to the cap and removed only when nothing hangs on them", () => {
  let draft = addRouteTask(createBlankDraft());
  const routeId = draft.tasks.at(-1).id;
  assert.equal(removeRouteBranch(draft, routeId, "b1"), null, "至少留两条");
  for (let index = 0; index < MAX_ROUTE_BRANCHES - 2; index++) draft = addRouteBranch(draft, routeId);
  assert.equal(routeBranches(draft.tasks[0]).length, MAX_ROUTE_BRANCHES);
  assert.equal(addRouteBranch(draft, routeId), null, "到了上限");
  assert.deepEqual(routeBranches(draft.tasks[0]).map((branch) => branch.label), ["成立", "不成立", "分支 3", "分支 4", "分支 5", "分支 6"]);
  const last = routeBranches(draft.tasks[0]).at(-1).id;
  // 最后一条分支被设成「判断不了时」的去向：删掉它时兜底设置一并清掉。
  draft = { ...draft, tasks: draft.tasks.map((task) => ({ ...task, route: { ...task.route, defaultBranch: last } })) };
  const trimmed = removeRouteBranch(draft, routeId, last);
  assert.equal(routeBranches(trimmed.tasks[0]).length, MAX_ROUTE_BRANCHES - 1);
  assert.equal(trimmed.tasks[0].route.defaultBranch, undefined);
  // 分支上有任务：不能删，提示先把任务改接。
  const withExpert = addAgentTask(draft, reader);
  const wired = connectWorkflowTasks(withExpert, routeId, withExpert.tasks.at(-1).id);
  assert.equal(removeRouteBranch(wired, routeId, "b1"), null);
});

test("switching between fixed rules and agent judgement keeps branches aligned", () => {
  let draft = addAgentTask(createBlankDraft(), reader);
  draft.tasks[0].outputs = ["papers.md"];
  draft = addRouteTask(draft);
  const routeId = draft.tasks.at(-1).id;
  draft = connectWorkflowTasks(draft, "task-1", routeId);
  // 第一次连上上游：直接前置的产物默认都勾进「判断时要看」。
  assert.deepEqual(draft.tasks.find((task) => task.id === routeId).inputs, ["papers.md"]);
  for (const role of ["a", "b", "c"]) {
    draft = addAgentTask(draft, { ...reader, id: `agent-${role}`, name: role });
    draft = connectWorkflowTasks(draft, routeId, draft.tasks.at(-1).id);
  }
  const tagged = () => draft.tasks.filter((task) => task.dependsOn.includes(routeId)).map((task) => task.routeBranch);
  assert.deepEqual(tagged(), ["b1", "b2", "b1"]);

  // 智能体判断 → 读结论的固定规则：前两条对应「成立 / 不成立」，第三条分支上的任务摘掉标记等人工选。
  draft = switchRouteMode(draft, routeId, "verdict");
  const legacy = draft.tasks.find((task) => task.id === routeId);
  assert.deepEqual(legacy.route, { on: "verdict", source: "", verdictIs: "pass" });
  assert.deepEqual(legacy.outputs, []);
  assert.equal(legacy.inputs, undefined);
  assert.deepEqual(tagged(), ["then", "else", "then"]);

  // 固定规则 → 智能体判断：分支、兜底和判断记录对应回去。
  draft = { ...draft, tasks: draft.tasks.map((task) => task.id === routeId ? { ...task, route: { ...task.route, defaultBranch: "else" } } : task) };
  draft = switchRouteMode(draft, routeId, "agent");
  const agent = draft.tasks.find((task) => task.id === routeId);
  assert.equal(agent.route.on, "agent");
  assert.deepEqual(agent.route.branches, [{ id: "b1", label: "成立" }, { id: "b2", label: "不成立" }]);
  assert.equal(agent.route.defaultBranch, "b2");
  assert.deepEqual(agent.outputs, [routeDecisionPath(routeId)]);
  assert.deepEqual(agent.inputs, ["papers.md"]);
  assert.deepEqual(tagged(), ["b1", "b2", "b1"]);
  assert.equal(routeBranches(agent)[0].label, "成立");
});

test("join-any strategy needs at least two incoming connections", () => {
  let draft = createBlankDraft();
  draft = addAgentTask(draft, gateAgent);
  draft = addAgentTask(draft, fixAgent);
  draft = { ...draft, tasks: draft.tasks.map((task) => task.id === "task-2" ? { ...task, dependsOn: ["task-1"], waitFor: "any" } : task) };
  assert.ok(validateWorkflowDraft(draft, agentsFor(draft)).some((message) => message.includes("只连了一个前置")));
  draft = { ...draft, tasks: draft.tasks.map((task) => task.id === "task-2" ? { ...task, dependsOn: ["task-1"], waitFor: undefined } : task) };
  assert.deepEqual(validateWorkflowDraft(draft, agentsFor(draft)), []);
});

test("stage frames save, rename and enforce the cap", () => {
  let draft = createBlankDraft();
  draft = addAgentTask(draft, gateAgent);
  draft = addWorkflowFrame(draft, { id: "stage-1", title: "检索", x: 0, y: 0, width: 480, height: 360 });
  draft = updateWorkflowFrame(draft, "stage-1", { title: "检索与筛选" });
  assert.equal(draft.frames.at(-1).title, "检索与筛选");
  assert.deepEqual(validateWorkflowDraft(draft, agentsFor(draft)), []);
  for (let index = 2; index <= 13; index += 1) {
    draft = addWorkflowFrame(draft, { id: `stage-${index}`, title: `阶段 ${index}`, x: 0, y: 0, width: 480, height: 360 });
  }
  assert.ok(validateWorkflowDraft(draft, agentsFor(draft)).some((message) => message.includes("阶段分组最多 12 个")));
  draft = removeWorkflowFrame(draft, "stage-13");
  assert.deepEqual(validateWorkflowDraft(draft, agentsFor(draft)), []);
  draft = removeWorkflowFrame(draft, "stage-12");
  assert.equal(draft.frames.length, 11);
});

// —— 人工任务 human（批次二）——

test("human nodes require exactly one output and refuse approval overlays", () => {
  let draft = createBlankDraft();
  draft = addHumanTask(draft);
  const human = draft.tasks.at(-1);
  assert.equal(human.outputs.length, 1);
  assert.deepEqual(validateWorkflowDraft(draft, agentsFor(draft)), []);
  const twoOutputs = { ...draft, tasks: draft.tasks.map((task) => task.kind === "human" ? { ...task, outputs: ["a.md", "b.md"] } : task) };
  assert.ok(validateWorkflowDraft(twoOutputs, agentsFor(twoOutputs)).some((message) => message.includes("只能填一个路径")));
  const withApproval = { ...draft, tasks: draft.tasks.map((task) => task.kind === "human" ? { ...task, requiresApproval: true } : task) };
  assert.ok(validateWorkflowDraft(withApproval, agentsFor(withApproval)).some((message) => message.includes("提交就算完成")));
});

// —— 实验节点 experiment（批次三）——

test("experiment nodes declare outputs and refuse approval overlays", () => {
  let draft = createBlankDraft();
  draft = addExperimentTask(draft);
  const exp = draft.tasks.at(-1);
  assert.equal(exp.outputs.length, 1);
  assert.deepEqual(validateWorkflowDraft(draft, agentsFor(draft)), []);
  const noOutputs = { ...draft, tasks: draft.tasks.map((task) => task.kind === "experiment" ? { ...task, outputs: [] } : task) };
  assert.ok(validateWorkflowDraft(noOutputs, agentsFor(noOutputs)).some((message) => message.includes("1–30 个产物路径")));
  const withApproval = { ...draft, tasks: draft.tasks.map((task) => task.kind === "experiment" ? { ...task, requiresApproval: true } : task) };
  assert.ok(validateWorkflowDraft(withApproval, agentsFor(withApproval)).some((message) => message.includes("开跑前你已经确认过一次")));
});

// —— 已下线的节点：逐项处理 foreach 与事件等待 wait ——

test("retired nodes left in old drafts ask to be removed instead of blaming a missing expert", () => {
  let draft = createBlankDraft();
  draft = addAgentTask(draft, gateAgent);
  // 节点库和添加函数都没有这两种节点了，这里直接写入旧草稿保存时的数据形状。
  const legacy = [
    { id: "loop-1", role: "", brief: "逐项处理", dependsOn: ["task-1"], outputs: [], kind: "foreach", forEach: { source: "papers.md", itemOutput: "readings/{item}.md", itemBrief: "精读 {item}", onFailure: "pause" } },
    { id: "await-1", role: "", brief: "等待结果文件", dependsOn: [], outputs: [], kind: "wait", waitStep: { source: "handoff/ready.md", timeoutMinutes: 240 } },
  ];
  draft = { ...draft, tasks: [...draft.tasks, ...legacy] };
  const messages = validateWorkflowDraft(draft, agentsFor(draft));
  assert.ok(messages.includes("「逐项处理」是已经下线的节点：把它删掉，需要的话换成专家任务。"), messages.join("\n"));
  assert.ok(messages.includes("「等待结果文件」是已经下线的节点：把它删掉，需要的话换成专家任务。"), messages.join("\n"));
  assert.ok(!messages.some((message) => message.includes("专家已经不在了")), messages.join("\n"));
  // 删掉残留节点后草稿恢复可用。
  draft = removeWorkflowTask(removeWorkflowTask(draft, "loop-1"), "await-1");
  assert.deepEqual(validateWorkflowDraft(draft, agentsFor(draft)), []);
});

// —— 孤岛任务：提交时的软提醒，不算校验错误 ——

test("an unconnected task passes validation but raises a submit-time warning", () => {
  const draft = createLiteratureDraft();
  // 一个整体的画布没有提醒；单个任务也谈不上孤岛。
  assert.deepEqual(workflowDraftWarnings(draft, agentsFor(draft)), []);
  const single = addAgentTask(createBlankDraft(), { id: "agent-solo", name: "Solo analyst", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 });
  assert.deepEqual(workflowDraftWarnings(single, agentsFor(single)), []);
  // 拖进来却忘了连线的任务：校验放行（多起点并行是合法用法），但提交前要知情确认。
  const withOrphan = addAgentTask(draft, { id: "agent-custom", name: "Custom reviewer", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 });
  assert.deepEqual(validateWorkflowDraft(withOrphan, agentsFor(withOrphan)), []);
  const orphanId = withOrphan.tasks.at(-1).id;
  const warnings = workflowDraftWarnings(withOrphan, agentsFor(withOrphan));
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes("agent-custom") && warnings[0].includes("独立起点"), warnings.join("\n"));
  // 连回主流程后提醒消失；多个无前置任务汇入同一流程也不算孤岛。
  const linked = connectWorkflowTasks(withOrphan, withOrphan.tasks[0].id, orphanId);
  assert.deepEqual(workflowDraftWarnings(linked, agentsFor(linked)), []);
});

test("a disconnected sub-chain is warned as a group, with the largest component as the main flow", () => {
  let draft = addAgentTask(createBlankDraft(), { id: "agent-a", name: "A", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 });
  draft = addAgentTask(draft, { id: "agent-b", name: "B", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 });
  draft = connectWorkflowTasks(draft, draft.tasks[0].id, draft.tasks[1].id);
  // A→B 一组，C 单独：只提醒 C，不冤枉主流程。
  draft = addAgentTask(draft, { id: "agent-c", name: "C", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 });
  const single = workflowDraftWarnings(draft, agentsFor(draft));
  assert.equal(single.length, 1);
  assert.ok(single[0].includes("agent-c") && !single[0].includes("agent-a"), single.join("\n"));
  // 两条互不相连的链：画布顺序靠前的一块视为主流程，另一组按「独立的一组」提醒。
  draft = addAgentTask(draft, { id: "agent-d", name: "D", description: "", prompt: "", version: 1, builtIn: false, createdAt: 1, updatedAt: 1 });
  draft = connectWorkflowTasks(draft, draft.tasks[2].id, draft.tasks[3].id);
  const grouped = workflowDraftWarnings(draft, agentsFor(draft));
  assert.equal(grouped.length, 1);
  assert.ok(grouped[0].includes("agent-c") && grouped[0].includes("agent-d") && grouped[0].includes("独立的一组"), grouped.join("\n"));
});
