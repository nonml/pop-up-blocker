import { describe, expect, it } from 'vitest';
import { Matcher, normalise } from '../src/matcher.js';

describe('Matcher', () => {
  const matcher = Matcher.fromLines(`# comment line
ads.example.test
tracker.test.
Mixed.Case.test
`);

  it('blocks an exact match, case-insensitively and ignoring a trailing dot', () => {
    expect(matcher.isBlocked('ads.example.test')).toBe(true);
    expect(matcher.isBlocked('ADS.Example.TEST.')).toBe(true);
    expect(matcher.isBlocked('mixed.case.test')).toBe(true);
  });

  it('blocks subdomains of a listed domain', () => {
    expect(matcher.isBlocked('a.b.ads.example.test')).toBe(true);
    expect(matcher.isBlocked('cdn.tracker.test')).toBe(true);
  });

  it('does not block a parent of a listed domain', () => {
    expect(matcher.isBlocked('example.test')).toBe(false);
    expect(matcher.isBlocked('test')).toBe(false);
  });

  it('does not block names that merely end with a listed string', () => {
    expect(matcher.isBlocked('badads.example.test')).toBe(false);
    expect(matcher.isBlocked('notads.example.test')).toBe(false);
  });

  it('ignores blank lines and comments and reports the entry count', () => {
    expect(matcher.size).toBe(3);
  });

  it('returns false for an empty name', () => {
    expect(matcher.isBlocked('')).toBe(false);
  });

  it('lets an allow exception under a blocked ancestor win', () => {
    const withException = Matcher.fromLines('example.test\n', ['safe.example.test']);
    expect(withException.isBlocked('ads.example.test')).toBe(true);
    expect(withException.isBlocked('safe.example.test')).toBe(false);
    expect(withException.isBlocked('deep.safe.example.test')).toBe(false);
  });

  it('keeps a more specific block below an exception', () => {
    const withException = Matcher.fromLines('example.test\nbad.safe.example.test\n', ['safe.example.test']);
    expect(withException.isBlocked('bad.safe.example.test')).toBe(true);
    expect(withException.isBlocked('ok.safe.example.test')).toBe(false);
  });

  it('builds from an iterable of domains', () => {
    const fromDomains = Matcher.fromDomains(['One.test', 'two.test.']);
    expect(fromDomains.isBlocked('x.one.test')).toBe(true);
    expect(fromDomains.isBlocked('two.test')).toBe(true);
  });
});

describe('normalise', () => {
  it('lowercases and removes one trailing dot', () => {
    expect(normalise('A.B.test.')).toBe('a.b.test');
    expect(normalise('a.b.test')).toBe('a.b.test');
  });
});

describe('Matcher performance', () => {
  // Guard, not a target. The spec budget is 2 ms p99 for a blocked answer (§9). A lookup measured at about
  // 1.4 µs on a 1.5M-entry Set is memory-bound, so the threshold is 5 µs, which still leaves the lookup
  // at well under 1% of that budget. Tighten it only if the matcher changes.
  it(
    'looks up names in under 5 µs on average with 1.5M domains',
    () => {
      const size = 1_500_000;
      const domains: string[] = new Array<string>(size);
      for (let i = 0; i < size; i++) {
        domains[i] = `h${i.toString(36)}.synthetic-${i % 1000}.example`;
      }
      const big = Matcher.fromDomains(domains);
      expect(big.size).toBe(size);

      const queries: string[] = [];
      for (let i = 0; i < 200_000; i++) {
        queries.push(i % 2 === 0 ? `h${(i * 7).toString(36)}.synthetic-${(i * 7) % 1000}.example` : `miss${i}.nowhere.test`);
      }

      const start = performance.now();
      let blocked = 0;
      for (const query of queries) {
        if (big.isBlocked(query)) blocked++;
      }
      const elapsedMs = performance.now() - start;
      const averageMicros = (elapsedMs * 1000) / queries.length;

      expect(blocked).toBeGreaterThan(0);
      expect(averageMicros).toBeLessThan(5);
    },
    120_000,
  );
});
