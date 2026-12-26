import { existsSync } from 'node:fs';
import { backfillGitHubRepositories } from '@/lib/papers/github-discovery';
import { syncGitHubRepositoryStars } from '@/lib/papers/github-stars';
import { closeDatabase, envInteger, log, logError } from './runtime';

const SERVICE = 'github-discovery';
if (existsSync('.env')) process.loadEnvFile?.('.env');

async function main(): Promise<void> {
  const limit = envInteger('GITHUB_DISCOVERY_LIMIT', 500, 1, 5_000);
  const result = await backfillGitHubRepositories(limit);
  log(SERVICE, 'backfill completed', { ...result });
  const stars = await syncGitHubRepositoryStars();
  log(SERVICE, 'star sync completed', { ...stars });
}

main()
  .catch((error) => {
    logError(SERVICE, 'backfill failed', error);
    process.exitCode = 1;
  })
  .finally(closeDatabase);
