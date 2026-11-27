import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { normaliseDomain, parseList } from '../src/parse.js';

const fixture = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');

describe('normaliseDomain', () => {
  it('lowercases and drops the trailing dot', () => {
    expect(normaliseDomain('Ads.Example.TEST.')).toBe('ads.example.test');
  });

  it('converts IDN to punycode', () => {
    expect(normaliseDomain('bücher.de')).toBe('xn--bcher-kva.de');
  });

  it.each([
    ['empty', ''],
    ['single label', 'localhost'],
    ['leading hyphen', '-bad.example.test'],
    ['trailing hyphen label', 'bad-.example.test'],
    ['empty label', 'bad..example.test'],
    ['underscore', 'under_score.test'],
    ['IPv4 address', '1.2.3.4'],
    ['over 253 characters', `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(63)}.test`],
    ['label over 63 characters', `${'a'.repeat(64)}.test`],
  ])('rejects %s', (_label, input) => {
    expect(normaliseDomain(input)).toBeNull();
  });
});

describe('parseList (domains format)', () => {
  it('skips comments and blank lines, and normalises entries', () => {
    const result = parseList(fixture('good-domains.txt'), 'domains');
    expect(result.domains).toContain('mixed.case.example.test');
    expect(result.domains).toContain('xn--bcher-kva.example.test');
    expect(result.invalid).toBe(0);
    expect(result.total).toBe(10);
  });

  it('removes duplicates', () => {
    const result = parseList('ads.example.test\nADS.example.test\nads.example.test.\n', 'domains');
    expect(result.domains).toEqual(['ads.example.test']);
    expect(result.total).toBe(3);
  });

  it('strips a leading wildcard', () => {
    expect(parseList('*.wild.example.test\n', 'domains').domains).toEqual(['wild.example.test']);
  });

  it('counts invalid lines and keeps the valid ones', () => {
    const result = parseList(fixture('garbage.txt'), 'domains');
    expect(result.domains).toEqual(['ok.example.test']);
    expect(result.invalid).toBe(7);
    expect(result.total).toBe(8);
  });

  it('treats CRLF line endings the same as LF', () => {
    expect(parseList('a.example.test\r\nb.example.test\r\n', 'domains').domains).toEqual([
      'a.example.test',
      'b.example.test',
    ]);
  });

  it('counts a multi-token line as invalid in the domains format', () => {
    const result = parseList('0.0.0.0 ads.example.test\n', 'domains');
    expect(result.domains).toEqual([]);
    expect(result.invalid).toBe(1);
  });
});

describe('parseList (hosts format)', () => {
  it('takes the name after a 0.0.0.0 or 127.0.0.1 address', () => {
    const result = parseList(fixture('good-hosts.txt'), 'hosts');
    expect(result.domains).toEqual([
      'ads.example-tracker.test',
      'metrics.example-tracker.test',
      'ad.news-site.test',
      'pixel.cdn-ads.test',
    ]);
    expect(result.invalid).toBe(0);
  });

  it('skips local-only names without counting them', () => {
    const result = parseList('127.0.0.1 localhost\n::1 ip6-localhost\n127.0.0.1 real.example.test\n', 'hosts');
    expect(result.domains).toEqual(['real.example.test']);
    expect(result.total).toBe(1);
    expect(result.invalid).toBe(0);
  });

  it('counts a line with an unknown address prefix as invalid', () => {
    const result = parseList('10.0.0.1 example.test\n', 'hosts');
    expect(result.domains).toEqual([]);
    expect(result.invalid).toBe(1);
  });
});
