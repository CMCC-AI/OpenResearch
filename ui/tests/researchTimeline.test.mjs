import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import React from "react";
import ts from "typescript";
import * as research from "../src/research.ts";
import { createLiteratureDraft } from "../src/workflow/model.ts";
import { expertGuestRowId, expertTimelineEntries, researchTimelineActive } from "../src/researchTimeline.ts";

const sessions = [{ id: "lead", createdAt: 100 }, { id: "expert-a", createdAt: 130 }, { id: "expert-b", createdAt: 150 }, { id: "route-1", createdAt: 160 }];
const blank = { summary: null, artifacts: [], runIds: [] };

function study(extra = {}) {
  const tasks = createLiteratureDraft().tasks.map(task => ({ ...task, state: "pending", sessionId: null, ...blank }));
  return { id: "study", projectId: "project", sessionId: "lead", mode: "team", objective: "Compare evidence", status: "active", plans: [{ version: 1, summary: "Scope", tasks, ...extra }], decisions: [], claims: [] };
}
const spoken = entries => entries.map(entry => [entry.taskId, entry.sessionId, entry.at]);

test("only workflow-bound conversations use the group timeline", () => {
  assert.equal(researchTimelineActive(study()), false);
  assert.equal(researchTimelineActive(study({ workflowSource: { id: "saved", name: "Saved method", updatedAt: 1 } })), true);
  assert.equal(researchTimelineActive(null), false);
});

test("experts enter the timeline when their session is known; human, experiment and unstarted tasks do not", () => {
  const value = study();
  const tasks = value.plans[0].tasks;
  tasks[0] = { ...tasks[0], state: "running", sessionId: "expert-a" };
  tasks[1] = { ...tasks[1], state: "completed", sessionId: "expert-b", summary: "Done" };
  tasks[2] = { ...tasks[2], state: "running", sessionId: "missing-session" };
  tasks.push(
    { id: "pick", kind: "human", role: "", brief: "挑一张", dependsOn: [], outputs: [], state: "awaiting", sessionId: null, ...blank },
    { id: "run", kind: "experiment", role: "", brief: "跑实验", dependsOn: [], outputs: [], state: "running", sessionId: "exp-session", ...blank },
    { id: "judge", kind: "route", role: "", brief: "是否达标", dependsOn: [], outputs: [], state: "completed", sessionId: "route-1", ...blank },
  );
  const entries = expertTimelineEntries(value, sessions);
  // 时间取专家会话的创建时间；找不到会话的任务没有可信时间，不上时间线。
  assert.deepEqual(spoken(entries), [[tasks[0].id, "expert-a", 130], [tasks[1].id, "expert-b", 150], ["judge", "route-1", 160]]);
  assert.equal(new Set(entries.map(entry => entry.id)).size, entries.length, "每条发言有独立标识");
  // 总览「在对话中查看」按同一格式定位行。
  assert.deepEqual(entries.map(entry => entry.id), entries.map(entry => expertGuestRowId(entry.taskId, entry.sessionId)));
  assert.equal(expertGuestRowId("t1", "s9"), "expert:t1:s9");
  assert.deepEqual(expertTimelineEntries(study(), sessions), [], "没人开过口就没有发言");
});

test("a revised plan only speaks for its own tasks", () => {
  const value = study({ workflowSource: { id: "saved", name: "Saved method", updatedAt: 1 } });
  const retired = value.plans[0].tasks.map(task => ({ ...task, state: "completed", sessionId: `old-${task.id}` }));
  value.plans[0].tasks = value.plans[0].tasks.map(task => ({ ...task, state: "running", sessionId: `new-${task.id}` }));
  value.plans.unshift({ version: 0, summary: "Old", tasks: retired });
  const all = [...retired.map(task => ({ id: task.sessionId, createdAt: 1 })), ...value.plans.at(-1).tasks.map(task => ({ id: task.sessionId, createdAt: 200 }))];
  const entries = expertTimelineEntries(value, all);
  assert.ok(entries.length > 0);
  assert.ok(entries.every(entry => entry.sessionId.startsWith("new-")), "旧计划里专家的话不重复出现");
});

test("TaskDetails only offers 在对话中查看 for timeline tasks and passes the expert session id", () => {
  const require = createRequire(import.meta.url);
  const source = ts.transpileModule(readFileSync(new URL("../src/components/ResearchWorkflowParts.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const exported = {};
  const mocks = {
    react: { useState: (init) => [typeof init === "function" ? init() : init, () => {}], useEffect() {} },
    "../research": research,
    "../queries/invalidation": { invalidateFamilies() {} },
    "../api": {},
    "../paraglide/messages.js": {
      m: new Proxy({}, { get: (_t, key) => () => key === "rwfp_inspect_in_chat" ? "在对话中查看" : String(key) }),
    },
    "./ReadOnlyWorkspace": { useReadOnlyWorkspace: () => false },
    "./ui": { Button: ({ children, onClick }) => React.createElement("button", { onClick }, children) },
  };
  new Function("require", "exports", source)((id) => (id in mocks ? mocks[id] : require(id)), exported);
  const buttonsIn = (node) => {
    if (Array.isArray(node)) return node.flatMap(buttonsIn);
    if (!React.isValidElement(node)) return [];
    if (typeof node.type === "function") return buttonsIn(node.type(node.props));
    if (node.type === "button") return [node];
    return buttonsIn(React.Children.toArray(node.props.children));
  };
  const inspectButtons = (task) => {
    const calls = [];
    const base = study();
    const tree = exported.TaskDetails({
      study: base,
      task,
      runs: [],
      onInspectInChat: (...args) => calls.push(args),
    });
    const found = buttonsIn(tree).filter((button) => button.props.children === "在对话中查看");
    return { found, calls };
  };

  const expertTask = { ...study().plans[0].tasks[0], id: "task-1", kind: "agent", sessionId: "expert-session-1" };
  const shown = inspectButtons(expertTask);
  assert.equal(shown.found.length, 1);
  shown.found[0].props.onClick();
  assert.deepEqual(shown.calls, [["task-1", "expert-session-1"]], "回调把专家子会话 id 一起交给定位方");

  const routeShown = inspectButtons({ ...expertTask, kind: "route", sessionId: "route-session-1" });
  assert.equal(routeShown.found.length, 1, "分流判断会话同样进时间线，可定位");
  for (const task of [
    { ...expertTask, sessionId: null },
    { ...expertTask, kind: "human", sessionId: "human-session" },
    { ...expertTask, kind: "experiment", sessionId: "exp-session" },
  ]) {
    assert.equal(inspectButtons(task).found.length, 0, `kind=${task.kind} session=${task.sessionId} 不在时间线，不渲染按钮`);
  }
});
