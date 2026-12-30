import { useEffect, useState } from "react";

/** 「N 分钟前」这类文案的节拍器：enabled 时按 interval 刷新当前时刻。
 * 只在确实有运行中的任务时开启，避免空闲页面常驻定时器。 */
export function useNow(intervalMs: number, enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [enabled, intervalMs]);
  return now;
}
