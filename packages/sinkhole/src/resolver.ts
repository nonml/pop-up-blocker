import { cacheKey, type DnsCache } from './cache.js';
import { isLocal } from './local-names.js';
import { forwardAny, type ForwardOptions } from './local-forward.js';
import type { Matcher } from './matcher.js';
import {
  blockedResponse,
  cnameTargets,
  decode,
  HEALTH_NAME,
  healthResponse,
  localhostResponse,
  servfail,
  type Packet,
} from './packet.js';
import type { SinkholeState } from './state.js';

/** Anything that can send a wire-format query upstream. The DoH client implements this. */
export interface Upstream {
  query(wire: Buffer): Promise<Buffer>;
}

export interface ResolverOptions {
  /** Read on every query, so a list swap takes effect without a restart. */
  matcher: () => Matcher;
  cache: DnsCache;
  upstream: Upstream;
  /** Original DNS servers from install time, used for local names and pause pass-through. */
  localForwarders: readonly string[];
  state: SinkholeState;
  /** Port used for plain-DNS forwarding. 53 in production. */
  forwardOptions?: ForwardOptions;
  now?: () => number;
}

/**
 * Answers one wire-format query. Order of checks:
 *   1. health probe name           → local answer (the watchdog depends on this)
 *   2. localhost                   → local answer
 *   3. pause mode                  → plain-DNS pass-through, no blocking (captive portals)
 *   4. blocked name                → sinkhole answer
 *   5. local network names         → original DHCP/static servers
 *   6. cache, then DoH upstream    → CNAME-cloak check on the upstream answer
 *
 * Pause comes before the block check. The spec says pause forwards all names, and a block
 * during a captive-portal pause would stop the portal from loading.
 */
export class Resolver {
  constructor(private readonly options: ResolverOptions) {}

  /** Returns the response, or null when the query cannot be decoded (the server then sends nothing). */
  async resolve(wire: Buffer): Promise<Buffer | null> {
    let query: Packet;
    try {
      query = decode(wire);
    } catch {
      return null;
    }

    const { state } = this.options;
    const question = query.questions?.[0];
    if (!question) return servfail(query);

    state.counters.total++;
    const qname = question.name.toLowerCase().replace(/\.$/, '');
    const now = this.options.now?.() ?? Date.now();

    if (qname === HEALTH_NAME) return healthResponse(query);
    if (qname === 'localhost' || qname.endsWith('.localhost')) return localhostResponse(query);

    if (state.isPaused(now)) {
      return this.passThrough(wire, query);
    }

    if (this.options.matcher().isBlocked(qname)) {
      state.counters.blocked++;
      state.recordBlocked(qname);
      return blockedResponse(query);
    }

    if (isLocal(qname)) {
      return this.forwardLocal(wire, query);
    }

    return this.cachedUpstream(wire, query);
  }

  private async passThrough(wire: Buffer, query: Packet): Promise<Buffer> {
    if (this.options.localForwarders.length === 0) {
      return this.cachedUpstream(wire, query);
    }
    try {
      return await forwardAny(wire, this.options.localForwarders, this.options.forwardOptions);
    } catch {
      return servfail(query);
    }
  }

  private async forwardLocal(wire: Buffer, query: Packet): Promise<Buffer> {
    try {
      return await forwardAny(wire, this.options.localForwarders, this.options.forwardOptions);
    } catch {
      return servfail(query);
    }
  }

  private async cachedUpstream(wire: Buffer, query: Packet): Promise<Buffer> {
    const { cache, state } = this.options;
    const id = query.id ?? 0;
    const hitsBefore = cache.hits;

    try {
      // getOrFetch reads the cache synchronously before its first await, so the hit counter is
      // already updated here, before any other query can run.
      const pending = cache.getOrFetch(cacheKey(query), id, async () => {
        const upstreamAnswer = await this.options.upstream.query(wire);
        state.upstreamOk = true;
        return this.checkCnameTargets(upstreamAnswer, query);
      });
      if (cache.hits > hitsBefore) state.counters.cached++;
      return await pending;
    } catch {
      state.upstreamOk = false;
      state.counters.upstreamErrors++;
      return servfail(query);
    }
  }

  /**
   * CNAME cloaking check. If an allowed name's answer chains to a blocked target, the whole answer
   * is replaced with the sinkhole answer.
   */
  private checkCnameTargets(upstreamAnswer: Buffer, query: Packet): Buffer {
    const response = decode(upstreamAnswer);
    const matcher = this.options.matcher();
    const blockedTarget = cnameTargets(response).find((target) => matcher.isBlocked(target));
    if (blockedTarget === undefined) return upstreamAnswer;

    this.options.state.counters.blocked++;
    this.options.state.recordBlocked(blockedTarget);
    return blockedResponse(query);
  }
}
