import { getDatabase } from '@/lib/db';

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export interface WorkerLifecycle {
  isStopping: () => boolean;
}

export function envBoolean(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value);
}

export function envInteger(
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value)
    ? Math.min(maximum, Math.max(minimum, value))
    : fallback;
}

export function currentDate(timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function currentMinuteOfDay(timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return Number(values.hour) * 60 + Number(values.minute);
}

export function configuredSourceDate(timeZone: string): string {
  const configured = process.env.PIPELINE_SOURCE_DATE?.trim();
  if (!configured) return currentDate(timeZone);
  if (!DATE_PATTERN.test(configured)) {
    throw new Error('PIPELINE_SOURCE_DATE must use YYYY-MM-DD format');
  }
  return configured;
}

export function configuredScheduleMinutes(): number {
  const value = process.env.DAILY_PIPELINE_TIME?.trim() || '09:00';
  const match = value.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!match) {
    throw new Error('DAILY_PIPELINE_TIME must use HH:mm 24-hour format');
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

export function log(
  service: string,
  message: string,
  details: Record<string, unknown> = {},
): void {
  console.log(JSON.stringify({
    timestamp: new Date().toISOString(),
    service,
    message,
    ...details,
  }));
}

export function logError(service: string, message: string, error: unknown): void {
  const normalizedError = error instanceof Error
    ? {
        name: error.name,
        message: error.message,
        stack: error.stack,
        cause: error.cause instanceof Error ? error.cause.message : error.cause,
      }
    : { message: String(error) };
  console.error(JSON.stringify({
    timestamp: new Date().toISOString(),
    service,
    message,
    error: normalizedError,
  }));
}

export function createLifecycle(service: string): WorkerLifecycle {
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(service, 'shutdown requested', { signal });
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));
  return { isStopping: () => stopping };
}

export async function sleep(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function closeDatabase(): Promise<void> {
  await getDatabase().end({ timeout: 5 });
}
