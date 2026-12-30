// 运行中任务的时间感：专家跑多久了、最近一次开口离现在多远。
// 纯函数、零依赖，供右侧总览与群聊时间线共用；测试直连本模块。

export interface TaskTimingInput {
  /** 任务派发时刻（专家会话创建时刻 / 实验运行创建时刻），毫秒 epoch。 */
  startedAt: number;
  /** 当前时刻，毫秒 epoch；由调用方的节拍器（useNow）提供。 */
  now: number;
  /** 最近一次输出的时刻。缺省表示这个任务没有「输出」概念（如实验节点），只报时长；
   * null 表示还在等第一句输出。 */
  lastOutputAt?: number | null;
}

/** 时长：按分钟计，超一小时带上分钟（合盖睡眠一类的长时间停滞要一眼可辨）。 */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return "不到 1 分钟";
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours} 小时` : `${hours} 小时 ${rest} 分钟`;
}

/** 相对时刻：刚发生说「刚刚」，其余按「N 分钟前 / N 小时前」。 */
export function formatAgo(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return "刚刚";
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  return `${Math.floor(minutes / 60)} 小时前`;
}

/** 拼一句运行中任务的时间说明；开始时刻缺失或时钟倒挂时返回 null，调用方直接不显示。 */
export function formatTaskTiming({ startedAt, now, lastOutputAt }: TaskTimingInput): string | null {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now) || now < startedAt) return null;
  const elapsed = `已运行 ${formatDuration(now - startedAt)}`;
  if (lastOutputAt === undefined) return elapsed;
  if (lastOutputAt === null || !Number.isFinite(lastOutputAt)) return `${elapsed} · 暂无输出`;
  return `${elapsed} · 最近输出 ${formatAgo(now - lastOutputAt)}`;
}
