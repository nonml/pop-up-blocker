import { describe, expect, it } from 'vitest';
import { merge } from '../src/merge.js';

const base = { sources: [], deny: [], allow: [], protected: [] };

describe('merge', () => {
  it('takes the union of sources and deny entries, sorted', () => {
    const result = merge({
      ...base,
      sources: [['b.test.example', 'a.test.example'], ['c.test.example']],
      deny: ['z.manual.example'],
    });
    expect(result.domains).toEqual(['a.test.example', 'b.test.example', 'c.test.example', 'z.manual.example']);
  });

  it('removes an allowed domain and all of its subdomains', () => {
    const result = merge({
      ...base,
      sources: [['example.com', 'ads.example.com', 'a.ads.example.com', 'other.test.example', 'notexample.com']],
      allow: ['example.com'],
    });
    // The allowed entry itself is removed, along with its subdomains. Similar names are untouched.
    expect(result.domains).toEqual(['notexample.com', 'other.test.example']);
  });

  it('removes protected domains and their subdomains', () => {
    const result = merge({
      ...base,
      sources: [['github.com', 'gist.github.com', 'evil.test.example']],
      protected: ['github.com'],
    });
    expect(result.domains).toEqual(['evil.test.example']);
  });

  it('lets protected entries override deny entries', () => {
    const result = merge({
      ...base,
      deny: ['dns.quad9.net'],
      protected: ['quad9.net'],
    });
    expect(result.domains).toEqual([]);
  });

  it('compresses entries whose parent is already blocked', () => {
    const result = merge({
      ...base,
      sources: [['ads.example.test', 'x.ads.example.test', 'example.test', 'deeper.example.test']],
    });
    expect(result.domains).toEqual(['example.test']);
  });

  it('removes an entry under an allowed parent but keeps unrelated entries', () => {
    const result = merge({
      ...base,
      sources: [['tracker.other.test', 'ads.example.test']],
      allow: ['other.test'],
    });
    expect(result.domains).toEqual(['ads.example.test']);
  });

  it('reports an allow entry under a blocked ancestor instead of silently ignoring it', () => {
    const result = merge({
      ...base,
      sources: [['example.test']],
      allow: ['safe.example.test'],
    });
    expect(result.domains).toEqual(['example.test']);
    expect(result.blockedAncestorAllows).toEqual(['safe.example.test']);
  });

  it('reports an allow entry that is listed itself and also sits under a listed parent', () => {
    const result = merge({
      ...base,
      sources: [['example.test', 'www.example.test']],
      allow: ['www.example.test'],
    });
    expect(result.domains).toEqual(['example.test']);
    expect(result.blockedAncestorAllows).toEqual(['www.example.test']);
  });

  it('does not report an allow entry that matches a blocked entry exactly', () => {
    const result = merge({
      ...base,
      sources: [['ads.example.test']],
      allow: ['ads.example.test'],
    });
    expect(result.domains).toEqual([]);
    expect(result.blockedAncestorAllows).toEqual([]);
  });

  it('returns an empty list for empty input', () => {
    expect(merge(base)).toEqual({ domains: [], blockedAncestorAllows: [] });
  });
});
