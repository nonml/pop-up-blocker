import { ageRecords, decode, encode, minTtl, withId, type Packet } from './packet.js';

/** Floor for any cached TTL, so a 0-second record is still reused briefly. */
export const MIN_TTL = 30;
/** Ceiling for positive answers. */
export const MAX_TTL = 86_400;
/** Ceiling for negative answers (RFC 2308 SOA minimum, capped). */
export const MAX_NEGATIVE_TTL = 3_600;

interface Entry {
  packet: Packet;
  storedAt: number;
  /** Clamped lifetime in seconds, from the time the entry was stored. */
  lifetime: number;
}

/** Cache key for a question: `qname|qtype|qclass`, lowercased name. */
export function cacheKey(packet: Packet): string {
  const question = packet.questions?.[0];
  if (!question) return '';
  return `${question.name.toLowerCase()}|${question.type ?? ''}|${question.class ?? 'IN'}`;
}

/**
 * LRU of upstream answers. TTLs are clamped and count down on every read. Identical queries that
 * are in flight at the same time share one upstream request.
 */
export class DnsCache {
  private readonly entries = new Map<string, Entry>();
  private readonly inflight = new Map<string, Promise<Buffer>>();
  hits = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly now: () => number = Date.now,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  /** Drop every entry. Called after a list swap so no stale answer survives it. */
  clear(): void {
    this.entries.clear();
  }

  /**
   * Return a cached response with the given ID and TTLs reduced by the time already spent in the
   * cache, or undefined if there is no live entry.
   */
  get(key: string, id: number): Buffer | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;

    const elapsed = Math.floor((this.now() - entry.storedAt) / 1000);
    if (elapsed >= entry.lifetime) {
      this.entries.delete(key);
      return undefined;
    }

    // Move to the most-recent end of the Map to keep LRU order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits++;

    const adjusted: Packet = {
      ...entry.packet,
      answers: ageRecords(entry.packet.answers ?? [], elapsed),
      authorities: ageRecords(entry.packet.authorities ?? [], elapsed),
    };
    return withId(encode(adjusted), id);
  }

  /** Store an upstream response. SERVFAIL and other errors are not cached. */
  set(key: string, response: Buffer): void {
    const packet = decode(response);
    if (packet.rcode !== 'NOERROR' && packet.rcode !== 'NXDOMAIN') return;

    const negative = (packet.answers ?? []).length === 0;
    const raw = minTtl(packet);
    const lifetime = negative
      ? Math.min(Math.max(raw, MIN_TTL), MAX_NEGATIVE_TTL)
      : Math.min(Math.max(raw, MIN_TTL), MAX_TTL);

    this.entries.delete(key);
    this.entries.set(key, { packet, storedAt: this.now(), lifetime });

    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /**
   * Answer from the cache when possible. Otherwise call `fetcher` once, even when many identical
   * queries arrive together, store the result, and return it with `id` set.
   */
  async getOrFetch(key: string, id: number, fetcher: () => Promise<Buffer>): Promise<Buffer> {
    const cached = this.get(key, id);
    if (cached) return cached;

    let pending = this.inflight.get(key);
    if (!pending) {
      pending = fetcher()
        .then((response) => {
          this.set(key, response);
          return response;
        })
        .finally(() => {
          this.inflight.delete(key);
        });
      this.inflight.set(key, pending);
    }

    return withId(await pending, id);
  }
}
