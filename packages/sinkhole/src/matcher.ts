/**
 * Decide whether a query name is blocked.
 *
 * A name is blocked when it, or any parent domain, is in the block set. The walk goes from the most
 * specific name upward, so an exception (an allow entry under a blocked ancestor) wins over the
 * block at a higher level, and a block at a lower level wins over an exception above it.
 *
 * The block set is a compact open-addressing table of 64-bit name hashes (two 32-bit halves), not
 * a Set of strings. Two million names then take about 33 MB instead of about 280 MB. A false
 * match needs two independent 32-bit hashes to collide at once, about 1 in 2^64 per lookup.
 */
const DOT = 46;
const UPPER_A = 65;
const UPPER_Z = 90;
const INITIAL_SLOTS = 1 << 16;

function fmix32(value: number): number {
  let h = value | 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Two independent 32-bit hashes, advanced one character at a time. */
class HashState {
  h1 = 0x811c9dc5;
  h2 = 0x9747b28c;

  step(code: number): void {
    this.h1 = Math.imul(this.h1 ^ code, 0x01000193) >>> 0;
    this.h2 = (Math.imul(this.h2 ^ code, 0x5bd1e995) + (this.h2 >>> 15)) >>> 0;
  }
}

class HashTable {
  private lo = new Uint32Array(INITIAL_SLOTS);
  private hi = new Uint32Array(INITIAL_SLOTS);
  private mask = INITIAL_SLOTS - 1;
  count = 0;

  /** (0, 0) marks an empty slot, so a real (0, 0) hash is nudged to (0, 1). */
  add(h1: number, h2: number): void {
    const b = h1 === 0 && h2 === 0 ? 1 : h2;
    if ((this.count + 1) * 2 > this.mask + 1) this.grow();
    if (this.insert(this.lo, this.hi, this.mask, h1, b)) this.count++;
  }

  has(h1: number, h2: number): boolean {
    const b = h1 === 0 && h2 === 0 ? 1 : h2;
    let slot = fmix32(h1) & this.mask;
    for (;;) {
      const l = this.lo[slot] as number;
      const h = this.hi[slot] as number;
      if (l === 0 && h === 0) return false;
      if (l === h1 && h === b) return true;
      slot = (slot + 1) & this.mask;
    }
  }

  private insert(lo: Uint32Array, hi: Uint32Array, mask: number, h1: number, h2: number): boolean {
    let slot = fmix32(h1) & mask;
    for (;;) {
      const l = lo[slot] as number;
      const h = hi[slot] as number;
      if (l === 0 && h === 0) {
        lo[slot] = h1;
        hi[slot] = h2;
        return true;
      }
      if (l === h1 && h === h2) return false;
      slot = (slot + 1) & mask;
    }
  }

  private grow(): void {
    const size = (this.mask + 1) * 2;
    const lo = new Uint32Array(size);
    const hi = new Uint32Array(size);
    const mask = size - 1;
    for (let i = 0; i < this.lo.length; i++) {
      const l = this.lo[i] as number;
      const h = this.hi[i] as number;
      if (l !== 0 || h !== 0) this.insert(lo, hi, mask, l, h);
    }
    this.lo = lo;
    this.hi = hi;
    this.mask = mask;
  }
}

/** Hash of the whole (already normalised) name, built from its last character to its first. */
function hashName(name: string): HashState {
  const state = new HashState();
  for (let i = name.length - 1; i >= 0; i--) state.step(name.charCodeAt(i));
  return state;
}

export class Matcher {
  private readonly blocked: HashTable;
  private readonly exceptions: ReadonlySet<string>;

  private constructor(blocked: HashTable, exceptions: Set<string>) {
    this.blocked = blocked;
    this.exceptions = exceptions;
  }

  /** Number of block entries (not counting exceptions). */
  get size(): number {
    return this.blocked.count;
  }

  /**
   * Build from blocklist text (one domain per line, `#` comments allowed) and an optional list of
   * allow exceptions that sit under a blocked ancestor.
   */
  static fromLines(text: string, exceptions: readonly string[] = []): Matcher {
    const table = new HashTable();
    let start = 0;
    while (start <= text.length) {
      let end = text.indexOf('\n', start);
      if (end === -1) end = text.length;
      const name = text.slice(start, end).trim();
      start = end + 1;
      if (name === '' || name.startsWith('#')) continue;
      const state = hashName(normalise(name));
      table.add(state.h1, state.h2);
    }
    return new Matcher(table, new Set(exceptions.map(normalise)));
  }

  /** Build from an already-normalised domain collection. Used by tests and the reload path. */
  static fromDomains(domains: Iterable<string>, exceptions: readonly string[] = []): Matcher {
    const table = new HashTable();
    for (const domain of domains) {
      const state = hashName(normalise(domain));
      table.add(state.h1, state.h2);
    }
    return new Matcher(table, new Set(exceptions.map(normalise)));
  }

  /** True when the query name, or one of its parent domains, is blocked and not excepted. */
  isBlocked(qname: string): boolean {
    // Hot path: most queries are already lowercase with no trailing dot, so skip the allocation.
    let name = qname;
    if (name.charCodeAt(name.length - 1) === DOT) name = name.slice(0, -1);
    if (hasUpperAscii(name)) name = name.toLowerCase();

    // One pass from the last character to the first. At each label start, the running hash is the
    // hash of that suffix. Collect them, then test from the most specific name upward.
    const starts: number[] = [];
    const h1s: number[] = [];
    const h2s: number[] = [];
    const state = new HashState();
    for (let i = name.length - 1; i >= 0; i--) {
      state.step(name.charCodeAt(i));
      if (i === 0 || name.charCodeAt(i - 1) === DOT) {
        starts.push(i);
        h1s.push(state.h1);
        h2s.push(state.h2);
      }
    }
    const checkExceptions = this.exceptions.size > 0;
    for (let k = starts.length - 1; k >= 0; k--) {
      if (checkExceptions && this.exceptions.has(name.slice(starts[k]))) return false;
      if (this.blocked.has(h1s[k] as number, h2s[k] as number)) return true;
    }
    return false;
  }
}

function hasUpperAscii(name: string): boolean {
  for (let i = 0; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (code >= UPPER_A && code <= UPPER_Z) return true;
  }
  return false;
}

/** Lowercase and drop the trailing dot. */
export function normalise(name: string): string {
  const lower = name.toLowerCase();
  return lower.endsWith('.') ? lower.slice(0, -1) : lower;
}
