import { m } from "../paraglide/messages.js";
import type { WorkflowDraft } from "./model.ts";

export const workflowConversationRequest = (workflow: Pick<WorkflowDraft, "name">) => m.wf_conv_request({ name: workflow.name });
/** 技能库 → 对话的交接文案：先把“做什么 / 什么时候用 / 产出什么”问清楚，
 *  建好后用 orx skills add 登记，再陪用户试一两个场景迭代。 */
export const skillConversationRequest = () => m.wf_skill_conv_request();
const handoffs = new Map<string, string>();
const keyFor = (projectId: string, sessionId: string | null) => `mobilesci.composerHandoff.${JSON.stringify([projectId, sessionId])}`;

/** Selection prepares a draft only. Sending stays a deliberate chat action. */
export function stageComposerHandoff(projectId: string, sessionId: string | null, text: string) {
  const key = keyFor(projectId, sessionId);
  handoffs.set(key, text);
  try { localStorage.setItem(key, text); } catch { /* In-memory handoff remains available. */ }
}

export function stageWorkflowConversation(projectId: string, sessionId: string | null, workflow: Pick<WorkflowDraft, "name">) {
  stageComposerHandoff(projectId, sessionId, workflowConversationRequest(workflow));
}

export function takeComposerHandoff(projectId: string, sessionId: string | null): string | null {
  const key = keyFor(projectId, sessionId);
  let text = handoffs.get(key) ?? null;
  try { text ??= localStorage.getItem(key); localStorage.removeItem(key); } catch { /* Optional storage. */ }
  handoffs.delete(key);
  return text;
}

/** 卡片请求把一句话填进会话输入框。同屏时 ChatPanel 监听事件直接落草稿并吃掉
 *  handoff；跨视图（侧栏/弹窗）时事件对不上当前会话，暂存的 handoff 由导航后的
 *  消费补上。发送仍是用户自己的动作。 */
export const composerDraftEvent = "openresearch.composer-draft";
export function requestComposerDraft(projectId: string, sessionId: string | null, text: string) {
  stageComposerHandoff(projectId, sessionId, text);
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(composerDraftEvent, { detail: { projectId, sessionId, text } }));
}
