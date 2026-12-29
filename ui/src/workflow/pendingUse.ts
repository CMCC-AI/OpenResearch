import type { WorkMode } from "../components/WorkModeSwitch";

/** 编辑器点了「在对话中使用」但还没有目标会话时，先把工作流记成待用标记；
 * 新对话首页（/projects）读到后预选工作流模式，首条消息发送时才真正绑定并锁定。 */

export interface PendingWorkflowUse {
  draftId: string;
  name: string;
}

const KEY = "mobilesci.pendingWorkflowUse";

export function stagePendingWorkflowUse(workflow: { id: string; name: string }) {
  try { localStorage.setItem(KEY, JSON.stringify({ draftId: workflow.id, name: workflow.name })); } catch { /* 隐私模式等场景忽略 */ }
}

/** 读出并清除标记；只由 /projects 的 ProjectsPage 消费一次，避免中途挂载的 ChatPanel 抢走又随跳转丢失。 */
export function takePendingWorkflowUse(): PendingWorkflowUse | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    localStorage.removeItem(KEY);
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const { draftId, name } = parsed as Record<string, unknown>;
      if (typeof draftId === "string" && typeof name === "string") return { draftId, name };
    }
  } catch { /* 坏数据按没有标记处理 */ }
  return null;
}

/** 首页工作流预选初值：本次「在对话中使用」带进来的待选工作流优先于首页残留的普通模式 stash；
 * 用户在首页已输入的目标文本与附件不在此处，仍按原 stash 保留。 */
export function homeWorkflowDefaults(
  stash: { workMode?: WorkMode; workflowDraftId?: string | null } | undefined,
  pending: PendingWorkflowUse | null | undefined,
): { workMode: WorkMode; workflowDraftId: string | null } {
  if (pending) return { workMode: "workflow", workflowDraftId: pending.draftId };
  return {
    workMode: stash?.workMode ?? "normal",
    workflowDraftId: stash?.workflowDraftId ?? null,
  };
}
