import assert from "node:assert/strict";
import test from "node:test";

import {
  stagePendingWorkflowUse,
  peekPendingWorkflowUse,
  clearPendingWorkflowUse,
  homeWorkflowDefaults,
} from "../src/workflow/pendingUse.ts";

function withFakeStorage(fn) {
  const previous = globalThis.localStorage;
  const values = new Map();
  globalThis.localStorage = {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: (key) => { values.delete(key); },
  };
  try {
    fn(values);
  } finally {
    if (previous === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = previous;
  }
}

test("pending workflow marker stays intact across repeated reads (StrictMode) and clears explicitly", () => {
  withFakeStorage((values) => {
    stagePendingWorkflowUse({ id: "wf-1", name: "示例流程" });
    assert.deepEqual(peekPendingWorkflowUse(), { draftId: "wf-1", name: "示例流程" });
    assert.deepEqual(peekPendingWorkflowUse(), { draftId: "wf-1", name: "示例流程" });
    assert.equal(values.size, 1);

    clearPendingWorkflowUse();
    assert.equal(values.size, 0);
    assert.equal(peekPendingWorkflowUse(), null);

    values.set("mobilesci.pendingWorkflowUse", "{broken");
    assert.equal(peekPendingWorkflowUse(), null);
    assert.equal(values.size, 1);
    clearPendingWorkflowUse();
    assert.equal(values.size, 0);

    values.set("mobilesci.pendingWorkflowUse", JSON.stringify({ draftId: 1 }));
    assert.equal(peekPendingWorkflowUse(), null);
    clearPendingWorkflowUse();
    assert.equal(values.size, 0);
  });
});

test("homeWorkflowDefaults lets the explicit handoff win over stale normal stash, then falls back to stash", () => {
  const pending = { draftId: "wf-1", name: "示例流程" };
  const normalStash = { workMode: "normal", workflowDraftId: null };
  assert.deepEqual(homeWorkflowDefaults(normalStash, pending), { workMode: "workflow", workflowDraftId: "wf-1" });

  // 模拟在首页切换项目导致 ProjectsHome 换 key 重挂载（新 stashKey 尚未有记录），预选仍保持。
  const nextProjectDefaults = homeWorkflowDefaults(undefined, pending);
  assert.deepEqual(nextProjectDefaults, { workMode: "workflow", workflowDraftId: "wf-1" });

  // 用户手动改动后清掉 pending，后续回退到当前项目的 stash。
  const stashAfterManualPick = { workMode: "team", workflowDraftId: null };
  assert.deepEqual(homeWorkflowDefaults(stashAfterManualPick, null), { workMode: "team", workflowDraftId: null });
  assert.deepEqual(homeWorkflowDefaults(undefined, null), { workMode: "normal", workflowDraftId: null });
  assert.deepEqual(homeWorkflowDefaults({ workMode: "workflow", workflowDraftId: "wf-old" }, null), {
    workMode: "workflow",
    workflowDraftId: "wf-old",
  });
});
