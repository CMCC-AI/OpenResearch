import { m } from "./paraglide/messages.js";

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
  if (totalSeconds < 60) return m.task_timing_under_1m();
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return m.task_timing_minutes({ minutes });
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? m.task_timing_hours({ hours }) : m.task_timing_hours_minutes({ hours, minutes: rest });
}

/** 相对时刻：刚发生说「刚刚」，其余按「N 分钟前 / N 小时前」。 */
export function formatAgo(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  if (totalSeconds < 60) return m.task_timing_just_now();
  const minutes = Math.floor(totalSeconds / 60);
  if (minutes < 60) return m.task_timing_minutes_ago({ minutes });
  return m.task_timing_hours_ago({ hours: Math.floor(minutes / 60) });
}

/** 拼一句运行中任务的时间说明；开始时刻缺失或时钟倒挂时返回 null，调用方直接不显示。 */
export function formatTaskTiming({ startedAt, now, lastOutputAt }: TaskTimingInput): string | null {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now) || now < startedAt) return null;
  const elapsed = m.task_timing_elapsed({ duration: formatDuration(now - startedAt) });
  if (lastOutputAt === undefined) return elapsed;
  if (lastOutputAt === null || !Number.isFinite(lastOutputAt)) return m.task_timing_no_output({ elapsed });
  return m.task_timing_last_output({ elapsed, ago: formatAgo(now - lastOutputAt) });
}
