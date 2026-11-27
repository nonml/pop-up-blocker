import { beforeEach, describe, expect, it } from 'vitest';
import { installChromeMock } from './chrome-mock.js';
import {
  DEFAULT_SETTINGS,
  SCHEMA_VERSION,
  cleanDomain,
  getDomainRules,
  getSchemaVersion,
  getSettings,
  getSiteRule,
  migrate,
  setDomainRules,
  setSettings,
  setSiteRule,
} from '../lib/storage.js';

let chrome;

beforeEach(() => {
  chrome = installChromeMock();
});

describe('settings', () => {
  it('returns the defaults when nothing is stored', async () => {
    expect(await getSettings()).toEqual(DEFAULT_SETTINGS);
  });

  it('merges a partial update and keeps the rest', async () => {
    const next = await setSettings({ askThreshold: 65, sinkhole: { enabled: true } });
    expect(next.askThreshold).toBe(65);
    expect(next.sinkhole).toEqual({ ...DEFAULT_SETTINGS.sinkhole, enabled: true });
    expect((await getSettings()).askThreshold).toBe(65);
  });

  it.each([
    [{ askThreshold: 201 }, /askThreshold/],
    [{ askThreshold: 1.5 }, /askThreshold/],
    [{ logRetentionDays: 0 }, /logRetentionDays/],
    [{ enabled: 'yes' }, /enabled/],
    [{ sinkhole: { token: 'not-hex' } }, /token/],
    [{ sinkhole: { port: 70000 } }, /port/],
    [{ unknownKey: true }, /unknown setting/],
  ])('rejects %j', async (patch, message) => {
    await expect(setSettings(patch)).rejects.toThrow(message);
  });
});

describe('site rules', () => {
  it('stores a rule with a creation time and reads it back', async () => {
    await setSiteRule('example.com', { popups: 'allow', source: 'prompt' });
    const rule = await getSiteRule('example.com');
    expect(rule).toEqual(expect.objectContaining({ popups: 'allow', source: 'prompt' }));
    expect(typeof rule.createdAt).toBe('number');
  });

  it('deletes the rule when given null', async () => {
    await setSiteRule('example.com', { popups: 'block', source: 'options' });
    await setSiteRule('example.com', null);
    expect(await getSiteRule('example.com')).toBeNull();
  });

  it('rejects an unknown popup value and a missing source', async () => {
    await expect(setSiteRule('example.com', { popups: 'maybe', source: 'prompt' })).rejects.toThrow(/popups/);
    await expect(setSiteRule('example.com', { popups: 'allow' })).rejects.toThrow(/source/);
  });
});

describe('domain rules', () => {
  it('cleans, de-duplicates and sorts entries', async () => {
    const saved = await setDomainRules({ allow: ['B.example.org.', 'a.example.org', 'a.example.org'], deny: [] });
    expect(saved.allow).toEqual(['a.example.org', 'b.example.org']);
    expect(await getDomainRules()).toEqual(saved);
  });

  it('rejects a value that is not a hostname', async () => {
    await expect(setDomainRules({ allow: ['not a host'], deny: [] })).rejects.toThrow(/not a valid hostname/);
  });

  it('cleanDomain accepts plain hostnames only', () => {
    expect(cleanDomain('Shop.Example.COM.')).toBe('shop.example.com');
    expect(cleanDomain('localhost')).toBeNull();
    expect(cleanDomain('http://example.com')).toBeNull();
    expect(cleanDomain(42)).toBeNull();
  });
});

describe('migrate', () => {
  it('fills in defaults on a fresh install and records the schema version', async () => {
    expect(await getSchemaVersion()).toBe(0);
    expect(await migrate(0)).toBe(SCHEMA_VERSION);
    expect(await getSchemaVersion()).toBe(SCHEMA_VERSION);
    expect((await chrome.storage.local.get(['siteRules', 'domainRules', 'log'])).log).toEqual([]);
  });

  it('keeps existing values and adds missing sinkhole fields', async () => {
    await chrome.storage.local.set({ settings: { askThreshold: 70 } });
    await migrate(0);
    const settings = await getSettings();
    expect(settings.askThreshold).toBe(70);
    expect(settings.sinkhole).toEqual(DEFAULT_SETTINGS.sinkhole);
  });

  it('does nothing when the stored version is already current', async () => {
    await chrome.storage.local.set({ settings: { askThreshold: 80 }, schemaVersion: SCHEMA_VERSION });
    await migrate(SCHEMA_VERSION);
    expect((await getSettings()).askThreshold).toBe(80);
  });
});
