import { ingestHuggingFaceDailyPapers } from '@/lib/papers/ingest';
import { syncGitHubRepositoryStars } from '@/lib/papers/github-stars';
import { evictExpiredLocalPdfs } from '@/lib/papers/pdf-retention';
import {
  closeDatabase,
  configuredScheduleMinutes,
  createLifecycle,
  currentDate,
  currentMinuteOfDay,
  envBoolean,
  envInteger,
  log,
  logError,
  sleep,
} from './runtime';

const SERVICE = 'daily-scheduler';
const timeZone = process.env.PIPELINE_TIME_ZONE || 'Asia/Shanghai';
const sourceTimeZone = process.env.PIPELINE_SOURCE_TIME_ZONE || 'UTC';
const pollMs = envInteger('SCHEDULER_POLL_MS', 30_000, 5_000, 300_000);
const retryMs = envInteger('SCHEDULER_RETRY_MS', 300_000, 30_000, 3_600_000);
const runOnStartup = envBoolean('DAILY_PIPELINE_RUN_ON_STARTUP', true);
const runOnce = envBoolean('SCHEDULER_RUN_ONCE', false);
const scheduleMinutes = configuredScheduleMinutes();
const lifecycle = createLifecycle(SERVICE);
const retentionEnabled = envBoolean('PDF_RETENTION_ENABLED', true);
const retentionDays = envInteger('PDF_RETENTION_DAYS', 90, 30, 3_650);
const retentionBatchSize = envInteger('PDF_RETENTION_BATCH_SIZE', 500, 1, 5_000);
// Number of COMPLETE UTC days to rescan before the ingestion end date. The
// scheduler runs at 08:00 Asia/Shanghai (= 00:00 UTC), when Hugging Face has
// not yet published papers for the brand-new UTC day (the API returns 400).
// We therefore ingest up to and including *yesterday* (UTC), and rescan a few
// prior days so late submissions and weekend backfill are caught idempotently.
const RESCAN_DAYS = 4;

function shiftUtcDate(date: string, days: number): string {
  const base = new Date(`${date}T00:00:00.000Z`);
  if (Number.isNaN(base.getTime())) {
    throw new Error(`Invalid date: ${date}`);
  }
  base.setUTCDate(base.getUTCDate() + days);
  return base.toISOString().slice(0, 10);
}

async function runDailyIngestion(endDate: string): Promise<void> {
  const from = shiftUtcDate(endDate, 1 - RESCAN_DAYS);
  log(SERVICE, 'daily ingestion started', { from, to: endDate });
  const result = await ingestHuggingFaceDailyPapers({ from, to: endDate });
  log(SERVICE, 'daily ingestion completed', {
    from,
    to: endDate,
    runId: result.runId,
    fetched: result.fetched,
    upserted: result.upserted,
    enqueued: result.enqueued,
  });
  try {
    const stars = await syncGitHubRepositoryStars();
    log(SERVICE, 'github star sync completed', { ...stars });
  } catch (error) {
    // GitHub is supplementary metadata; an API outage must not fail paper ingestion.
    logError(SERVICE, 'github star sync failed', error);
  }
  if (retentionEnabled) {
    const retention = await evictExpiredLocalPdfs({
      retentionDays,
      dryRun: false,
      limit: retentionBatchSize,
    });
    log(SERVICE, 'pdf retention completed', { ...retention });
  }
}

async function main(): Promise<void> {
  let lastSuccessfulDate = '';
  let retryAfter = 0;

  log(SERVICE, 'scheduler started', {
    timeZone,
    sourceTimeZone,
    schedule: process.env.DAILY_PIPELINE_TIME || '09:00',
    runOnStartup,
  });

  if (runOnStartup || runOnce) {
    const endDate = shiftUtcDate(currentDate(sourceTimeZone), -1);
    try {
      await runDailyIngestion(endDate);
      lastSuccessfulDate = endDate;
    } catch (error) {
      logError(SERVICE, 'startup ingestion failed', error);
      if (runOnce) throw error;
      retryAfter = Date.now() + retryMs;
    }
  }

  if (runOnce) return;

  while (!lifecycle.isStopping()) {
    const endDate = shiftUtcDate(currentDate(sourceTimeZone), -1);
    const scheduleReached = currentMinuteOfDay(timeZone) >= scheduleMinutes;
    if (
      endDate !== lastSuccessfulDate
      && scheduleReached
      && Date.now() >= retryAfter
    ) {
      try {
        await runDailyIngestion(endDate);
        lastSuccessfulDate = endDate;
        retryAfter = 0;
      } catch (error) {
        logError(SERVICE, 'scheduled ingestion failed', error);
        retryAfter = Date.now() + retryMs;
      }
    }
    await sleep(pollMs);
  }
}

main()
  .catch((error) => {
    logError(SERVICE, 'scheduler stopped with an error', error);
    process.exitCode = 1;
  })
  .finally(closeDatabase);
