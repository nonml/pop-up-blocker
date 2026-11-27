import { describe, expect, it } from 'vitest';
import { ConfigError, DEFAULT_CONFIG, parseConfig } from '../src/config.js';

describe('parseConfig', () => {
  it('fills in defaults for an empty object', () => {
    expect(parseConfig({})).toEqual(DEFAULT_CONFIG);
  });

  it('accepts a valid extension ID', () => {
    const config = parseConfig({ extensionId: 'abcdefghijklmnopabcdefghijklmnop' });
    expect(config.extensionId).toBe('abcdefghijklmnopabcdefghijklmnop');
  });

  it.each([
    ['unknown key', { listenPort: 53 }, /unknown config key: listenPort/],
    ['non-https upstream', { upstream: { url: 'http://dns.example/dns-query', bootstrapIps: ['9.9.9.9'] } }, /must be https/],
    ['bad bootstrap IP', { upstream: { url: 'https://dns.quad9.net/dns-query', bootstrapIps: ['not-an-ip'] } }, /bootstrapIps\[0\] must be an IP/],
    ['empty bootstrap list', { upstream: { url: 'https://dns.quad9.net/dns-query', bootstrapIps: [] } }, /must not be empty/],
    ['port out of range', { controlPort: 70000 }, /controlPort must be an integer/],
    ['cache too large', { cacheMax: 5_000_000 }, /cacheMax must be an integer/],
    ['bad extension ID', { extensionId: 'not-an-id' }, /extensionId must be null or/],
    ['update window reversed', { updateWindow: { startHour: 5, endHour: 3 } }, /endHour must be after startHour/],
    ['forwarder not an IP', { localForwarders: ['router.lan'] }, /localForwarders\[0\] must be an IP/],
  ])('rejects %s', (_label, input, pattern) => {
    expect(() => parseConfig(input)).toThrow(ConfigError);
    expect(() => parseConfig(input)).toThrow(pattern);
  });

  it('rejects a non-object', () => {
    expect(() => parseConfig([])).toThrow(/config must be a JSON object/);
  });

  it('keeps a test-only CA when given', () => {
    const config = parseConfig({ upstream: { url: 'https://localhost:4443/dns-query', bootstrapIps: ['127.0.0.1'], ca: 'PEM' } });
    expect(config.upstream.ca).toBe('PEM');
    expect(config.upstream.url).toBe('https://localhost:4443/dns-query');
  });
});
