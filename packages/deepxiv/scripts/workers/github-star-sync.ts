import { existsSync } from 'node:fs';
import { syncGitHubRepositoryStars } from '@/lib/papers/github-stars';
import { closeDatabase, envInteger, log, logError } from './runtime';

const SERVICE = 'github-star-sync';
if (existsSync('.env')) process.loadEnvFile?.('.env');

async function main(): Promise<void> {
  const limit = envInteger('GITHUB_STAR_SYNC_LIMIT', 60, 1, 500);
  const result = await syncGitHubRepositoryStars(limit);
  log(SERVICE, 'sync completed', { ...result });
}

main()
  .catch((error) => {
    logError(SERVICE, 'sync failed', error);
    process.exitCode = 1;
  })
  .finally(closeDatabase);
