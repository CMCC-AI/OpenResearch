import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";

// 示例工厂互相依赖（exampleWorkflows → exampleMetabolomics → model），源码用 bundler 风格的
// 无扩展名导入，node 的类型剥离不解析它：按本仓库测试惯例转译后手工接线，model 用真实现。
const transpile = (path) => ts.transpileModule(readFileSync(new URL(path, import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
const instantiate = (code, resolve) => { const exports_ = {}; new Function("require", "exports", code)(resolve, exports_); return exports_; };
const unexpected = (name) => { throw new Error(`意外的依赖：${name}`); };

const model = instantiate(transpile("../src/workflow/model.ts"), unexpected);
const metabolomics = instantiate(transpile("../src/workflow/exampleMetabolomics.ts"), (name) => (name === "./model" ? model : unexpected(name)));
const examples = instantiate(transpile("../src/workflow/exampleWorkflows.ts"), (name) => (name === "./model" ? model : name === "./exampleMetabolomics" ? metabolomics : unexpected(name)));
const WORKFLOW_EXAMPLES = examples.WORKFLOW_EXAMPLES;

// 内置角色全集（src/local/research.rs ROLES）+ 示例引用的 slot-1 自定义专家 id：示例必须完整通过
// 编辑器校验，否则用户一打开一编辑就撞红标、「在对话中使用」也会被挡。
const BUILTIN_ROLES = ["as-asset-auditor", "as-code-data-engineer", "as-evidence-writer", "as-experiment-designer", "as-experiment-diagnostician", "as-experiment-operator", "as-feasibility-advisor", "as-figure-citation-editor", "as-independent-reviewer", "as-intent-router", "as-literature-researcher", "as-literature-strategist", "as-methodology-designer", "as-outline-architect", "as-paper-evidence-analyst", "as-quality-citation-auditor", "as-research-package-curator", "as-research-planner", "as-research-synthesizer", "as-result-analyst"];
const METABOLOMICS_AGENT_IDS = ["agent-ae3ed058906d41238928ee7157af5497", "agent-016fc7f692f1430db784ec9412570a8d", "agent-1fe9d5fba8d041da9605dd43236dde67", "agent-fd6738c6a3ca407c847a811c1fda903c", "agent-268eb80270a24f6bb28eb5409b85199d", "agent-be901b54ba2940ea9085cf1a1d26a765"];
const agents = [...BUILTIN_ROLES, ...METABOLOMICS_AGENT_IDS].map((id) => ({ id, name: id, description: "", prompt: "", icon: "", createdAt: 1, updatedAt: 1 }));

const exampleById = (id) => WORKFLOW_EXAMPLES.find((example) => example.id === id);

test("both examples build complete drafts that pass editor validation", () => {
  assert.equal(WORKFLOW_EXAMPLES.length, 2);
  for (const example of WORKFLOW_EXAMPLES) {
    const draft = example.build();
    assert.ok(draft.name.trim() && draft.name.length <= 200, `${example.id} 名称要在 1–200 字`);
    assert.equal(draft.workflow, "custom");
    assert.deepEqual([draft.objective, draft.summary], ["", ""]);
    // 卡片元信息与实际草稿一致，别让示例卡谎报任务数
    assert.equal(draft.tasks.length, example.taskCount);
    assert.equal(new Set(draft.tasks.map((task) => task.role).filter(Boolean)).size, example.expertCount);
    // 任务坐标全覆盖；positions 还携带系统节点（G5 检查点）的显式坐标
    for (const task of draft.tasks) assert.ok(draft.positions[task.id], `${example.id}/${task.id} 缺坐标`);
    assert.deepEqual(draft.expertIds, [...new Set(draft.tasks.map((task) => task.role).filter(Boolean))]);
    // 终点→研究结束的手动连线：G4 默认不带入线，示例显式补上，避免「没有节点连到研究结束」
    assert.ok(draft.systemLinks?.some((link) => link.target === ":system:G4"), `${example.id} 要有终点→研究结束连线`);
    const ids = new Set(draft.tasks.map((task) => task.id));
    for (const task of draft.tasks) assert.ok(task.dependsOn.every((dep) => ids.has(dep)), `${example.id}/${task.id} 依赖了不存在的任务`);
    const issues = model.validateWorkflowDraft(draft, agents);
    assert.deepEqual(issues, [], `${example.id} 示例必须零问题通过编辑器校验`);
    assert.deepEqual(model.workflowDraftWarnings(draft, agents), [], `${example.id} 示例应是连通的整体`);
  }
});

test("data-analysis example: seven-node diamond with a route over built-in roles only", () => {
  const draft = exampleById("data-analysis").build();
  assert.equal(draft.name, "科学数据分析与绘图");
  assert.equal(draft.tasks.length, 7);
  // 全内置角色：任何实例上都能完整使用
  assert.ok(draft.tasks.every((task) => task.role === "" || task.role.startsWith("as-")));
  const route = draft.tasks.find((task) => task.kind === "route");
  assert.equal(route.id, "route-explore");
  const options = draft.tasks.filter((task) => task.dependsOn.includes("route-explore"));
  assert.equal(options.length, 2);
  assert.ok(options.every((task) => task.kind === "experiment"), "两条探索分支都应是实验节点");
  assert.ok(options.some((task) => task.id === route.route.defaultBranch), "判断不了时的兜底要指向直连下游任务");
  // 汇合点同时挂在两条分支上，只读实际运行的那条（不声明 inputs）
  const interpret = draft.tasks.find((task) => task.id === "interpret");
  assert.deepEqual(interpret.dependsOn, ["group-explore", "pattern-explore"]);
  assert.equal(interpret.inputs, undefined);
  // 方案先行且需研究负责人确认；检查点坐标显式落在方案与分流之间，不被兜底布局推走
  const plan = draft.tasks.find((task) => task.id === "analysis-plan");
  assert.ok(plan.requiresApproval);
  assert.deepEqual(plan.dependsOn, ["asset-audit"]);
  assert.ok(draft.positions[":system:G5:analysis-plan"], "简单示例要带检查点坐标");
  assert.deepEqual(draft.systemLinks, [{ source: "package", target: ":system:G4" }]);
  assert.deepEqual(draft.positions[":system:G5:analysis-plan"], { x: 320, y: 500 });
});

test("metabolomics example: faithful 29-task port with slot-1 agent ids substituted", () => {
  const draft = exampleById("metabolomics").build();
  assert.equal(draft.name, "靶向LC-MS代谢组定量表处理");
  assert.equal(draft.tasks.length, 29);
  const byKind = (kind) => draft.tasks.filter((task) => task.kind === kind);
  assert.deepEqual([byKind("route").length, byKind("human").length, byKind("experiment").length], [3, 3, 3]);
  // 占位符全部替换：role 只能是本机专家 id 或内置角色
  assert.ok(!draft.tasks.some((task) => task.role.startsWith("@"), "占位符不能漏替换"));
  assert.ok(draft.tasks.every((task) => task.role === "" || /^(agent-|as-)/.test(task.role)));
  assert.equal(new Set(draft.tasks.map((task) => task.role).filter(Boolean)).size, 12);
  // 三次分流都是智能体判断、判断标准齐全、兜底指向直连下游
  for (const route of byKind("route")) {
    assert.equal(route.route.on, "agent");
    assert.ok(route.route.criteria.length > 20);
    const options = draft.tasks.filter((task) => task.dependsOn.includes(route.id));
    assert.ok(options.length >= 2 && options.length <= 6);
    assert.ok(options.some((task) => task.id === route.route.defaultBranch));
  }
  // 汇合统计节点同时挂两条互斥合同，靠简报声明二选一
  const expStats = draft.tasks.find((task) => task.id === "exp-stats");
  assert.deepEqual(expStats.dependsOn, ["stats-contract-paired", "stats-contract-independent"]);
  assert.equal(expStats.inputs, undefined);
  // 报告链把关：独立评审开结论把关与返工上限；protocol 的检查点带显式坐标
  const review = draft.tasks.find((task) => task.id === "independent-review");
  assert.equal(review.gateDownstream, true);
  assert.equal(review.maxRework, 2);
  assert.ok(draft.positions[":system:G5:protocol"], "代谢组示例要带 protocol 检查点坐标");
  assert.deepEqual(draft.systemLinks, [{ source: "package", target: ":system:G4" }]);
});

test("build returns fresh objects so repeated clicks never share references", () => {
  for (const example of WORKFLOW_EXAMPLES) {
    const a = example.build();
    const b = example.build();
    assert.notEqual(a, b);
    assert.notEqual(a.tasks[0], b.tasks[0]);
    a.tasks[0].dependsOn.push("sneaky");
    assert.equal(b.tasks[0].dependsOn.length === 0 || !b.tasks[0].dependsOn.includes("sneaky"), true);
  }
});
