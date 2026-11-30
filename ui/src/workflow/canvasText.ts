import { routeBranches, type WorkflowTask } from "./model.ts";

// 拖拽添加节点时 dataTransfer 里携带的数据类型，以及节点库里可拖入的类别。
// 拖拽添加专家任务时，dataTransfer 里携带 agent id 的数据类型。
export const AGENT_MIME = "application/x-orx-agent";
// 拖拽添加系统环节（G1/G4）时，携带系统节点 id。
export const SYSTEM_MIME = "application/x-orx-system-node";
// 拖拽添加条件分流节点时使用。
export const ROUTE_MIME = "application/x-orx-route-node";
// 拖拽添加阶段分组框时使用。
export const FRAME_MIME = "application/x-orx-frame-node";
// 拖拽添加人工任务 / 实验节点时使用。
export const HUMAN_MIME = "application/x-orx-human-node";
export const EXPERIMENT_MIME = "application/x-orx-experiment-node";

/** 分流卡片的说明：智能体判断显示判断标准，固定规则显示规则。 */
export function routeConditionText(task: WorkflowTask): string {
  if (!task.route) return "还没选判断方式";
  if (task.route.on === "agent") {
    const criteria = task.route.criteria?.trim();
    return criteria ? `流程管控智能体按标准判断：${criteria}` : "还没写判断标准";
  }
  const branches = routeBranches(task);
  if (task.route.on === "failure") return `任一直接前置执行失败即走「${branches[0].label}」分支`;
  return `前置结论为「${task.route.verdictIs === "blocked" ? "有问题" : "通过"}」时走「${branches[0].label}」分支`;
}
