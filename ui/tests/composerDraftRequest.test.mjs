import assert from "node:assert/strict";
import test from "node:test";
import { composerDraftEvent, requestComposerDraft, takeComposerHandoff } from "../src/workflow/conversation.ts";

test("requestComposerDraft notifies the active view and keeps the handoff for cross-view arrival", () => {
  const events = [];
  const originalWindow = globalThis.window;
  const originalCustomEvent = globalThis.CustomEvent;
  globalThis.window = { dispatchEvent: (event) => events.push(event) };
  globalThis.CustomEvent = class {
    constructor(type, options) { this.type = type; this.detail = options.detail; }
  };
  try {
    const text = "请重做受影响的任务并重新审查，完成后再次申请交付确认。";
    requestComposerDraft("proj", "lead", text);
    // 同屏：当前视图立刻收到事件，能对上会话就直接落草稿。
    assert.equal(events.length, 1);
    assert.equal(events[0].type, composerDraftEvent);
    assert.deepEqual(events[0].detail, { projectId: "proj", sessionId: "lead", text });
    // 跨视图：事件没被消费时，导航到目标会话后仍能取到同一句话。
    assert.equal(takeComposerHandoff("proj", "lead"), text);
  } finally {
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
    if (originalCustomEvent === undefined) delete globalThis.CustomEvent; else globalThis.CustomEvent = originalCustomEvent;
  }
});
