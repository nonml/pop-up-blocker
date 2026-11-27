import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ControlApi, tokenMatches } from '../src/control.js';
import { SinkholeState } from '../src/state.js';

const TOKEN = 'a'.repeat(64);
const EXTENSION_ID = 'abcdefghijklmnopabcdefghijklmnop';
const ORIGIN = `chrome-extension://${EXTENSION_ID}`;

let base: string;
let listsDir: string;
let state: SinkholeState;
let api: ControlApi;
let rebuilds: number;
let tmp: string;

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'popblock-control-'));
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

beforeEach(async () => {
  listsDir = await mkdtemp(join(tmp, 'lists-'));
  state = new SinkholeState(0);
  rebuilds = 0;
  state.listUpdatedAt = '2026-10-08T00:00:00.000Z';
  api = new ControlApi({
    port: 0,
    token: TOKEN,
    extensionId: EXTENSION_ID,
    state,
    listsDir,
    rebuild: () => {
      rebuilds++;
      return Promise.resolve();
    },
    version: '0.1.0',
    listCount: () => 42,
    now: () => 0,
  });
  await api.start();
  base = `http://127.0.0.1:${api.port}`;
});

afterEach(async () => {
  await api.stop();
});

async function call(method: string, path: string, options: { token?: string | null; origin?: string | null; body?: unknown } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  const token = options.token === undefined ? TOKEN : options.token;
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (options.origin !== null) headers.origin = options.origin ?? ORIGIN;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  return fetch(`${base}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

describe('ControlApi authentication', () => {
  it('rejects a request without a token', async () => {
    const response = await call('GET', '/status', { token: null });
    expect(response.status).toBe(401);
  });

  it('rejects a wrong token', async () => {
    const response = await call('GET', '/status', { token: 'b'.repeat(64) });
    expect(response.status).toBe(401);
  });

  it('rejects an Origin that is not the configured extension', async () => {
    const response = await call('GET', '/status', { origin: 'https://evil.example' });
    expect(response.status).toBe(403);
  });

  it('accepts the configured extension origin with the right token', async () => {
    const response = await call('GET', '/status');
    expect(response.status).toBe(200);
  });

  it('rejects any Origin when no extension ID is configured', async () => {
    await api.stop();
    api = new ControlApi({
      port: 0,
      token: TOKEN,
      extensionId: null,
      state,
      rebuild: () => Promise.resolve(undefined),
      version: '0.1.0',
      listCount: () => 0,
    });
    await api.start();
    base = `http://127.0.0.1:${api.port}`;

    const response = await call('GET', '/status');
    expect(response.status).toBe(403);
  });
});

describe('ControlApi endpoints', () => {
  it('reports status without any domain names', async () => {
    const response = await call('GET', '/status');
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual(
      expect.objectContaining({ version: '0.1.0', listCount: 42, paused: false, pausedUntil: null, upstreamOk: true }),
    );
    expect(JSON.stringify(body)).not.toContain('example');
  });

  it('pauses for the requested minutes and resumes', async () => {
    const paused = await call('POST', '/pause', { body: { minutes: 15 } });
    expect(paused.status).toBe(200);
    expect(state.isPaused(0)).toBe(true);
    expect(state.pausedUntil).toBe(15 * 60_000);

    const resumed = await call('POST', '/resume');
    expect(resumed.status).toBe(200);
    expect(state.isPaused(0)).toBe(false);
  });

  it.each([0, 61, 1.5, 'ten'])('rejects a pause of %s minutes', async (minutes) => {
    const response = await call('POST', '/pause', { body: { minutes } });
    expect(response.status).toBe(400);
    expect(state.isPaused(0)).toBe(false);
  });

  it('rejects a body that is not JSON', async () => {
    const response = await fetch(`${base}/pause`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN, 'content-type': 'application/json' },
      body: '{not json',
    });
    expect(response.status).toBe(400);
  });

  it('adds an allowed domain to the user allow list and starts an update', async () => {
    const response = await call('POST', '/allow', { body: { domain: 'Shop.Example.TEST.' } });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ allowed: 'shop.example.test', takesEffectAfterUpdate: true });
    expect(await readFile(join(listsDir, 'allow.txt'), 'utf8')).toBe('shop.example.test\n');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(rebuilds).toBe(1);
  });

  it('rejects an allow request for something that is not a hostname', async () => {
    const response = await call('POST', '/allow', { body: { domain: 'not a domain' } });
    expect(response.status).toBe(400);
  });

  it('starts an update on request', async () => {
    const response = await call('POST', '/update');
    expect(response.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(rebuilds).toBe(1);
  });

  it('returns the recent blocked names from memory', async () => {
    state.recordBlocked('ads.example.test');
    const response = await call('GET', '/blocked/recent');
    expect(await response.json()).toEqual({ names: ['ads.example.test'] });
  });

  it('returns 404 for an unknown route', async () => {
    const response = await call('GET', '/nope');
    expect(response.status).toBe(404);
  });
});

describe('tokenMatches', () => {
  it('compares tokens of equal length exactly', () => {
    expect(tokenMatches('abc', 'abc')).toBe(true);
    expect(tokenMatches('abc', 'abd')).toBe(false);
  });

  it('rejects tokens of different length', () => {
    expect(tokenMatches('abc', 'abcd')).toBe(false);
    expect(tokenMatches('', 'abc')).toBe(false);
  });
});
