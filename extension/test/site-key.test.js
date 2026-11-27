import { describe, expect, it } from 'vitest';
import { registrableDomain, siteKey } from '../lib/site-key.js';

describe('registrableDomain', () => {
  it('keeps the registrable domain for ordinary hosts', () => {
    expect(registrableDomain('example.com')).toBe('example.com');
    expect(registrableDomain('www.example.com')).toBe('example.com');
    expect(registrableDomain('a.b.example.org')).toBe('example.org');
  });

  it('respects multi-label public suffixes', () => {
    expect(registrableDomain('www.bbc.co.uk')).toBe('bbc.co.uk');
    expect(registrableDomain('bbc.co.uk')).toBe('bbc.co.uk');
    expect(registrableDomain('co.uk')).toBe('co.uk');
  });

  it('applies wildcard and exception rules', () => {
    expect(registrableDomain('foo.bar.ck')).toBe('foo.bar.ck');
    expect(registrableDomain('www.ck')).toBe('www.ck');
  });

  it('returns IP addresses unchanged', () => {
    expect(registrableDomain('192.168.1.1')).toBe('192.168.1.1');
    expect(registrableDomain('[::1]')).toBe('[::1]');
  });

  it('returns single-label hosts unchanged', () => {
    expect(registrableDomain('localhost')).toBe('localhost');
  });
});

describe('siteKey', () => {
  it('uses the registrable domain for normal sites', () => {
    expect(siteKey('https://www.example.com/a/b?q=1')).toBe('example.com');
    expect(siteKey('http://shop.example.co.uk/cart')).toBe('example.co.uk');
  });

  it('keys shared subdomain hosts by host plus first path segment', () => {
    expect(siteKey('https://alice.github.io/repo/index.html')).toBe('alice.github.io/repo');
    expect(siteKey('https://alice.github.io/')).toBe('alice.github.io');
    expect(siteKey('https://alice.github.io/repo/index.html')).not.toBe(siteKey('https://bob.github.io/repo/index.html'));
  });

  it('keys Google Sites and Drive by the first path segment, not the whole Google domain', () => {
    expect(siteKey('https://sites.google.com/view/team-page')).toBe('sites.google.com/view');
    expect(siteKey('https://drive.google.com/d/abc')).toBe('drive.google.com/d');
    expect(siteKey('https://sites.google.com/view/team-page')).not.toBe(siteKey('https://www.google.com/search'));
  });

  it('ignores a trailing dot on the hostname', () => {
    expect(siteKey('https://example.com./')).toBe('example.com');
  });

  it('returns null for anything that is not an http or https URL', () => {
    expect(siteKey('chrome://settings')).toBeNull();
    expect(siteKey('javascript:alert(1)')).toBeNull();
    expect(siteKey('not a url')).toBeNull();
  });
});
