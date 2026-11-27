import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DnsCache } from '../src/cache.js';
import { DohError } from '../src/doh.js';
import { Matcher } from '../src/matcher.js';
import { decode, encode, HEALTH_NAME } from '../src/packet.js';
import { Resolver, type Upstream } from '../src/resolver.js';
import { SinkholeState } from '../src/state.js';
import { aResponse, firstAnswer, makeQuery, startUdpForwarder, type UdpForwarder } from './support/dns-helpers.js';

const ADS = 'ads.example.test';
const blocked = Matcher.fromLines(`${ADS}\ntracker.test\n`);

/** Upstream stub that answers with a fixed response builder and counts calls. */
function stubUpstream(build: (wire: Buffer) => Buffer): Upstream & { calls: number } {
  const upstream = {
    calls: 0,
    query(wire: Buffer): Promise<Buffer> {
      upstream.calls++;
      return Promise.resolve(build(wire));
    },
  };
  return upstream;
}

let forwarder: UdpForwarder;

beforeAll(async () => {
  forwarder = await startUdpForwarder({ 'router.lan': '192.168.1.1', 'printer.local': '192.168.1.50' });
});

afterAll(async () => {
  await forwarder.close();
});

let state: SinkholeState;
let cache: DnsCache;

beforeEach(() => {
  state = new SinkholeState(0);
  cache = new DnsCache(100, () => 0);
});

function resolverWith(upstream: Upstream, matcher = blocked): Resolver {
  return new Resolver({
    matcher: () => matcher,
    cache,
    upstream,
    localForwarders: ['127.0.0.1'],
    state,
    forwardOptions: { port: forwarder.port, timeoutMs: 500 },
    now: () => 0,
  });
}

describe('Resolver: local answers', () => {
  it('answers the health probe name locally', async () => {
    const upstream = stubUpstream(() => {
      throw new Error('must not reach upstream');
    });
    const reply = await resolverWith(upstream).resolve(makeQuery(HEALTH_NAME));
    expect(firstAnswer(reply ?? Buffer.alloc(0))).toEqual(expect.objectContaining({ data: '127.0.0.53' }));
    expect(upstream.calls).toBe(0);
  });

  it('answers localhost locally', async () => {
    const upstream = stubUpstream(() => {
      throw new Error('must not reach upstream');
    });
    const reply = await resolverWith(upstream).resolve(makeQuery('localhost'));
    expect(firstAnswer(reply ?? Buffer.alloc(0))).toEqual(expect.objectContaining({ data: '127.0.0.1' }));
  });

  it('returns null for a message that cannot be decoded', async () => {
    const upstream = stubUpstream(() => Buffer.alloc(0));
    expect(await resolverWith(upstream).resolve(Buffer.from([0x01]))).toBeNull();
  });
});

describe('Resolver: blocking', () => {
  it('answers a blocked A query with 0.0.0.0 and counts it', async () => {
    const upstream = stubUpstream(() => {
      throw new Error('must not reach upstream');
    });
    const reply = await resolverWith(upstream).resolve(makeQuery(ADS));
    expect(firstAnswer(reply ?? Buffer.alloc(0))).toEqual(expect.objectContaining({ data: '0.0.0.0', ttl: 300 }));
    expect(state.counters).toEqual(expect.objectContaining({ total: 1, blocked: 1 }));
    expect(state.recentBlocked()).toEqual([ADS]);
  });

  it('blocks a subdomain of a listed domain', async () => {
    const upstream = stubUpstream(() => {
      throw new Error('must not reach upstream');
    });
    const reply = await resolverWith(upstream).resolve(makeQuery(`cdn.${ADS}`, 'AAAA'));
    expect(firstAnswer(reply ?? Buffer.alloc(0))).toEqual(expect.objectContaining({ data: '::' }));
  });

  it('returns NODATA for a blocked HTTPS query', async () => {
    const upstream = stubUpstream(() => {
      throw new Error('must not reach upstream');
    });
    const reply = decode((await resolverWith(upstream).resolve(makeQuery(ADS, 'HTTPS'))) ?? Buffer.alloc(0));
    expect(reply.answers).toEqual([]);
  });

  it('reads the matcher on every query, so a swapped list takes effect at once', async () => {
    let current = blocked;
    const upstream = stubUpstream((wire) => aResponse(wire, '192.0.2.7'));
    const resolver = new Resolver({
      matcher: () => current,
      cache,
      upstream,
      localForwarders: [],
      state,
      now: () => 0,
    });

    const first = await resolver.resolve(makeQuery('new-ad.test'));
    expect(firstAnswer(first ?? Buffer.alloc(0))?.data).toBe('192.0.2.7');

    current = Matcher.fromLines('new-ad.test\n');
    const second = await resolver.resolve(makeQuery('new-ad.test'));
    expect(firstAnswer(second ?? Buffer.alloc(0))?.data).toBe('0.0.0.0');
  });
});

describe('Resolver: upstream and cache', () => {
  it('forwards an allowed name upstream once, then serves it from the cache', async () => {
    const upstream = stubUpstream((wire) => aResponse(wire, '192.0.2.7'));
    const resolver = resolverWith(upstream);

    const first = await resolver.resolve(makeQuery('good.test', 'A', 1));
    const second = await resolver.resolve(makeQuery('good.test', 'A', 2));

    expect(upstream.calls).toBe(1);
    expect(decode(first ?? Buffer.alloc(0)).id).toBe(1);
    expect(decode(second ?? Buffer.alloc(0)).id).toBe(2);
    expect(state.counters.cached).toBe(1);
  });

  it('replaces an answer whose CNAME chain reaches a blocked name', async () => {
    const cloaked = cnameResponse('shop.good.test', 'tracker.test');
    const upstream = stubUpstream(() => cloaked);
    const reply = await resolverWith(upstream).resolve(makeQuery('shop.good.test'));
    expect(firstAnswer(reply ?? Buffer.alloc(0))).toEqual(expect.objectContaining({ data: '0.0.0.0' }));
    expect(state.counters.blocked).toBe(1);
  });

  it('answers SERVFAIL and records the error when upstream fails', async () => {
    const upstream: Upstream = {
      query: () => Promise.reject(new DohError('upstream down')),
    };
    const reply = decode((await resolverWith(upstream).resolve(makeQuery('down.test'))) ?? Buffer.alloc(0));
    expect(reply.rcode).toBe('SERVFAIL');
    expect(state.upstreamOk).toBe(false);
    expect(state.counters.upstreamErrors).toBe(1);
  });
});

describe('Resolver: local names and pause', () => {
  it('sends local names to the original forwarders, not upstream', async () => {
    const upstream = stubUpstream(() => {
      throw new Error('must not reach upstream');
    });
    const reply = await resolverWith(upstream).resolve(makeQuery('router.lan'));
    expect(firstAnswer(reply ?? Buffer.alloc(0))).toEqual(expect.objectContaining({ data: '192.168.1.1' }));
    expect(upstream.calls).toBe(0);
  });

  it('forwards every name, including blocked ones, while paused', async () => {
    const upstream = stubUpstream(() => {
      throw new Error('must not reach upstream while forwarders exist');
    });
    state.pause(5, 0);
    const reply = await resolverWith(upstream).resolve(makeQuery(ADS));
    // The fixture forwarder does not know ADS, so the pass-through answer is NXDOMAIN, not 0.0.0.0.
    expect(decode(reply ?? Buffer.alloc(0)).rcode).toBe('NXDOMAIN');
    expect(state.counters.blocked).toBe(0);
  });

  it('uses upstream for pass-through when no local forwarders are configured', async () => {
    const upstream = stubUpstream((wire) => aResponse(wire, '192.0.2.99'));
    state.pause(5, 0);
    const resolver = new Resolver({
      matcher: () => blocked,
      cache,
      upstream,
      localForwarders: [],
      state,
      now: () => 0,
    });
    const reply = await resolver.resolve(makeQuery(ADS));
    expect(firstAnswer(reply ?? Buffer.alloc(0))?.data).toBe('192.0.2.99');
  });
});

/** A response whose only answer is a CNAME from `name` to `target`. */
function cnameResponse(name: string, target: string): Buffer {
  return encode({
    type: 'response',
    id: 0x1234,
    flags: 0x0180,
    questions: [{ name, type: 'A', class: 'IN' }],
    answers: [{ type: 'CNAME', name, ttl: 300, class: 'IN', flush: false, data: target }],
  });
}
