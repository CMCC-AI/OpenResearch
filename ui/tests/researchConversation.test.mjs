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
import * as research from "../src/research.ts";
import { researchTimelineActive } from "../src/researchTimeline.ts";
import { activePath } from "../src/transcriptTree.ts";
import { sha256Hex } from "../src/product/sha256.ts";
import { createLiteratureDraft } from "../src/workflow/model.ts";
import { formatTaskTiming } from "../src/taskTiming.ts";
import * as useNowModule from "../src/useNow.ts";
const require = createRequire(import.meta.url);
const code = ts.transpileModule(readFileSync(new URL("../src/components/ResearchConversation.tsx", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const message = (id, role, text, parentId = null, createdAt = 1) => ({ id, role, parts: [{ id: `${id}-part`, type: "text", text }], parentId, createdAt });
/** 默认是专家团对话（未绑定工作流），主对话沿用任务清单；`workflow` 为真时按群聊时间线展示。 */
function fixture({ workflow = false } = {}) {
  const tasks = createLiteratureDraft().tasks.map(task => ({ ...task, state: "pending", sessionId: null, summary: null, artifacts: [], runIds: [] }));
  tasks[0] = { ...tasks[0], state: "running", sessionId: "expert-a" };
  tasks[1] = { ...tasks[1], state: "running", sessionId: "expert-b" };
  return { id: "study", projectId: "project", sessionId: "lead", mode: "team", objective: "Compare evidence", status: "active", plans: [{ version: 1, ...(workflow ? { workflow: "literature", workflowSource: { id: "saved", name: "Saved method", updatedAt: 1 } } : {}), summary: "Scope", tasks }], decisions: [{ id: "scope", gate: "G1", version: 1, status: "approved", scopeHash: "scope" }], claims: [] };
}
function load({ histories = {}, file = { content: "Report", binary: false, truncated: false } } = {}) {
  const exported = {}, readers = [];
  const mocks = {
    "../api": { artifactUrl: (project, path) => `/${project}/${path}`, getArtifactFileText: async () => file, interruptChat: async () => ({ ok: true }), reopenHumanTask: async () => ({ ok: true }) },
    "@tanstack/react-query": { useQuery: options => { readers.push(options); return { data: file, isPending: false, refetch() {} }; } },
    "../queries/client": { workspaceKey: (...parts) => parts, queryClient: { invalidateQueries() {} } },
    "../queries/chatStore": { useChatState: (_, id) => [{ messagesBySession: { [id]: histories[id] ?? [] }, activeLeafBySession: { [id]: histories[id]?.at(-1)?.id }, busySessions: new Set([id]) }, () => {}, { isPending: false }] },
    "../transcriptTree": { activePath }, "../research": research, "../researchTimeline": { researchTimelineActive },
    "../taskTiming": { formatTaskTiming }, "../useNow": useNowModule,
    "../workflow/agentAvatar": { agentAvatarSrc: id => `/avatars/${id}.png` },
    "../product/sha256": { sha256Hex },
    "./ReadOnlyWorkspace": { useReadOnlyWorkspace: () => null }, "./ResearchPanel": { ResearchPanel: ({ placement, sessionId, records }) => React.createElement("div", { "data-confirmation-placement": placement, "data-records": records }, sessionId) },
    "./ResearchWorkflow": { HumanSubmitForm: ({ task }) => React.createElement("textarea", { "data-human-submit": task.id }) },
    "./ResearchWorkflowParts": { HumanSubmitForm: ({ task }) => React.createElement("textarea", { "data-human-submit": task.id }) },
    "./Md": { Md: ({ text }) => React.createElement("span", null, text) },
    "./ui": { Button: ({ active, variant, size, children, ...props }) => React.createElement("button", props, children), ButtonLink: ({ children, href }) => React.createElement("a", { href }, children), Spinner: () => null },
    "../paraglide/messages.js": { m: zhMessages },
  };
  new Function("require", "exports", code)(id => id in mocks ? mocks[id] : require(id), exported);
  const renderMessage = (message, sessionId) => React.createElement("span", { "data-session": sessionId }, message.parts.filter(part => part.type === "text").map(part => part.text).join(""));
  const render = study => renderToStaticMarkup(React.createElement(exported.ResearchConversation, { projectId: "project", study, renderMessage }));
  const speech = (task, study, extra = {}) => renderToStaticMarkup(React.createElement(exported.ExpertSpeechRow, { projectId: "project", study, task, renderMessage, ...extra }));
  return { render, speech, readers, file };
}

test("parallel experts keep their persisted identity and branch; dispatch instructions never enter the visible process", () => {
  const app = load({ histories: {
    "expert-a": [message("a-user", "user", "PRIVATE_DISPATCH"), message("a-work", "assistant", "First expert work", "a-user")],
    "expert-b": [message("b-user", "user", "PRIVATE_DISPATCH"), message("b-work", "assistant", "Second expert work", "b-user")],
  } });
  const html = app.render(fixture());
  assert.match(html, /工作流/); assert.match(html, /First expert work/); assert.match(html, /Second expert work/);
  assert.match(html, /data-expert-message-id="a-work"/); assert.match(html, /data-session="expert-b"/);
  assert.doesNotMatch(html, /PRIVATE_DISPATCH/);
  assert.match(html, /data-confirmation-placement="conversation"/);
  assert.doesNotMatch(html, /下载已确认研究包/);
});


test("the conversation never offers a confirmed package download", () => {
  const app = load(), study = fixture();
  study.deliverySnapshot = { scopeHash: "delivery" };
  study.decisions.push({ gate: "G4", version: 1, status: "pending", scopeHash: "delivery" });
  assert.doesNotMatch(app.render(study), /下载已确认研究包/);
  study.decisions.at(-1).status = "approved";
  assert.doesNotMatch(app.render(study), /下载已确认研究包/);
  study.evidenceReviewRequired = true;
  assert.doesNotMatch(app.render(study), /下载已确认研究包/);
  study.evidenceReviewRequired = false;
  study.decisions.at(-1).version = 0;
  assert.doesNotMatch(app.render(study), /下载已确认研究包/);
});

test("inline artifact readers verify accepted bytes and reject a later mutable file", async () => {
  const file = { content: "Accepted report\n", binary: false, truncated: false };
  const app = load({ file }), study = fixture();
  const artifact = { path: "writing/review.md", sha256: await sha256Hex(new TextEncoder().encode(file.content)), bytes: file.content.length };
  study.plans[0].tasks[0].artifacts = [artifact];
  const html = app.render(study);
  assert.doesNotMatch(html, /文件指纹/);
  assert.doesNotMatch(html, new RegExp(artifact.sha256));
  assert.doesNotMatch(html, /验收 SHA-256/);
  const reader = app.readers.find(item => item.queryKey.includes(artifact.sha256));
  assert.ok(reader);
  await reader.queryFn({ signal: new AbortController().signal });
  file.content = "A different report";
  await assert.rejects(reader.queryFn({ signal: new AbortController().signal }), /验收版本不一致/);
});

test("running experts expand by default while finished ones stay collapsed until opened", () => {
  const app = load(), study = fixture();
  study.plans[0].tasks[2] = { ...study.plans[0].tasks[2], state: "completed", summary: "Finished deliverable summary", artifacts: [], runIds: [] };
  const html = app.render(study);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /aria-expanded="false"/);
  assert.doesNotMatch(html, /Finished deliverable summary/);
});

test("a long route basis wraps under the title instead of crowding the row header", () => {
  const app = load(), study = fixture();
  const basis = "依据 data/selected-version.json（sha256 前 12 位 6008e3b04b4e，已复核一致）：study_design.type=paired_control，分组列可解析。";
  study.plans[0].tasks[2] = { ...study.plans[0].tasks[2], state: "completed", kind: "route", role: "", sessionId: "judge", summary: null, artifacts: [], runIds: [], route: { on: "agent", criteria: "看研究设计", branches: [{ id: "paired", label: "配对设计" }] }, routeDecision: { outcome: "matched", branch: "paired", basis, decidedAt: 1 } };
  const html = app.render(study);
  // 状态位（宽屏在右、窄屏在标题下）只放「走了哪条分支」；长依据不挤进行首，另起一行、允许换行。
  const statusSlots = [...html.matchAll(/<span[^>]*role="status"[^>]*>([^<]*)<\/span>/g)].map(match => match[1]);
  assert.deepEqual(statusSlots.filter(text => text.includes("配对设计")), ["已继续「配对设计」", "已继续「配对设计」"]);
  assert.ok(statusSlots.every(text => !text.includes("6008e3b04b4e")));
  assert.match(html, /<span class="[^"]*break-words[^"]*leading-relaxed[^"]*">依据 data\/selected-version\.json（sha256 前 12 位 6008e3b04b4e，已复核一致）：study_design\.type=paired_control，分组列可解析。<\/span>/);
});

test("awaiting human tasks open their submission form inline; pending ones stay closed", () => {
  const app = load(), study = fixture();
  study.plans[0].tasks.push({ id: "pick-final-figure", kind: "human", state: "awaiting", role: "", brief: "从三张候选图里挑最终用的那张，附一句挑选理由。", dependsOn: ["draft-figures"], outputs: ["choices/final-figure.md"], sessionId: null, summary: null, artifacts: [], runIds: [] });
  const html = app.render(study);
  assert.match(html, /data-human-submit="pick-final-figure"/);
  assert.match(html, /人工任务/);
  const idleApp = load(), idle = fixture();
  idle.plans[0].tasks.push({ id: "later-step", kind: "human", state: "pending", role: "", brief: "还没轮到这一步。", dependsOn: ["pick-final-figure"], outputs: [], sessionId: null, summary: null, artifacts: [], runIds: [] });
  assert.doesNotMatch(idleApp.render(idle), /data-human-submit/);
});

test("a plan that has not started folds its checklist into one line instead of repeating the gate status", () => {
  const app = load(), study = fixture();
  study.plans[0].tasks = study.plans[0].tasks.map(task => ({ ...task, state: "pending", sessionId: null, summary: null, reworkCount: 0 }));
  // G1 是逻辑节点：残留的待确认记录不再渗进清单行。
  study.decisions = [{ id: "scope", gate: "G1", version: 1, status: "pending", scopeHash: "scope" }];
  const html = app.render(study);
  const count = study.plans[0].tasks.length;
  // 摘要一行说清「有几个步骤、走到哪」，名单默认收起。
  assert.match(html, /<details[^>]*class="group min-w-0/);
  assert.match(html, new RegExp(`<summary[^>]*>[\\s\\S]*?${count} 个步骤 · 尚未开始[\\s\\S]*?</summary>`));
  assert.ok(html.indexOf(`${count} 个步骤`) < html.indexOf("data-research-task-list"));
  // 研究目标就是上方用户消息，不再在卡片里重复一遍。
  assert.doesNotMatch(html, /Compare evidence/);
  assert.doesNotMatch(html, /个步骤已结束/);
});

test("pending confirmations render above the expert checklist", () => {
  const app = load();
  const html = app.render(fixture());
  const confirmation = html.indexOf("data-confirmation-placement");
  const list = html.indexOf("data-research-task-list");
  assert.ok(confirmation >= 0);
  assert.ok(list >= 0);
  assert.ok(confirmation < list);
});

test("an undelivered study keeps every task row collapsed with no result block", () => {
  const app = load(), study = fixture();
  study.plans[0].tasks[2] = { ...study.plans[0].tasks[2], state: "completed", summary: "Mid-chain summary", artifacts: [], runIds: [] };
  const html = app.render(study);
  assert.doesNotMatch(html, /aria-label="研究成果"/);
  assert.doesNotMatch(html, /Mid-chain summary/);
});

test("a delivered study mounts no outcome card in either conversation mode", () => {
  const app = load();
  for (const workflow of [false, true]) {
    const study = fixture({ workflow });
    const leaf = study.plans[0].tasks.at(-1);
    study.plans[0].tasks[study.plans[0].tasks.length - 1] = { ...leaf, state: "completed", summary: "Final packaged conclusion", artifacts: [], runIds: [] };
    study.deliverySnapshot = { scopeHash: "delivery", archive: { formatVersion: 1, sha256: "archive", bytes: 0, manifestSha256: "manifest" } };
    study.decisions.push({ id: "g4", gate: "G4", version: 1, status: "approved", scopeHash: "delivery" });
    study.claims = [{ id: "c1", text: "干预后 6 种代谢物显著升高。", support: "experiment", source: "exp-stats 受管运行", location: "运行日志 ST-05 段" }];
    const html = app.render(study);
    assert.doesNotMatch(html, /aria-label="研究成果"/);
    assert.doesNotMatch(html, /data-outcome-conclusion|data-outcome-claims/);
    assert.doesNotMatch(html, /查看成果|其他文件|已通过独立复核/);
  }
});

test("a workflow conversation keeps its checklist, header, progress and records out of the chat", () => {
  const app = load({ histories: {
    "expert-a": [message("a-user", "user", "PRIVATE_DISPATCH"), message("a-work", "assistant", "First expert work", "a-user")],
    "expert-b": [message("b-user", "user", "PRIVATE_DISPATCH"), message("b-work", "assistant", "Second expert work", "b-user")],
  } });
  const study = fixture({ workflow: true });
  const html = app.render(study);
  // 专家的话在时间线里，过程与确认记录在右侧栏：主对话不再铺清单、标题、进度条。
  assert.doesNotMatch(html, /data-research-task-list/);
  assert.doesNotMatch(html, /个步骤已结束|研究步骤完成情况/);
  assert.doesNotMatch(html, /Saved method/);
  assert.doesNotMatch(html, /data-expert-message-id/);
  assert.doesNotMatch(html, /PRIVATE_DISPATCH/);
  // 没有待办时整块不出现，确认面板也不占一行。
  assert.equal(html, "");
  // 有待确认时确认卡照常停靠，面板在对话里不再收确认记录。
  study.decisions.push({ id: "g5", gate: "G5:some-task", version: 1, status: "pending", scope: "{}", scopeHash: "g5" });
  const pending = app.render(study);
  assert.match(pending, /data-confirmation-placement="conversation"/);
  assert.match(pending, /data-records="false"/);
  assert.doesNotMatch(pending, /data-research-task-list/);
});

test("a workflow conversation with nothing to act on takes no space", () => {
  const app = load(), study = fixture({ workflow: true });
  study.plans[0].tasks = study.plans[0].tasks.map(task => ({ ...task, state: "pending", sessionId: null }));
  study.decisions = [];
  // 还没开跑、没有待确认、没有成果：主对话里不留空壳。
  assert.equal(app.render(study), "");
});

test("a workflow conversation keeps the human submission and pending confirmations by the composer", () => {
  const app = load(), study = fixture({ workflow: true });
  study.plans[0].tasks.push({ id: "pick-final-figure", kind: "human", state: "awaiting", role: "", brief: "从三张候选图里挑最终用的那张。", dependsOn: ["draft-figures"], outputs: ["choices/final-figure.md"], sessionId: null, summary: null, artifacts: [], runIds: [] });
  study.decisions.push({ id: "g5", gate: "G5:some-task", version: 1, status: "pending", scope: "{}", scopeHash: "g5" });
  const html = app.render(study);
  assert.match(html, /data-human-submit="pick-final-figure"/);
  assert.match(html, /data-research-action-list/);
  assert.doesNotMatch(html, /data-research-task-list/);
  assert.match(html, /data-confirmation-placement="conversation"/);
});

test("a finished expert speaks with its name and summary, keeping the transcript behind a toggle", () => {
  const app = load({ histories: {
    "expert-a": [message("a-user", "user", "PRIVATE_DISPATCH"), message("a-work", "assistant", "First expert work", "a-user")],
  } });
  const study = fixture({ workflow: true }), task = study.plans[0].tasks[0];
  study.plans[0].tasks[0] = { ...task, state: "completed", summary: "Finished summary", requiresApproval: false };
  const html = app.speech(study.plans[0].tasks[0], study, { onOpenSession() {} });
  assert.match(html, /data-expert-task-id/);
  assert.match(html, /data-speaker-name="/);
  assert.match(html, /\/avatars\//);
  assert.match(html, /产物已验收/);
  assert.match(html, /Finished summary/);
  assert.match(html, /展开全程/);
  assert.match(html, /打开专家对话/);
  // 收起时不读执行记录，派发指令不进对话。
  assert.doesNotMatch(html, /data-expert-message-id/);
  assert.doesNotMatch(html, /PRIVATE_DISPATCH/);
  // 没有打开会话的入口时不出「打开专家对话」。
  assert.doesNotMatch(app.speech(study.plans[0].tasks[0], study), /打开专家对话/);
});

test("a running expert shows one live line and opens its transcript when it asks the user something", () => {
  const histories = {
    "expert-a": [message("a-user", "user", "PRIVATE_DISPATCH"), { ...message("a-work", "assistant", "", "a-user"), parts: [{ id: "p1", type: "text", text: "先看看目录" }, { id: "p2", type: "text", text: "正在核对第 3 篇文献" }] }],
  };
  const app = load({ histories });
  const study = fixture({ workflow: true }), task = study.plans[0].tasks[0];
  const html = app.speech(task, study);
  // 只露最新一句说明，不铺全程。
  assert.match(html, /正在核对第 3 篇文献/);
  assert.doesNotMatch(html, /先看看目录/);
  assert.doesNotMatch(html, /data-expert-message-id/);
  assert.match(html, /展开全程/);
  // 专家提问时自动展开，问题卡不会藏在折叠里。
  const asking = { ...task, sessionId: "expert-ask" };
  histories["expert-ask"] = [message("q-user", "user", "PRIVATE_DISPATCH"), { ...message("q-work", "assistant", "", "q-user"), parts: [{ id: "q", type: "prompt", prompt: { kind: "question", question: "用哪套基线？", resolved: false } }] }];
  assert.match(app.speech(asking, study), /data-expert-message-id="q-work"/);
  // 还没有任何说明时给一句兜底，行高不跳。
  assert.match(app.speech({ ...task, sessionId: "expert-quiet" }, study), /正在执行…/);
});

test("a running expert also says how long it has been at it and when it last spoke", () => {
  const now = Date.now();
  const histories = {
    "expert-a": [message("a-user", "user", "PRIVATE_DISPATCH", null, now - 2 * 60_000), { ...message("a-work", "assistant", "", "a-user", now - 2 * 60_000), parts: [{ id: "p1", type: "text", text: "正在核对第 3 篇文献" }] }],
  };
  const app = load({ histories });
  const study = fixture({ workflow: true }), task = study.plans[0].tasks[0];
  // 运行中把「跑多久、最近何时开口」说清楚：卡住时一眼可辨。
  assert.match(app.speech(task, study, { startedAt: now - 5 * 60_000 }), /已运行 5 分钟 · 最近输出 2 分钟前/);
  // 一句都没说时明说「暂无输出」，不猜。
  assert.match(app.speech({ ...task, sessionId: "expert-quiet" }, study, { startedAt: now - 3 * 60_000 }), /已运行 3 分钟 · 暂无输出/);
  // 完成后与拿不到时刻时都不再报时长。
  assert.doesNotMatch(app.speech({ ...task, state: "completed" }, study, { startedAt: now - 5 * 60_000 }), /已运行/);
  assert.doesNotMatch(app.speech(task, study), /已运行/);
});

test("an expert row offers a way back to its node in the workflow overview", () => {
  const app = load(), study = fixture({ workflow: true });
  const task = study.plans[0].tasks[0];
  const html = app.speech(task, study, { onInspectInWorkflow: () => {} });
  assert.match(html, /在流程中查看/);
  // 行上带着任务 id：右侧总览按它定位节点。
  assert.match(html, new RegExp(`data-expert-task-id="${task.id}"`));
  // 没给入口时不占一行。
  assert.doesNotMatch(app.speech(task, study), /在流程中查看/);
});

test("a route decision speaks with the branch it chose and why", () => {
  const app = load(), study = fixture({ workflow: true });
  study.plans[0].tasks.push({ id: "go", brief: "写证据表", dependsOn: ["judge"], outputs: [], state: "pending", sessionId: null, summary: null, artifacts: [], runIds: [] });
  const judge = { id: "judge", kind: "route", role: "", brief: "是否达标", dependsOn: [], outputs: [], state: "completed", sessionId: "judge", summary: null, artifacts: [], runIds: [], route: { on: "agent", criteria: "看方法" }, routeDecision: { outcome: "matched", branch: "go", basis: "样本量足够", decidedAt: 1 } };
  const html = app.speech(judge, study, { onOpenSession() {} });
  assert.match(html, /已继续「写证据表」/);
  assert.match(html, /样本量足够/);
  assert.match(html, /查看判断对话/);
});

test("plan history no longer renders in the conversation", () => {
  const app = load();
  const study = fixture();
  const previous = { ...study, plans: [{ version: 1, summary: "旧计划", tasks: [] }, { ...study.plans[0], version: 2 }] };
  // 改版研究只看当前计划；运行、结束或交付后都不再给旧版计划留回看入口。
  assert.doesNotMatch(app.render(previous), /历史计划/);
  assert.doesNotMatch(app.render({ ...previous, status: "stopped" }), /历史计划/);
  assert.doesNotMatch(app.render({ ...previous, decisions: [...study.decisions, { id: "delivery", gate: "G4", version: 2, status: "approved", scopeHash: "v2" }] }), /历史计划/);
});
