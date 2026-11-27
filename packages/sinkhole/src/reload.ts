import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { runUpdate, writeDelta, type PipelineResult } from '@popblock/lists';
import type { DnsCache } from './cache.js';
import type { SinkholeConfig } from './config.js';
import { Matcher } from './matcher.js';
import type { SinkholeState } from './state.js';

/** Holds the live matcher. Replacing `current` is one assignment, so queries never see a half-built list. */
export class MatcherHolder {
  constructor(public current: Matcher) {}
}

export interface LoadedList {
  matcher: Matcher;
  count: number;
  generatedAt: string;
}

/** A list older than this is refreshed at startup. */
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Load `blocklist.txt` and its metadata from the data directory. Returns null when no list has
 * been written yet.
 */
export async function loadList(dataDir: string): Promise<LoadedList | null> {
  let text: string;
  let metaText: string;
  try {
    [text, metaText] = await Promise.all([
      readFile(join(dataDir, 'blocklist.txt'), 'utf8'),
      readFile(join(dataDir, 'blocklist.meta.json'), 'utf8'),
    ]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }

  const meta = JSON.parse(metaText) as { generatedAt: string; count: number; blockedAncestorAllows?: string[] };
  const matcher = Matcher.fromLines(text, meta.blockedAncestorAllows ?? []);
  return { matcher, count: meta.count, generatedAt: meta.generatedAt };
}

/**
 * Milliseconds from `now` until the next update time. The time is a random minute inside the
 * window, on the next day if today's has passed. `random` is injectable for tests.
 */
export function nextUpdateDelay(
  window: SinkholeConfig['updateWindow'],
  now: Date,
  random: () => number = Math.random,
): number {
  const minutesInWindow = (window.endHour - window.startHour) * 60;
  const pick = (day: Date): Date => {
    const start = new Date(day);
    start.setHours(window.startHour, 0, 0, 0);
    start.setMinutes(Math.floor(random() * minutesInWindow));
    return start;
  };

  let target = pick(now);
  if (target.getTime() <= now.getTime()) {
    const tomorrow = new Date(now);
    tomorrow.setDate(tomorrow.getDate() + 1);
    target = pick(tomorrow);
  }
  return target.getTime() - now.getTime();
}

export interface ReloaderOptions {
  config: SinkholeConfig;
  holder: MatcherHolder;
  cache: DnsCache;
  state: SinkholeState;
  /** Run after every successful swap. Windows: `ipconfig /flushdns`. */
  flushDns: () => Promise<void>;
  log: (message: string) => void;
  /** Replace the pipeline in tests. */
  update?: typeof runUpdate;
  /** Replace the extension delta writer in tests. */
  delta?: typeof writeDelta;
  now?: () => Date;
  random?: () => number;
}

export class Reloader {
  private running: Promise<PipelineResult> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly options: ReloaderOptions) {}

  /**
   * Run the pipeline and swap in the new list. A call made while an update is running shares that
   * update's result instead of starting a second one.
   */
  rebuild(): Promise<PipelineResult> {
    if (this.running) return this.running;
    this.running = this.doRebuild().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async doRebuild(): Promise<PipelineResult> {
    const { config, holder, cache, state, log } = this.options;
    const update = this.options.update ?? runUpdate;

    const result = await update({
      configDir: config.configDir,
      dataDir: config.dataDir,
      ...(config.listsDir ? { listsDir: config.listsDir } : {}),
      log,
    });

    const loaded = await loadList(config.dataDir);
    if (loaded === null) throw new Error('pipeline finished but blocklist.txt is missing');

    holder.current = loaded.matcher;
    cache.clear();
    state.listCount = loaded.count;
    state.listUpdatedAt = loaded.generatedAt;

    try {
      await this.options.flushDns();
    } catch (error) {
      log(`DNS cache flush failed: ${(error as Error).message}`);
    }

    if (config.extensionDir) {
      try {
        const delta = await (this.options.delta ?? writeDelta)({
          configDir: config.configDir,
          dataDir: config.dataDir,
          ...(config.listsDir ? { listsDir: config.listsDir } : {}),
          outDir: config.extensionDir,
        });
        log(`extension delta written: ${delta.count} domains`);
      } catch (error) {
        log(`extension delta failed: ${(error as Error).message}`);
      }
    }

    log(`list swapped: ${loaded.count} domains`);
    return result;
  }

  /**
   * Refresh now if the list is missing or older than 24 h, then schedule the daily update in the
   * configured window.
   */
  async start(): Promise<void> {
    if (await this.isStale()) {
      this.rebuild().catch((error: unknown) => {
        this.options.log(`startup update failed: ${(error as Error).message}`);
      });
    }
    this.scheduleNext();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async isStale(): Promise<boolean> {
    try {
      const info = await stat(join(this.options.config.dataDir, 'blocklist.txt'));
      const now = this.options.now?.() ?? new Date();
      return now.getTime() - info.mtimeMs > STALE_AFTER_MS;
    } catch {
      return true;
    }
  }

  private scheduleNext(): void {
    if (this.stopped) return;
    const now = this.options.now?.() ?? new Date();
    const delay = nextUpdateDelay(this.options.config.updateWindow, now, this.options.random);
    // setTimeout is limited to about 24.8 days; the window is at most daily, so this is always safe.
    this.timer = setTimeout(() => {
      this.rebuild()
        .catch((error: unknown) => {
          this.options.log(`scheduled update failed: ${(error as Error).message}`);
        })
        .finally(() => {
          this.scheduleNext();
        });
    }, delay);
    this.timer.unref();
  }
}
