import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DnsCache } from '../src/cache.js';
import { DEFAULT_CONFIG, type SinkholeConfig } from '../src/config.js';
import { Matcher } from '../src/matcher.js';
import { encode } from '../src/packet.js';
import { loadList, MatcherHolder, nextUpdateDelay, Reloader } from '../src/reload.js';
import { SinkholeState } from '../src/state.js';

let dir: string;
let config: SinkholeConfig;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'popblock-reload-'));
  config = { ...DEFAULT_CONFIG, dataDir: dir, configDir: dir, tokenFile: join(dir, 'token'), logDir: join(dir, 'logs') };
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A stand-in for runUpdate that writes a blocklist the way the real pipeline does. */
function fakeUpdate(domains: string[], generatedAt = '2026-10-08T03:00:00.000Z') {
  return async (options: { dataDir: string }) => {
    await writeFile(join(options.dataDir, 'blocklist.txt'), `${domains.join('\n')}\n`);
    await writeFile(
      join(options.dataDir, 'blocklist.meta.json'),
      JSON.stringify({ generatedAt, count: domains.length, sources: [], blockedAncestorAllows: [] }),
    );
    return { blocklistPath: join(options.dataDir, 'blocklist.txt'), count: domains.length, sources: [], blockedAncestorAllows: [] };
  };
}

describe('nextUpdateDelay', () => {
  const window = { startHour: 3, endHour: 5 };

  it('picks a time inside the window today when it has not passed', () => {
    const now = new Date(2026, 9, 8, 1, 0, 0);
    const delay = nextUpdateDelay(window, now, () => 0);
    const target = new Date(now.getTime() + delay);
    expect(target.getHours()).toBe(3);
    expect(target.getMinutes()).toBe(0);
    expect(target.getDate()).toBe(8);
  });

  it('picks a random minute inside the window', () => {
    const now = new Date(2026, 9, 8, 1, 0, 0);
    const delay = nextUpdateDelay(window, now, () => 0.5);
    const target = new Date(now.getTime() + delay);
    expect(target.getHours()).toBe(4);
    expect(target.getMinutes()).toBe(0);
  });

  it('moves to tomorrow when today\'s window has passed', () => {
    const now = new Date(2026, 9, 8, 23, 0, 0);
    const delay = nextUpdateDelay(window, now, () => 0);
    const target = new Date(now.getTime() + delay);
    expect(target.getDate()).toBe(9);
    expect(target.getHours()).toBe(3);
  });

  it('is always positive', () => {
    const now = new Date(2026, 9, 8, 4, 59, 59);
    expect(nextUpdateDelay(window, now, () => 0.999)).toBeGreaterThan(0);
  });
});

describe('loadList', () => {
  it('returns null when no list exists yet', async () => {
    expect(await loadList(dir)).toBeNull();
  });

  it('loads the domains and the allow exceptions from the metadata', async () => {
    await writeFile(join(dir, 'blocklist.txt'), 'ads.test\n');
    await writeFile(
      join(dir, 'blocklist.meta.json'),
      JSON.stringify({ generatedAt: 'x', count: 1, sources: [], blockedAncestorAllows: ['safe.test'] }),
    );
    const loaded = await loadList(dir);
    expect(loaded?.count).toBe(1);
    expect(loaded?.matcher.isBlocked('ads.test')).toBe(true);
    expect(loaded?.matcher.isBlocked('safe.test')).toBe(false);
  });
});

describe('Reloader', () => {
  function build(update: ReturnType<typeof fakeUpdate>) {
    const holder = new MatcherHolder(Matcher.fromDomains([]));
    const cache = new DnsCache(10, () => 0);
    const state = new SinkholeState(0);
    let flushes = 0;
    const reloader = new Reloader({
      config,
      holder,
      cache,
      state,
      flushDns: () => {
        flushes++;
        return Promise.resolve();
      },
      log: () => undefined,
      update: update,
    });
    return { reloader, holder, cache, state, flushes: () => flushes };
  }

  it('swaps the matcher, clears the cache, flushes DNS and updates state', async () => {
    const { reloader, holder, cache, state, flushes } = build(fakeUpdate(['new-ads.test'], '2026-10-08T03:05:00.000Z'));
    cache.set('stale.test|A|IN', encode({ type: 'response', id: 1, flags: 0x8180, questions: [{ name: 'stale.test', type: 'A', class: 'IN' }], answers: [{ type: 'A', name: 'stale.test', ttl: 300, class: 'IN', data: '192.0.2.1' }] }));

    await reloader.rebuild();

    expect(holder.current.isBlocked('new-ads.test')).toBe(true);
    expect(cache.size).toBe(0);
    expect(flushes()).toBe(1);
    expect(state.listCount).toBe(1);
    expect(state.listUpdatedAt).toBe('2026-10-08T03:05:00.000Z');
  });

  it('shares one run between overlapping rebuild calls', async () => {
    let runs = 0;
    const update = async (options: Parameters<ReturnType<typeof fakeUpdate>>[0]) => {
      runs++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return fakeUpdate(['x.test'])(options);
    };
    const { reloader } = build(update);
    await Promise.all([reloader.rebuild(), reloader.rebuild(), reloader.rebuild()]);
    expect(runs).toBe(1);
  });

  it('keeps the old matcher when the pipeline fails', async () => {
    const failing = () => Promise.reject(new Error('no usable source'));
    const { reloader, holder } = build(failing);
    holder.current = Matcher.fromDomains(['keep.test']);
    await expect(reloader.rebuild()).rejects.toThrow(/no usable source/);
    expect(holder.current.isBlocked('keep.test')).toBe(true);
  });

  it('keeps the swap when the DNS flush fails', async () => {
    const holder = new MatcherHolder(Matcher.fromDomains([]));
    const reloader = new Reloader({
      config,
      holder,
      cache: new DnsCache(10),
      state: new SinkholeState(0),
      flushDns: () => Promise.reject(new Error('ipconfig missing')),
      log: () => undefined,
      update: fakeUpdate(['flush-test.test']),
    });
    await reloader.rebuild();
    expect(holder.current.isBlocked('flush-test.test')).toBe(true);
  });

  it('writes the extension delta after a swap, and survives a delta failure', async () => {
    const calls: string[] = [];
    const make = (delta: NonNullable<ConstructorParameters<typeof Reloader>[0]['delta']>) =>
      new Reloader({
        config: { ...config, extensionDir: 'ext-rules' },
        holder: new MatcherHolder(Matcher.fromDomains([])),
        cache: new DnsCache(10),
        state: new SinkholeState(0),
        flushDns: () => Promise.resolve(),
        log: (message) => calls.push(message),
        update: fakeUpdate(['d.test']),
        delta,
      });
    await make(() => Promise.resolve({ rules: [], dropped: 0, count: 7, generatedAt: 'x' })).rebuild();
    expect(calls).toContain('extension delta written: 7 domains');
    await make(() => Promise.reject(new Error('disk full'))).rebuild();
    expect(calls).toContain('extension delta failed: disk full');
  });
});

