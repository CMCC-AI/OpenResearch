import { m } from "../paraglide/messages.js";
import type { WorkflowTask } from "./model.ts";

// 拖拽添加节点时 dataTransfer 里携带的数据类型，以及节点库里可拖入的类别。
// 拖拽添加专家任务时，dataTransfer 里携带 agent id 的数据类型。
export const AGENT_MIME = "application/x-orx-agent";
// 拖拽添加条件分流节点时使用。
export const ROUTE_MIME = "application/x-orx-route-node";
// 拖拽添加阶段分组框时使用。
export const FRAME_MIME = "application/x-orx-frame-node";
// 拖拽添加人工任务 / 实验节点时使用。
export const HUMAN_MIME = "application/x-orx-human-node";
export const EXPERIMENT_MIME = "application/x-orx-experiment-node";

/** 分流卡片的说明：显示判断标准；旧数据兜底说明怎么修。 */
export function routeConditionText(task: WorkflowTask): string {
  if (!task.route) return m.wf_route_missing_config();
  if (task.route.on === "agent") {
    const criteria = task.route.criteria?.trim();
    return criteria ? m.wf_route_agent_criteria({ criteria }) : m.wf_route_criteria_empty();
  }
  return m.wf_route_legacy_fixed();
}
