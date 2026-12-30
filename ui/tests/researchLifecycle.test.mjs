import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { zhMessages } from "./paraglideMock.mjs";
import { overwriteGetLocale } from "../src/paraglide/runtime.js";
overwriteGetLocale(() => "zh-CN");
import * as research from "../src/research.ts";

const require = createRequire(import.meta.url);
const file = ts.createSourceFile("ResearchPanel.tsx", readFileSync(new URL("../src/components/ResearchPanel.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = file.statements.filter(ts.isFunctionDeclaration).map(node => node.getText(file).replace(/^export /, "")).join("\n");
const code = ts.transpileModule(`${declarations}\nexports.Panel = ResearchPanel; exports.GateCard = GateCard;`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
// 结束本轮研究已抽到独立组件；测试同样按源码函数拼接，保持对结束流程的端到端断言。
const endFile = ts.createSourceFile("EndResearchControl.tsx", readFileSync(new URL("../src/components/EndResearchControl.tsx", import.meta.url), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const endDeclarations = endFile.statements.filter(ts.isFunctionDeclaration).map(node => node.getText(endFile).replace(/^export /, "")).join("\n");
const endCode = ts.transpileModule(`${endDeclarations}\nexports.EndResearchControl = EndResearchControl;`, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;

function setup({ status = "active", readOnly = false, failure = null, disabled = false, decisions = [], tasks = [], placement = "pane", records, deliveryError = null, staleReviewTaskIds = [], claimChanges = [], workflow = null, previousPlans = [] } = {}) {
  const buttons = [], calls = [], errors = [], drafts = [];
  let refetches = 0;
  const study = { id: "study", projectId: "proj", sessionId: "lead", mode: "team", status, plans: [...previousPlans, { version: 7, tasks, summary: "scope", workflow }], decisions, claims: [], deliveryError, staleReviewTaskIds, claimChanges };
  const bindings = {
    ...research, require, m: zhMessages,
    useState: initial => [initial, value => { if (typeof value === "string") errors.push(value); }],
    Suspense: ({ children }) => React.createElement(React.Fragment, null, children),
    useReadOnlyWorkspace: () => readOnly,
    workspaceKey: (...values) => values,
    useQuery: () => ({ data: { study, runs: [] }, isPending: false, error: null, refetch: async () => { refetches++; } }),
    Button: ({ children, size: _size, ...props }) => { buttons.push({ ...props, children }); return React.createElement("button", props, children); },
    CheckCircle2: () => null, ChevronDown: () => null, CircleDot: () => null, XCircle: () => null,
    ResearchTeamDagDialog: ({ confirmationContent }) => React.createElement("div", null, confirmationContent),
    ResearchModulePreview: () => null,
    requestComposerDraft: (...args) => { drafts.push(args); },
    endResearchStudy: async (...args) => { calls.push(args); if (failure) throw new Error(failure); },
  };
  const endExports = {};
  new Function(...Object.keys(bindings), "exports", endCode)(...Object.values(bindings), endExports);
  bindings.EndResearchControl = endExports.EndResearchControl;
  const exports = {};
  new Function(...Object.keys(bindings), "exports", code)(...Object.values(bindings), exports);
  const html = renderToStaticMarkup(React.createElement(exports.Panel, { sessionId: "lead", placement, disabled, records }));
  const renderGate = (decision) => renderToStaticMarkup(React.createElement(exports.GateCard, { decision, taskNames: new Map(), deliveryGateName: "G4", disabled: false, onDecide: async () => {} }));
  return { html, buttons, calls, errors, drafts, renderGate, get refetches() { return refetches; } };
}

test("research panel explicitly ends the displayed version and refetches persisted status", async () => {
  const app = setup();
  assert.match(app.html, /不会批准交付或取消实验/);
  assert.match(app.html, /结束后不能继续修订本轮计划/);
  const button = app.buttons.find(button => button.children === "确认结束研究");
  assert.equal(button.disabled, false);
  button.onClick();
  await new Promise(setImmediate);
  assert.deepEqual(app.calls, [["study", 7]]);
  assert.equal(app.refetches, 1);
});

test("ending failures remain visible without claiming the study was stopped", async () => {
  const app = setup({ failure: "仍有未结束的实验" });
  app.buttons.find(button => button.children === "确认结束研究").onClick();
  await new Promise(setImmediate);
  assert.deepEqual(app.errors, ["仍有未结束的实验"]);
  assert.equal(app.refetches, 0);
});

test("ended and read-only studies offer no end action and busy controls stay disabled", () => {
  for (const options of [{ status: "stopped" }, { readOnly: true }]) {
    const app = setup(options);
    assert.ok(!app.buttons.some(button => button.children === "确认结束研究"));
    if (options.status) assert.match(app.html, /本轮研究已结束，历史记录继续保留/);
  }
  const app = setup({ disabled: true });
  assert.equal(app.buttons.find(button => button.children === "确认结束研究").disabled, true);
});

test("blocked delivery names the stale reviewers and explains why it blocks", () => {
  const error = "审查之后结论发生了变化，请重做受影响的任务并重新审查";
  const tasks = [{ id: "review", role: "as-independent-reviewer", state: "completed" }, { id: "audit", role: "as-quality-citation-auditor", state: "completed" }];
  const claimChanges = [{ claimId: "claim", action: "withdrawn", reason: "标定失效，结论不再成立" }];
  const app = setup({ deliveryError: error, tasks, staleReviewTaskIds: ["review", "audit"], claimChanges });
  assert.match(app.html, /还不能确认交付：审查之后结论发生了变化/);
  assert.match(app.html, /独立审稿专家[,、] ?引用审计专家签「没问题」时看的是修改前的结论，之后有 1 条结论被撤回或替代（原因：标定失效，结论不再成立）/);
  assert.match(app.html, /现在的结论还没有被重新审查，直接交付会把没审过的内容当成审过的/);
  // 没走修订登记的变化退回兜底说法，不虚构条数与原因。
  const bare = setup({ deliveryError: error, tasks, staleReviewTaskIds: ["review", "audit"] });
  assert.match(bare.html, /看的是修改前的结论，之后结论发生了变化。/);
});

test("blocked delivery stages the revision request in the composer", () => {
  const app = setup({ deliveryError: "审查之后结论发生了变化，请重做受影响的任务并重新审查" });
  assert.match(app.html, /人工任务可点开它的任务详情，点「修改这一步」/);
  assert.doesNotMatch(app.html, /forceRerun/);
  app.buttons.find(button => button.children === "填入重做请求").onClick();
  assert.deepEqual(app.drafts, [["proj", "lead", "请重做受影响的任务并重新审查，完成后会自动重新交付。"]]);
});

test("stopped or read-only studies keep the blocked notice without the request button", () => {
  for (const options of [{ status: "stopped" }, { readOnly: true }]) {
    const app = setup({ ...options, deliveryError: "审查之后结论发生了变化，请重做受影响的任务并重新审查" });
    assert.match(app.html, /还不能确认交付/);
    assert.ok(!app.buttons.some(button => button.children === "填入重做请求"));
  }
});

test("logical gates stay out of the confirmation list while task approvals still render", () => {
  // G1/G4 已改为逻辑节点：系统登记即批准，不再出现待确认卡片，也不进确认记录。
  const logical = setup({
    decisions: [
      { id: "g1", gate: "G1", version: 7, status: "pending", scope: JSON.stringify({ objective: "看结论" }), scopeHash: "g1", reason: null },
      { id: "g4", gate: "G4", version: 7, status: "approved", scope: JSON.stringify({ plan: { tasks: [] } }), scopeHash: "g4", reason: null },
    ],
  });
  assert.doesNotMatch(logical.html, /研究范围与目标|成果交付/);
  assert.match(logical.html, /暂无待确认事项/);
  assert.doesNotMatch(logical.html, /确认记录（/);
  // 任务确认（G5）仍是真实的人工环节：卡片照常渲染，产物清单可见。
  const approval = setup({
    tasks: [{ id: "collect", role: "as-literature-researcher", state: "completed" }],
    decisions: [{ id: "g5", gate: "G5:collect", version: 7, status: "pending", scope: JSON.stringify({ taskId: "collect", artifacts: [{ path: "notes/points.md", sha256: "a".repeat(64) }] }), scopeHash: "g5", reason: null }],
  });
  assert.match(approval.html, /任务确认 · 论文发现专家/);
  assert.match(approval.html, /已验收产物：notes\/points\.md/);
  assert.match(approval.html, /批准后它的下游任务才会开始/);
});

test("the conversation card stays out of the way when nothing needs a decision", () => {
  // 没有待确认、没有记录、没有交付提示时，对话里不留空壳也不写「暂无待确认事项」。
  assert.equal(setup({ placement: "conversation" }).html, "");
  // 逻辑门（G1/G4）不再产生待办：只有它们时对话里同样不出现确认卡片。
  assert.equal(setup({
    placement: "conversation",
    decisions: [{ id: "g1", gate: "G1", version: 7, status: "pending", scope: JSON.stringify({ objective: "看结论" }), scopeHash: "g1", reason: null }],
  }).html, "");
  const pending = setup({
    placement: "conversation",
    decisions: [{ id: "g5", gate: "G5:collect", version: 7, status: "pending", scope: JSON.stringify({ taskId: "collect" }), scopeHash: "g5", reason: null }],
  });
  assert.match(pending.html, /任务确认/);
});

test("workflow conversations hand decided records to the sidebar", () => {
  const approved = { id: "g5", gate: "G5:collect", version: 7, status: "approved", scope: JSON.stringify({ taskId: "collect" }), scopeHash: "g5", reason: "可以" };
  // 对话里不收确认记录时，已决定的确认不再占一行；待确认卡照常停靠在对话里。
  assert.equal(setup({ placement: "conversation", records: false, decisions: [approved] }).html, "");
  assert.match(setup({ placement: "conversation", records: false, decisions: [{ ...approved, status: "pending" }] }).html, /任务确认/);
  // 专家团对话保持原样：确认记录仍收在对话里。
  assert.match(setup({ placement: "conversation", decisions: [approved] }).html, /确认记录（1）/);
  // 右侧栏的记录区只收确认记录，不带结束按钮；历史计划不再展示。
  const sidebar = setup({ placement: "records", decisions: [approved], previousPlans: [{ version: 6, summary: "旧计划", tasks: [] }] });
  assert.match(sidebar.html, /确认记录（1）/);
  assert.doesNotMatch(sidebar.html, /历史计划|计划 v6/);
  assert.doesNotMatch(sidebar.html, /暂无待确认事项|结束本轮研究/);
  // 只有改版过的计划、没有已决定的确认时，记录区整体不渲染。
  assert.equal(setup({ placement: "records", previousPlans: [{ version: 6, summary: "旧计划", tasks: [] }] }).html, "");
  assert.equal(setup({ placement: "records" }).html, "");
});

test("proposal plan delivery shows registered conclusions and the actual files, not the task schedule", () => {
  const scope = {
    plan: {
      summary: "",
      version: 7,
      tasks: [{
        id: "collect",
        kind: "human",
        brief: "列出三条观察。",
        outputs: ["notes/points.md"],
        dependsOn: [],
        artifacts: [{ path: "notes/points.md", sha256: "a".repeat(64), bytes: 3 }],
      }],
    },
    claims: [
      { id: "c1", text: "该方法在 3 个基线上均优于对照。", support: "experiment", source: "runs/exp-1", location: "表 2" },
      { id: "c2", text: "跨领域迁移仍有待验证。", support: "guess", source: "研究负责人" },
    ],
    runs: [],
  };
  // G4 已改为逻辑节点自动交付；提案模式的交付门仍是 G3，由用户确认实验方案。
  const app = setup({ workflow: "proposal", decisions: [{ id: "g3", gate: "G3", version: 7, status: "pending", scope: JSON.stringify(scope), scopeHash: "g3hash", reason: null }] });
  // 批准绑定的是结论：先看到登记过的结论及其证据强度，再决定是否批准。
  assert.match(app.html, /研究结论（2）/);
  assert.match(app.html, /该方法在 3 个基线上均优于对照。/);
  assert.match(app.html, /有实验证据 · runs\/exp-1 · 表 2/);
  assert.match(app.html, /推测性结论 · 研究负责人/);
  // 批准前就能看到实际交付物；3 字节的占位文件不再藏在任务摘要后面。
  assert.match(app.html, /交付文件（1 份 · 3 B）/);
  assert.match(app.html, /notes\/points\.md/);
  assert.doesNotMatch(app.html, /aaaaaaaaaaaaaaaa/);
  // 步骤安排属于计划阶段和执行过程，交付确认不重复一遍。
  assert.doesNotMatch(app.html, /查看任务安排/);
  assert.doesNotMatch(app.html, /本次交付覆盖/);
  assert.doesNotMatch(app.html, /列出三条观察/);
});

test("run authorization separates resource approval from actually starting the experiment", () => {
  const app = setup();
  const scope = JSON.stringify({ command: "orx run exp-1", options: { backend: "local", host: "本机" } });
  const base = { id: "d", version: 7, scope, scopeHash: "hash", status: "pending", reason: null };
  const g2 = app.renderGate({ ...base, id: "g2", gate: "G2" });
  assert.match(g2, /实验资源与权限/);
  assert.match(g2, /批准资源与权限/);
  assert.match(g2, /只批资源不会开跑/);
  const g3 = app.renderGate({ ...base, id: "g3", gate: "G3" });
  assert.match(g3, /实验运行确认/);
  assert.match(g3, /批准并开跑/);
  assert.match(g3, /需与「资源与权限」授权一同完成才会开跑/);
  assert.match(g3, /orx run exp-1/, "第二张卡仍展示真实命令");
  // 方案评审（无运行命令）保持另一套语义：只批方案，不授权运行。
  const proposal = app.renderGate({ ...base, id: "g3-plan", gate: "G3", scope: JSON.stringify({ summary: "方案" }) });
  assert.match(proposal, /实验方案确认/);
  assert.match(proposal, /批准实验方案/);
  assert.match(proposal, /此项确认不授权运行实验/);
});
