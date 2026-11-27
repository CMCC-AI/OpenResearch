import type { WorkflowTask } from "./model";

// 拖拽添加节点时 dataTransfer 里携带的数据类型，以及节点库里可拖入的类别。
// 拖拽添加专家任务时，dataTransfer 里携带 agent id 的数据类型。
export const AGENT_MIME = "application/x-orx-agent";
// 拖拽添加系统环节（G1/G4）时，携带系统节点 id。
export const SYSTEM_MIME = "application/x-orx-system-node";
// 拖拽添加条件分流节点时使用；阶段分组通过按钮添加，不需要拖拽 MIME。
export const ROUTE_MIME = "application/x-orx-route-node";
// 拖拽添加人工任务 / 实验节点时使用。
export const HUMAN_MIME = "application/x-orx-human-node";
export const EXPERIMENT_MIME = "application/x-orx-experiment-node";

export function routeConditionText(task: WorkflowTask): string {
  if (!task.route) return "还没设置判断依据";
  if (task.route.on === "failure") return "任一直接前置执行失败即走「成立」分支";
  return `前置结论为「${task.route.verdictIs === "blocked" ? "有问题" : "通过"}」时走「成立」分支`;
}
