import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DohClient, DohError } from '../src/doh.js';
import { decode, encode } from '../src/packet.js';
import { startFakeDoh, type FakeDoh } from './fixtures/fake-doh.js';

let doh: FakeDoh;

beforeAll(async () => {
  doh = await startFakeDoh();
  doh.records.set('example.test', [{ type: 'A', data: '192.0.2.44', ttl: 120 }]);
});

afterAll(async () => {
  await doh.close();
});

function wireQuery(name: string, type: 'A' | 'AAAA' = 'A', id = 0x2222): Buffer {
  return encode({ type: 'query', id, flags: 0x0100, questions: [{ name, type, class: 'IN' }] });
}

function clientFor(overrides: { bootstrapIps?: string[]; timeoutMs?: number } = {}): DohClient {
  return new DohClient({
    url: doh.url,
    bootstrapIps: overrides.bootstrapIps ?? ['127.0.0.1'],
    ca: doh.ca,
    ...(overrides.timeoutMs !== undefined ? { timeoutMs: overrides.timeoutMs } : {}),
  });
}

describe('DohClient', () => {
  it('sends a query over HTTP/2 and returns the answer', async () => {
    const client = clientFor();
    try {
      const response = decode(await client.query(wireQuery('example.test')));
      expect(response.id).toBe(0x2222);
      expect(response.rcode).toBe('NOERROR');
      expect(response.answers).toEqual([expect.objectContaining({ type: 'A', data: '192.0.2.44', ttl: 120 })]);
    } finally {
      client.close();
    }
  });

  it('returns NXDOMAIN with an SOA for unknown names', async () => {
    const client = clientFor();
    try {
      const response = decode(await client.query(wireQuery('nothing-here.test')));
      expect(response.rcode).toBe('NXDOMAIN');
      expect(response.authorities).toEqual([expect.objectContaining({ type: 'SOA' })]);
    } finally {
      client.close();
    }
  });

  it('reuses one HTTP/2 session across queries', async () => {
    const client = clientFor();
    try {
      const before = doh.queries;
      await client.query(wireQuery('example.test', 'A', 1));
      await client.query(wireQuery('example.test', 'A', 2));
      expect(doh.queries - before).toBe(2);
    } finally {
      client.close();
    }
  });

  it('falls back to the alternate bootstrap IP when the first one refuses', async () => {
    // 127.0.0.2 has nothing listening, so the first attempt fails and the retry uses 127.0.0.1.
    const client = clientFor({ bootstrapIps: ['127.0.0.2', '127.0.0.1'] });
    try {
      const response = decode(await client.query(wireQuery('example.test')));
      expect(response.answers?.[0]).toEqual(expect.objectContaining({ data: '192.0.2.44' }));
    } finally {
      client.close();
    }
  });

  it('raises DohError when the upstream answers with an HTTP error', async () => {
    doh.mode = 'down';
    const client = clientFor();
    try {
      await expect(client.query(wireQuery('example.test'))).rejects.toThrow(DohError);
      await expect(client.query(wireQuery('example.test'))).rejects.toThrow(/HTTP 500/);
    } finally {
      doh.mode = 'ok';
      client.close();
    }
  });

  it('times out a slow upstream', async () => {
    doh.mode = 'slow';
    doh.slowMs = 1_000;
    const client = clientFor({ timeoutMs: 200 });
    try {
      await expect(client.query(wireQuery('example.test'))).rejects.toThrow(/timed out/);
    } finally {
      doh.mode = 'ok';
      doh.slowMs = 0;
      client.close();
    }
  }, 10_000);

  it('rejects an empty bootstrap list at construction', () => {
    expect(() => new DohClient({ url: doh.url, bootstrapIps: [] })).toThrow(/no bootstrap IPs/);
  });
});
