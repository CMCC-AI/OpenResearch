import { processPdfDownloadJobs } from '@/lib/papers/pdf-download-worker';
import {
  closeDatabase,
  createLifecycle,
  envBoolean,
  envInteger,
  log,
  logError,
  sleep,
} from './runtime';

const SERVICE = 'pdf-worker';
const timeZone = process.env.PIPELINE_TIME_ZONE || 'Asia/Shanghai';
const batchSize = envInteger('PDF_WORKER_BATCH_SIZE', 2, 1, 5);
const idleMs = envInteger('PDF_WORKER_IDLE_MS', 15_000, 1_000, 300_000);
const errorMs = envInteger('PDF_WORKER_ERROR_MS', 30_000, 1_000, 300_000);
const runOnce = envBoolean('WORKER_RUN_ONCE', false);
const lifecycle = createLifecycle(SERVICE);

async function main(): Promise<void> {
  log(SERVICE, 'worker started', { batchSize, timeZone });

  do {
    try {
      const result = await processPdfDownloadJobs(batchSize);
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
