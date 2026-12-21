import type { ResearchStudy } from "./research.ts";

/** 时间线里一条专家发言；`at` 取专家会话的创建时间，也就是它开口的时刻。 */
export interface ExpertTimelineEntry {
  id: string;
  taskId: string;
  sessionId: string;
  at: number;
}

/** 群聊式时间线只用于已绑定工作流的对话；专家团对话沿用主对话里的任务清单。 */
export function researchTimelineActive(study: Pick<ResearchStudy, "plans"> | null | undefined): boolean {
  return Boolean(study?.plans.at(-1)?.workflowSource);
}

/** 时间线里专家发言行的稳定定位 id：总览「在对话中查看」按它找到那一行。 */
export function expertGuestRowId(taskId: string, sessionId: string): string {
  return `expert:${taskId}:${sessionId}`;
}

/** 已经开过口的专家任务：当前计划里有会话的专家和分流节点。人工、实验节点没有会话，
 * 由主对话里的提交框和右侧栏承载；找不到会话的任务没有可信时间，不进时间线。 */
export function expertTimelineEntries(
  study: ResearchStudy,
  sessions: readonly Pick<{ id: string; createdAt: number }, "id" | "createdAt">[],
): ExpertTimelineEntry[] {
  const startedAt = new Map(sessions.map((session) => [session.id, session.createdAt]));
  return (study.plans.at(-1)?.tasks ?? []).flatMap((task) => {
    if (!task.sessionId || task.kind === "human" || task.kind === "experiment") return [];
    const at = startedAt.get(task.sessionId);
    // 任务记录没有时间字段，会话时间未知时宁可不上时间线，也不猜位置。
    if (at === undefined) return [];
    return [{ id: expertGuestRowId(task.id, task.sessionId), taskId: task.id, sessionId: task.sessionId, at }];
  });
}
