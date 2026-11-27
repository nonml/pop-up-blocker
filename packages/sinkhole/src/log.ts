import { mkdir, readdir, rm, appendFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Daily log files are kept this many days. */
export const LOG_RETENTION_DAYS = 7;

const LOG_NAME = /^service-(\d{4}-\d{2}-\d{2})\.log$/;

export interface Logger {
  info: (message: string) => void;
  error: (message: string) => void;
  /** Wait for pending writes. Call before exit. */
  flush: () => Promise<void>;
}

function dayStamp(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Lifecycle and error logger. It writes one file per day, `service-YYYY-MM-DD.log`, and deletes
 * files older than LOG_RETENTION_DAYS. Callers pass only lifecycle text, never query names.
 */
export async function createLogger(dir: string, now: () => Date = () => new Date()): Promise<Logger> {
  await mkdir(dir, { recursive: true });
  await pruneLogs(dir, now());

  let pending: Promise<void> = Promise.resolve();
  const write = (level: string, message: string): void => {
    const line = `${now().toISOString()} ${level} ${message}\n`;
    pending = pending
      .then(() => appendFile(join(dir, `service-${dayStamp(now())}.log`), line, 'utf8'))
      .catch(() => undefined);
    if (level === 'ERROR') process.stderr.write(line);
  };

  return {
    info: (message) => write('INFO', message),
    error: (message) => write('ERROR', message),
    flush: () => pending,
  };
}

/** Delete daily log files whose date is older than the retention window. */
export async function pruneLogs(dir: string, today: Date): Promise<string[]> {
  const cutoff = new Date(today);
  cutoff.setUTCDate(cutoff.getUTCDate() - LOG_RETENTION_DAYS);
  const cutoffStamp = dayStamp(cutoff);

  const removed: string[] = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    const match = LOG_NAME.exec(name);
    if (!match?.[1] || match[1] >= cutoffStamp) continue;
    await rm(join(dir, name), { force: true });
    removed.push(name);
  }
  return removed;
}
