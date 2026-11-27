import { describe, expect, it } from 'vitest';
import { isLocal } from '../src/local-names.js';

describe('isLocal', () => {
  it.each([
    'router',
    'printer.local',
    'nas.lan',
    'pc.home.arpa',
    'host.internal',
    'localhost',
    'app.localhost',
  ])('treats %s as local', (name) => {
    expect(isLocal(name)).toBe(true);
  });

  // Full addresses reversed: 192.168.1.5, 10.0.0.1, 172.16.0.1, 169.254.1.1
  it.each([
    '5.1.168.192.in-addr.arpa',
    '1.0.0.10.in-addr.arpa',
    '1.0.16.172.in-addr.arpa',
    '1.1.254.169.in-addr.arpa',
  ])('treats private IPv4 reverse name %s as local', (name) => {
    expect(isLocal(name)).toBe(true);
  });

  it('does not treat public IPv4 reverse names as local', () => {
    expect(isLocal('8.8.8.8.in-addr.arpa')).toBe(false);
    expect(isLocal('1.0.0.11.in-addr.arpa')).toBe(false);
    expect(isLocal('1.0.16.173.in-addr.arpa')).toBe(false);
    // A partial zone (three labels) is not classified, so it goes upstream.
    expect(isLocal('1.168.192.in-addr.arpa')).toBe(false);
  });

  it('treats unique-local and link-local IPv6 reverse names as local', () => {
    const ula = `1.0.0.0.${'0.'.repeat(27)}d.f.ip6.arpa`;
    const linkLocal = `1.0.0.0.${'0.'.repeat(27)}8.e.f.ip6.arpa`;
    expect(isLocal(ula)).toBe(true);
    expect(isLocal(linkLocal)).toBe(true);
  });

  it('does not treat a global IPv6 reverse name as local', () => {
    const global = `1.0.0.0.${'0.'.repeat(27)}8.2.0.2.ip6.arpa`;
    expect(isLocal(global)).toBe(false);
  });

  it('does not treat public names as local', () => {
    expect(isLocal('example.com')).toBe(false);
    expect(isLocal('ads.example.test')).toBe(false);
  });

  it('ignores case and a trailing dot', () => {
    expect(isLocal('Printer.LOCAL.')).toBe(true);
  });
});
