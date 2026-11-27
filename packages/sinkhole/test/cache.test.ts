import { describe, expect, it } from 'vitest';
import { cacheKey, DnsCache, MAX_NEGATIVE_TTL, MIN_TTL } from '../src/cache.js';
import { decode, encode } from '../src/packet.js';

function answer(name: string, ttl: number, id = 1): Buffer {
  return encode({
    type: 'response',
    id,
    flags: 0x8180,
    questions: [{ name, type: 'A', class: 'IN' }],
    answers: [{ type: 'A', name, ttl, class: 'IN', data: '192.0.2.10' }],
  });
}

function nxdomain(name: string, soaMinimum: number): Buffer {
  return encode({
    type: 'response',
    id: 1,
    flags: 0x8183,
    rcode: 'NXDOMAIN',
    questions: [{ name, type: 'A', class: 'IN' }],
    authorities: [
      {
        type: 'SOA',
        name: 'test',
        ttl: 900,
        class: 'IN',
        data: { mname: 'ns.test', rname: 'h.test', serial: 1, refresh: 1, retry: 1, expire: 1, minimum: soaMinimum },
      },
    ],
  });
}

function clock(start = 0): { now: () => number; advance: (seconds: number) => void } {
  let t = start;
  return {
    now: () => t,
    advance: (seconds) => {
      t += seconds * 1000;
    },
  };
}

describe('DnsCache', () => {
  it('returns a stored answer with the caller ID', () => {
    const time = clock();
    const cache = new DnsCache(10, time.now);
    const key = 'a.example.test|A|IN';
    cache.set(key, answer('a.example.test', 300));

    const hit = decode(cache.get(key, 0x4242) ?? Buffer.alloc(0));
    expect(hit.id).toBe(0x4242);
    expect(hit.answers?.[0]).toEqual(expect.objectContaining({ data: '192.0.2.10' }));
  });

  it('counts TTLs down over time', () => {
    const time = clock();
    const cache = new DnsCache(10, time.now);
    cache.set('a.example.test|A|IN', answer('a.example.test', 300));

    time.advance(100);
    const hit = decode(cache.get('a.example.test|A|IN', 1) ?? Buffer.alloc(0));
    expect(hit.answers).toEqual([expect.objectContaining({ ttl: 200 })]);
  });

  it('expires an entry once its clamped lifetime has passed', () => {
    const time = clock();
    const cache = new DnsCache(10, time.now);
    cache.set('a.example.test|A|IN', answer('a.example.test', 300));

    time.advance(301);
    expect(cache.get('a.example.test|A|IN', 1)).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it('clamps very short TTLs up to the minimum', () => {
    const time = clock();
    const cache = new DnsCache(10, time.now);
    cache.set('a.example.test|A|IN', answer('a.example.test', 1));

    time.advance(MIN_TTL - 1);
    expect(cache.get('a.example.test|A|IN', 1)).toBeDefined();
    time.advance(2);
    expect(cache.get('a.example.test|A|IN', 1)).toBeUndefined();
  });

  it('caches negative answers for the SOA minimum, capped at one hour', () => {
    const time = clock();
    const cache = new DnsCache(10, time.now);
    cache.set('gone.example.test|A|IN', nxdomain('gone.example.test', 10 * 60 * 60));

    time.advance(MAX_NEGATIVE_TTL - 1);
    expect(cache.get('gone.example.test|A|IN', 1)).toBeDefined();
    time.advance(2);
    expect(cache.get('gone.example.test|A|IN', 1)).toBeUndefined();
  });

  it('does not cache SERVFAIL responses', () => {
    const cache = new DnsCache(10, () => 0);
    const servfail = encode({
      type: 'response',
      id: 1,
      flags: 0x8182,
      rcode: 'SERVFAIL',
      questions: [{ name: 'x.test', type: 'A', class: 'IN' }],
    });
    cache.set('x.test|A|IN', servfail);
    expect(cache.size).toBe(0);
  });

  it('evicts the least recently used entry when full', () => {
    const time = clock();
    const cache = new DnsCache(2, time.now);
    cache.set('a.test|A|IN', answer('a.test', 300));
    cache.set('b.test|A|IN', answer('b.test', 300));
    // Touch a, so b is now the least recently used.
    cache.get('a.test|A|IN', 1);
    cache.set('c.test|A|IN', answer('c.test', 300));

    expect(cache.size).toBe(2);
    expect(cache.get('b.test|A|IN', 1)).toBeUndefined();
    expect(cache.get('a.test|A|IN', 1)).toBeDefined();
    expect(cache.get('c.test|A|IN', 1)).toBeDefined();
  });

  it('shares one upstream call between identical concurrent queries', async () => {
    const cache = new DnsCache(10, () => 0);
    let calls = 0;
    const fetcher = async (): Promise<Buffer> => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return answer('shared.test', 300, 99);
    };

    const results = await Promise.all([
      cache.getOrFetch('shared.test|A|IN', 1, fetcher),
      cache.getOrFetch('shared.test|A|IN', 2, fetcher),
      cache.getOrFetch('shared.test|A|IN', 3, fetcher),
    ]);

    expect(calls).toBe(1);
    expect(results.map((buffer) => decode(buffer).id)).toEqual([1, 2, 3]);
  });

  it('does not cache a failed upstream call, and the next call tries again', async () => {
    const cache = new DnsCache(10, () => 0);
    await expect(cache.getOrFetch('f.test|A|IN', 1, () => Promise.reject(new Error('down')))).rejects.toThrow('down');

    const recovered = await cache.getOrFetch('f.test|A|IN', 2, () => Promise.resolve(answer('f.test', 300)));
    expect(decode(recovered).id).toBe(2);
  });
});

describe('cacheKey', () => {
  it('lowercases the name and includes type and class', () => {
    const packet = decode(answer('Mixed.Case.test', 60));
    expect(cacheKey(packet)).toBe('mixed.case.test|A|IN');
  });

  it('returns an empty key for a packet without questions', () => {
    const packet = { ...decode(answer('x.test', 60)), questions: [] };
    expect(cacheKey(packet)).toBe('');
  });
});
