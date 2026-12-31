import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { overwriteGetLocale } from "../src/paraglide/runtime.js";
overwriteGetLocale(() => "zh-CN");
import { researchConversationStatus } from "../src/researchConversationStatus.ts";

const task = (state = "running") => ({ id: "task", role: "as-literature-researcher", state, sessionId: "expert", artifacts: [], runIds: [], dependsOn: [], outputs: [], brief: "read" });
const decision = (status, version = 1, gate = "G4") => ({ id: `${gate}-${version}`, gate, status, version });
const study = (tasks = [task()], decisions = []) => ({ id: "study", sessionId: "lead", mode: "team", status: "active", plans: [{ version: 1, tasks }], decisions, claims: [] });
const status = (value, options = {}) => researchConversationStatus(value, { busy: false, stopping: false, waitingForInput: false, busySessions: new Set(), runs: [], ...options });

test("an idle lead with dispatched experts keeps the research visibly in progress", () => {
  const value = study();
  const waiting = status(value);
  assert.equal(waiting.kind, "experts");
  assert.match(waiting.label, /1 项任务处理中/);
  assert.match(waiting.placeholder, /可以补充要求或提出问题/);
  assert.equal(status(value, { busy: true }).kind, "working");
  // A live child overrides a delayed persisted task state; unrelated sessions do not.
  value.plans[0].tasks[0].state = "pending";
  assert.equal(status(value, { busySessions: new Set(["expert"]) }).kind, "experts");
  assert.equal(status(value, { busySessions: new Set(["unrelated"]) }).kind, "idle");
});

test("pending confirmation stays visible even while another expert is working", () => {
  const current = status(study([task()], [decision("pending", 1, "G5:task")]));
  assert.equal(current.kind, "confirmation");
  assert.match(current.label, /待你确认 · 1 项/);
  assert.match(current.label, /1 项专家任务处理中/);
  // 逻辑门（G1/G4）的残留待确认记录不再显示为待办。
  assert.equal(status(study([task()], [decision("pending")])).kind, "experts");
  assert.equal(status(study(), { busy: true, waitingForInput: true }).kind, "confirmation");
});

test("completion requires accepted tasks and the current plan's result confirmation", () => {
  const value = study([task("completed")]);
  assert.equal(status(value).kind, "attention");
  assert.match(status(value).label, /正在生成交付/);
  value.deliveryError = "证据日志已变化，需要重新审查";
  assert.match(status(value).label, /交付受阻.*证据日志已变化/);
  value.deliveryError = null;
  value.decisions = [decision("approved", 0)];
  assert.notEqual(status(value).kind, "complete");
  value.decisions.push(decision("approved"));
  assert.notEqual(status(value).kind, "complete");
  value.decisions.at(-1).scopeHash = "current";
  value.deliverySnapshot = { scopeHash: "current" };
  assert.equal(status(value).kind, "complete");
  value.evidenceReviewRequired = true;
  assert.equal(status(value).kind, "attention");
  value.evidenceReviewRequired = false;
  value.plans[0].tasks[0].verdict = { status: "blocked", reasons: ["Review required"] };
  assert.equal(status(value).kind, "attention");
  value.plans[0].tasks[0].verdict = null;
  assert.equal(status(value, { busy: true }).kind, "working");
  assert.equal(status(value, { busySessions: new Set(["expert"]) }).kind, "experts");
  for (const runState of ["starting", "running", "unknown"]) {
    assert.equal(status(value, { runs: [{ id: "run", status: runState }] }).kind, "experts");
  }
  assert.equal(status(value, { runs: [{ id: "run", status: "done" }] }).kind, "complete");
  value.plans[0].tasks.push(task("pending"));
  assert.notEqual(status(value).kind, "complete");
});

test("routed proposal studies use G3 confirmation without implying experiment execution", () => {
  const value = study([task("completed")], [decision("approved", 1, "G4")]);
  value.plans[0].workflow = "proposal";
  assert.notEqual(status(value).kind, "complete");
  value.decisions.push(decision("approved", 1, "G3"));
  value.decisions.at(-1).scopeHash = "proposal";
  value.deliverySnapshot = { scopeHash: "proposal" };
  assert.equal(status(value).kind, "complete");
});

test("legacy approved studies without deliverySnapshot display as completed unless snapshot mismatches", () => {
  const legacy = study([task("completed")], [{ ...decision("approved", 1, "G4"), scopeHash: "legacy-scope" }]);
  const result = status(legacy);
  assert.equal(result.kind, "complete");
  assert.match(result.label, /本轮研究已完成/);
  assert.doesNotMatch(result.label, /查看成果/);

  legacy.deliverySnapshot = { scopeHash: "other" };
  assert.equal(status(legacy).kind, "attention");

  const legacyProposal = study([task("completed")], [{ ...decision("approved", 1, "G3"), scopeHash: "proposal-scope" }]);
  legacyProposal.plans[0].workflow = "proposal";
  assert.equal(status(legacyProposal).kind, "complete");
});

test("failed, stopped, unavailable, and unplanned studies never appear completed", () => {
  assert.equal(status(study([task("failed")])).kind, "attention");
  assert.equal(status(study([task("completed")], [decision("rejected")])).kind, "attention");
  assert.equal(status(study([])).kind, "idle");
  assert.match(status({ ...study(), status: "stopped" }).label, /已停止/);
  assert.equal(status({ ...study(), status: "paused" }).kind, "paused");
  assert.match(status({ ...study(), status: "paused" }).label, /已暂停/);
  const blocked = { ...study(), status: "paused", modelBlock: { sessionId: "lead", model: "provider/a", createdAt: 1 } };
  assert.equal(status(blocked).kind, "attention");
  assert.match(status(blocked).label, /模型额度已用完/);
  assert.doesNotMatch(status(blocked).label, /点击继续/);
  assert.match(status(study(), { stopping: true }).label, /停止当前回复/);
  assert.equal(status(study([task("completed")], [decision("approved")]), { unavailable: true }).kind, "attention");
});

const require = createRequire(import.meta.url);
const source = readFileSync(new URL("../src/components/ResearchConversationStatus.tsx", import.meta.url), "utf8");
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const exported = {};
import { zhMessages } from "./paraglideMock.mjs";
new Function("require", "exports", code)(id => id === "../paraglide/messages.js" ? { m: zhMessages } : require(id), exported);

test("the status is announced and offers progress navigation without a stop control", () => {
  const props = { status: status(study()), onOpen() {} };
  const html = renderToStaticMarkup(React.createElement(exported.ResearchConversationStatus, props));
  assert.match(html, /role="status"/);
  assert.match(html, /1 项任务处理中/);
  assert.match(html, /<button/);
  assert.doesNotMatch(html, /停止/);
  const nonInteractive = renderToStaticMarkup(React.createElement(exported.ResearchConversationStatus, { status: props.status }));
  assert.doesNotMatch(nonInteractive, /<button/);
});

test("an awaiting human task points at the form instead of a checklist that may live in the sidebar", () => {
  // 工作流对话的主对话不再有任务清单：提交框停靠在输入框上方，提示不再指向「研究清单」。
  const value = study([{ ...task("completed"), id: "done" }, { id: "pick", role: "", kind: "human", state: "awaiting", sessionId: null, brief: "挑一张图", dependsOn: ["done"], outputs: ["pick.md"], artifacts: [], runIds: [] }]);
  const current = status(value);
  assert.equal(current.kind, "confirmation");
  assert.match(current.label, /等你完成一项/);
  assert.doesNotMatch(current.label, /研究清单/);
});
