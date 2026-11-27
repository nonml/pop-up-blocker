import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REFRESH_LISTS_ALARM, ensureAlarms, handleAlarm } from '../background/alarms.js';
import { DELTA_ID_BASE, syncDynamicRules } from '../background/dnr.js';
import { isValidDeltaRule, refreshLists } from '../background/list-refresh.js';
import { setSiteRule } from '../lib/storage.js';
import { installChromeMock } from './chrome-mock.js';

let chrome;
const rule = (offset, domains = ['new-ad.test']) => ({
  id: DELTA_ID_BASE + offset,
  priority: 1,
  action: { type: 'block' },
  condition: { requestDomains: domains, resourceTypes: ['script'] },
});

function serve(files) {
  vi.stubGlobal(
    'fetch',
    vi.fn((url) => {
      const name = String(url).split('/rules/')[1];
      return files[name] === undefined
        ? Promise.resolve({ ok: false, status: 404 })
        : Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(files[name]) });
    }),
  );
}

beforeEach(() => {
  chrome = installChromeMock();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isValidDeltaRule', () => {
  it('accepts the builder shape and rejects others', () => {
    expect(isValidDeltaRule(rule(0))).toBe(true);
    expect(isValidDeltaRule({ ...rule(0), id: 5 })).toBe(false);
    expect(isValidDeltaRule({ ...rule(0), action: { type: 'redirect', redirect: { extensionPath: '/evil.html' } } })).toBe(false);
    expect(isValidDeltaRule({ ...rule(0), action: { type: 'redirect', redirect: { url: 'https://x.test' } } })).toBe(false);
    expect(isValidDeltaRule({ ...rule(0), condition: { requestDomains: [1], resourceTypes: [] } })).toBe(false);
    expect(isValidDeltaRule(null)).toBe(false);
  });
});

describe('refreshLists', () => {
  it('applies a newer delta, then reports current', async () => {
    serve({ 'delta-meta.json': { generatedAt: 'A', count: 1 }, 'delta.json': [rule(0)] });
    expect(await refreshLists()).toEqual({ status: 'applied', count: 1, generatedAt: 'A' });
    expect(chrome.declarativeNetRequest._dynamic.has(DELTA_ID_BASE)).toBe(true);
    expect(await refreshLists()).toEqual({ status: 'current', count: 1, generatedAt: 'A' });
  });

  it('replaces the previous delta and keeps user rules', async () => {
    await setSiteRule('example.com', { pauseBlocking: true, source: 'options' });
    await syncDynamicRules();
    serve({ 'delta-meta.json': { generatedAt: 'A' }, 'delta.json': [rule(0)] });
    await refreshLists();
    serve({ 'delta-meta.json': { generatedAt: 'B' }, 'delta.json': [rule(1, ['other-ad.test'])] });
    await refreshLists();
    const ids = [...chrome.declarativeNetRequest._dynamic.keys()];
    expect(ids).toContain(DELTA_ID_BASE + 1);
    expect(ids).not.toContain(DELTA_ID_BASE);
    expect(ids.some((id) => id < DELTA_ID_BASE)).toBe(true);
  });

  it('reports unreadable files and invalid deltas without changing rules', async () => {
    serve({});
    expect((await refreshLists()).status).toBe('unreadable');
    serve({ 'delta-meta.json': { generatedAt: 'A' }, 'delta.json': [{ id: 1 }] });
    expect((await refreshLists()).status).toBe('invalid');
    expect(chrome.declarativeNetRequest._dynamic.size).toBe(0);
  });
});

describe('sync keeps the delta', () => {
  it('syncDynamicRules does not remove delta rules', async () => {
    serve({ 'delta-meta.json': { generatedAt: 'A' }, 'delta.json': [rule(0)] });
    await refreshLists();
    await syncDynamicRules();
    expect(chrome.declarativeNetRequest._dynamic.has(DELTA_ID_BASE)).toBe(true);
  });
});

describe('refresh alarm', () => {
  it('is created once and runs the refresh', async () => {
    await ensureAlarms();
    await ensureAlarms();
    expect((await chrome.alarms.getAll()).filter((a) => a.name === REFRESH_LISTS_ALARM)).toHaveLength(1);
    serve({ 'delta-meta.json': { generatedAt: 'A' }, 'delta.json': [] });
    expect((await handleAlarm({ name: REFRESH_LISTS_ALARM })).status).toBe('applied');
  });
});
