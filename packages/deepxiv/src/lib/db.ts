import postgres from 'postgres';

type DatabaseClient = ReturnType<typeof postgres>;

declare global {
  var __deeplitDatabase: DatabaseClient | undefined;
}

export function isDatabaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

export function getDatabase(): DatabaseClient {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not configured');
  }

  if (!globalThis.__deeplitDatabase) {
    globalThis.__deeplitDatabase = postgres(databaseUrl, {
      max: Number(process.env.DATABASE_POOL_SIZE || 5),
      idle_timeout: 20,
      connect_timeout: 10,
      prepare: false,
    });
  }

  return globalThis.__deeplitDatabase;
}
