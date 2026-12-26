import { evictExpiredLocalPdfs } from '@/lib/papers/pdf-retention';
import { closeDatabase, envBoolean, envInteger, log, logError } from './runtime';

const SERVICE = 'pdf-retention';

async function main() {
  const retentionDays = envInteger('PDF_RETENTION_DAYS', 90, 30, 3_650);
  const dryRun = !envBoolean('PDF_RETENTION_APPLY', false);
  const limit = envInteger('PDF_RETENTION_BATCH_SIZE', 500, 1, 5_000);
  const result = await evictExpiredLocalPdfs({ retentionDays, dryRun, limit });
  log(SERVICE, 'retention completed', { ...result });
}

main()
  .catch((error) => {
    logError(SERVICE, 'retention failed', error);
    process.exitCode = 1;
  })
  .finally(closeDatabase);
