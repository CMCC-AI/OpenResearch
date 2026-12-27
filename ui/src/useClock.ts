import { useCallback, useSyncExternalStore } from "react";

export interface ClockEnv {
  now: () => number;
  setInterval: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearInterval: (id: ReturnType<typeof setInterval>) => void;
  isHidden: () => boolean;
  onVisibilityChange: (cb: () => void) => () => void;
}

interface Bucket {
  intervalMs: number;
  value: number;
  timer: ReturnType<typeof setInterval> | null;
  listeners: Set<() => void>;
}

const defaultEnv = (): ClockEnv => ({
  now: () => Date.now(),
  setInterval: (cb, ms) => globalThis.setInterval(cb, ms),
  clearInterval: (id) => globalThis.clearInterval(id),
  isHidden: () => typeof document !== "undefined" && document.hidden === true,
  onVisibilityChange: (cb) => {
    if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
      return () => {};
    }
    document.addEventListener("visibilitychange", cb);
    return () => document.removeEventListener("visibilitychange", cb);
  },
});

/**
 * Pure, testable shared clock registry.
 * - Shares one interval timer per `intervalMs` cadence across all subscribers.
 * - Pauses every active timer while the document is hidden.
 * - Emits an immediate catch-up tick and resumes when the document becomes visible.
 */
export function createClockRegistry(env: ClockEnv = defaultEnv()) {
  const buckets = new Map<number, Bucket>();
  let detachVisibility: (() => void) | null = null;
  let totalSubscribers = 0;

  const tickBucket = (bucket: Bucket) => {
    bucket.value = env.now();
    for (const listener of bucket.listeners) listener();
  };

  const startBucketTimer = (bucket: Bucket) => {
    if (bucket.timer !== null || env.isHidden() || bucket.listeners.size === 0) return;
    bucket.timer = env.setInterval(() => tickBucket(bucket), bucket.intervalMs);
  };

  const stopBucketTimer = (bucket: Bucket) => {
    if (bucket.timer === null) return;
    env.clearInterval(bucket.timer);
    bucket.timer = null;
  };

  const handleVisibilityChange = () => {
    if (env.isHidden()) {
      for (const bucket of buckets.values()) stopBucketTimer(bucket);
      return;
    }
    const now = env.now();
    for (const bucket of buckets.values()) {
      if (bucket.listeners.size === 0) continue;
      bucket.value = now;
      for (const listener of bucket.listeners) listener();
      startBucketTimer(bucket);
    }
  };

  const ensureBucket = (intervalMs: number): Bucket => {
    let bucket = buckets.get(intervalMs);
    if (!bucket) {
      bucket = {
        intervalMs,
        value: env.now(),
        timer: null,
        listeners: new Set(),
      };
      buckets.set(intervalMs, bucket);
    }
    return bucket;
  };

  return {
    subscribe(intervalMs: number, listener: () => void): () => void {
      const bucket = ensureBucket(intervalMs);
      if (bucket.listeners.size === 0) {
        bucket.value = env.now();
      }
      bucket.listeners.add(listener);
      totalSubscribers += 1;
      if (detachVisibility === null) {
        detachVisibility = env.onVisibilityChange(handleVisibilityChange);
      }
      startBucketTimer(bucket);

      return () => {
        if (!bucket.listeners.delete(listener)) return;
        totalSubscribers -= 1;
        if (bucket.listeners.size === 0) {
          stopBucketTimer(bucket);
          buckets.delete(intervalMs);
        }
        if (totalSubscribers === 0 && detachVisibility !== null) {
          detachVisibility();
          detachVisibility = null;
        }
      };
    },
    getSnapshot(intervalMs: number): number {
      const bucket = buckets.get(intervalMs);
      return bucket ? bucket.value : 0;
    },
    activeBucketCount(): number {
      return buckets.size;
    },
    activeTimerCount(): number {
      let count = 0;
      for (const bucket of buckets.values()) {
        if (bucket.timer !== null) count += 1;
      }
      return count;
    },
  };
}

const sharedClock = createClockRegistry();
const noopSubscribe = () => () => {};
const zeroSnapshot = () => 0;

/**
 * Shared visibility-gated wall-clock hook returning epoch milliseconds.
 * When `enabled` is false, subscribes to no timer and incurs zero background cost.
 */
export function useClock(intervalMs = 1000, enabled = true): number {
  const subscribe = useCallback(
    (listener: () => void) => (enabled ? sharedClock.subscribe(intervalMs, listener) : noopSubscribe()),
    [intervalMs, enabled],
  );
  const getSnapshot = useCallback(
    () => (enabled ? sharedClock.getSnapshot(intervalMs) : 0),
    [intervalMs, enabled],
  );
  const liveNow = useSyncExternalStore(
    enabled ? subscribe : noopSubscribe,
    enabled ? getSnapshot : zeroSnapshot,
    zeroSnapshot,
  );
  return enabled && liveNow > 0 ? liveNow : Date.now();
}
