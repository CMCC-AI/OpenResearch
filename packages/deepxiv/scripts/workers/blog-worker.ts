import { processBlogPreprocessingJobs } from '@/lib/papers/blog-processor';
import {
  closeDatabase,
  createLifecycle,
  envBoolean,
  envInteger,
  log,
  logError,
  sleep,
} from './runtime';

const SERVICE = 'blog-worker';
const timeZone = process.env.PIPELINE_TIME_ZONE || 'Asia/Shanghai';
const batchSize = envInteger('BLOG_WORKER_BATCH_SIZE', 1, 1, 3);
const idleMs = envInteger('BLOG_WORKER_IDLE_MS', 30_000, 1_000, 300_000);
const errorMs = envInteger('BLOG_WORKER_ERROR_MS', 60_000, 1_000, 300_000);
const runOnce = envBoolean('WORKER_RUN_ONCE', false);
const lifecycle = createLifecycle(SERVICE);

async function main(): Promise<void> {
  log(SERVICE, 'worker started', { batchSize, timeZone });

  do {
    try {
      const result = await processBlogPreprocessingJobs(batchSize);
      if (result.claimed > 0) {
        log(SERVICE, 'batch completed', { ...result });
      } else if (!runOnce) {
        await sleep(idleMs);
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
