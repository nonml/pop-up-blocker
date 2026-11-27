/** Longest pause the control API accepts, in minutes. */
export const MAX_PAUSE_MINUTES = 60;
/** Number of blocked names kept in memory for the control API. Never written to disk. */
export const RECENT_BLOCKED_SIZE = 200;

export interface Counters {
  total: number;
  blocked: number;
  cached: number;
  upstreamErrors: number;
}

/**
 * Runtime state shared by the resolver, the list reloader and the control API. Nothing here is
 * persisted, so a restart clears the counters, the pause and the recent-blocked list.
 */
export class SinkholeState {
  readonly startedAt: number;
  pausedUntil = 0;
  upstreamOk = true;
  listUpdatedAt: string | null = null;
  listCount = 0;
  readonly counters: Counters = { total: 0, blocked: 0, cached: 0, upstreamErrors: 0 };
  private readonly recent: string[] = [];

  constructor(now: number = Date.now()) {
    this.startedAt = now;
  }

  isPaused(now: number = Date.now()): boolean {
    return now < this.pausedUntil;
  }

  /** Pause pass-through for `minutes`, capped at MAX_PAUSE_MINUTES. */
  pause(minutes: number, now: number = Date.now()): void {
    const capped = Math.min(Math.max(minutes, 1), MAX_PAUSE_MINUTES);
    this.pausedUntil = now + capped * 60_000;
  }

  resume(): void {
    this.pausedUntil = 0;
  }

  recordBlocked(name: string): void {
    this.recent.push(name);
    if (this.recent.length > RECENT_BLOCKED_SIZE) this.recent.shift();
  }

  recentBlocked(): readonly string[] {
    return this.recent;
  }
}
