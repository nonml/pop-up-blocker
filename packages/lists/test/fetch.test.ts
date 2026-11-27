import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fetchSource } from '../src/fetch.js';
import { startFixtureServer, type FixtureServer } from './support/fixture-server.js';
import type { SourceConfig } from '../src/types.js';

let server: FixtureServer;

beforeAll(async () => {
  server = await startFixtureServer();
});

afterAll(async () => {
  await server.close();
});

function source(urls: string[], maxBytes = 1024 * 1024): Pick<SourceConfig, 'urls' | 'maxBytes'> {
  return { urls, maxBytes };
}

const plain = { allowPlainHttp: true, timeoutMs: 5_000 };

describe('fetchSource', () => {
  it('returns the body, its sha256 and the etag', async () => {
    server.routes.set('/ok.txt', { kind: 'body', body: 'a.example.test\n', etag: '"v1"' });
    const outcome = await fetchSource(source([server.url('/ok.txt')]), undefined, plain);
    expect(outcome.status).toBe('ok');
    if (outcome.status !== 'ok') return;
    expect(outcome.text).toBe('a.example.test\n');
    expect(outcome.sha256).toBe(createHash('sha256').update('a.example.test\n').digest('hex'));
    expect(outcome.etag).toBe('"v1"');
    expect(outcome.bytes).toBe(Buffer.byteLength('a.example.test\n'));
  });

  it('sends If-None-Match and returns not-modified on 304', async () => {
    server.routes.set('/cond.txt', { kind: 'body', body: 'x.example.test\n', etag: '"v2"' });
    const outcome = await fetchSource(source([server.url('/cond.txt')]), { etag: '"v2"' }, plain);
    expect(outcome.status).toBe('not-modified');
    expect(server.requests.at(-1)).toEqual({ path: '/cond.txt', ifNoneMatch: '"v2"' });
  });

  it('falls back to a mirror when the primary URL fails', async () => {
    server.routes.set('/primary-down.txt', { kind: 'error' });
    server.routes.set('/mirror-up.txt', { kind: 'body', body: 'mirror.example.test\n' });
    const outcome = await fetchSource(
      source([server.url('/primary-down.txt'), server.url('/mirror-up.txt')]),
      undefined,
      plain,
    );
    expect(outcome.status).toBe('ok');
    if (outcome.status === 'ok') expect(outcome.url).toBe(server.url('/mirror-up.txt'));
  });

  it('rejects a body larger than maxBytes', async () => {
    server.routes.set('/big.txt', { kind: 'body', body: 'a'.repeat(5000) });
    await expect(fetchSource(source([server.url('/big.txt')], 1000), undefined, plain)).rejects.toThrow(
      /exceeds 1000 bytes/,
    );
  });

  it('refuses plain http unless explicitly allowed', async () => {
    server.routes.set('/plain.txt', { kind: 'body', body: 'p.example.test\n' });
    await expect(fetchSource(source([server.url('/plain.txt')]), undefined, { timeoutMs: 5_000 })).rejects.toThrow(
      /refusing non-https URL/,
    );
  });

  it('refuses a redirect to a host that is not on the source list', async () => {
    const elsewhere = server.url('/elsewhere.txt').replace('127.0.0.1', 'localhost');
    server.routes.set('/to-other-host.txt', { kind: 'redirect', location: elsewhere });
    await expect(fetchSource(source([server.url('/to-other-host.txt')]), undefined, plain)).rejects.toThrow(
      /not an allowed host/,
    );
  });

  it('follows a redirect that stays on an allowed host', async () => {
    server.routes.set('/start.txt', { kind: 'redirect', location: '/final.txt' });
    server.routes.set('/final.txt', { kind: 'body', body: 'final.example.test\n' });
    const outcome = await fetchSource(source([server.url('/start.txt')]), undefined, plain);
    expect(outcome.status).toBe('ok');
    if (outcome.status === 'ok') expect(outcome.text).toBe('final.example.test\n');
  });

  it('reports every failed URL when all of them fail', async () => {
    await expect(fetchSource(source([server.url('/missing-a'), server.url('/missing-b')]), undefined, plain)).rejects.toThrow(
      /all URLs failed.*HTTP 404.*HTTP 404/,
    );
  });
});
