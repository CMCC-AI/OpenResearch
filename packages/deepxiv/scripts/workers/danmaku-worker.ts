import {
  enqueueMissingDanmakuJobs,
  processDanmakuPreprocessingJobs,
} from '@/lib/papers/danmaku-processor';
import {
  closeDatabase,
  createLifecycle,
  envBoolean,
  envInteger,
  log,
  logError,
  sleep,
} from './runtime';

const SERVICE = 'danmaku-worker';
const timeZone = process.env.PIPELINE_TIME_ZONE || 'Asia/Shanghai';
const batchSize = envInteger('DANMAKU_WORKER_BATCH_SIZE', 1, 1, 3);
const idleMs = envInteger('DANMAKU_WORKER_IDLE_MS', 30_000, 1_000, 300_000);
const errorMs = envInteger('DANMAKU_WORKER_ERROR_MS', 60_000, 1_000, 300_000);
const backfillLimit = envInteger('DANMAKU_BACKFILL_LIMIT', 0, 0, 200);
const runOnce = envBoolean('WORKER_RUN_ONCE', false);
const lifecycle = createLifecycle(SERVICE);

async function main(): Promise<void> {
  log(SERVICE, 'worker started', { batchSize, backfillLimit, timeZone });

  do {
    try {
      const result = await processDanmakuPreprocessingJobs(batchSize);
      if (result.claimed > 0) {
        log(SERVICE, 'batch completed', { ...result });
      } else {
        let backfilled = 0;
        if (backfillLimit > 0) {
          backfilled = await enqueueMissingDanmakuJobs(backfillLimit);
          if (backfilled > 0) {
            log(SERVICE, 'backfilled missing danmaku jobs', { backfilled });
          }
        }
        if (!runOnce && backfilled === 0) {
          await sleep(idleMs);
        }
      }
    } catch (error) {
      logError(SERVICE, 'batch failed', error);
      if (runOnce) throw error;
      await sleep(errorMs);
    }
  } while (!runOnce && !lifecycle.isStopping());
}

main()
  .catch((error) => {
    logError(SERVICE, 'worker stopped with an error', error);
    process.exitCode = 1;
  })
  .finally(closeDatabase);
