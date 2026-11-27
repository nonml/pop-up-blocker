import { beforeEach, describe, expect, it } from 'vitest';
import { installChromeMock } from './chrome-mock.js';
import { append, clear, prune, query, toRecord } from '../lib/log.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 9, 8);

let chrome;

beforeEach(() => {
  chrome = installChromeMock();
});

async function stored() {
  return (await chrome.storage.local.get('log')).log ?? [];
}

describe('toRecord', () => {
  it('keeps only the site of each URL, never the path or query string', () => {
    const record = toRecord({
      tabUrl: 'https://shop.example.co.uk/cart/checkout?session=secret123',
      targetUrl: 'https://ads.tracker.net/click?uid=42&email=someone@example.com',
      category: 'ad',
      decision: 'auto-deny',
      score: 80,
    });
    expect(record.tabUrlSite).toBe('example.co.uk');
    expect(record.targetSite).toBe('tracker.net');
    const text = JSON.stringify(record);
    expect(text).not.toContain('cart');
    expect(text).not.toContain('secret123');
    expect(text).not.toContain('uid=42');
    expect(text).not.toContain('someone@example.com');
  });

  it('replaces URLs inside reason text and caps its length', () => {
    const record = toRecord({
      reasons: [{ id: 'r1', weight: 40, text: `opened https://a.test/x?y=1 ${'z'.repeat(500)}` }],
    });
    expect(record.reasons[0].text).toContain('[url]');
    expect(record.reasons[0].text).not.toContain('y=1');
    expect(record.reasons[0].text.length).toBeLessThanOrEqual(200);
  });

  it('drops fields that are not on the whitelist', () => {
    const record = toRecord({ tabUrl: 'https://example.com/', rawHtml: '<script>', pageTitle: 'secret' });
    expect(record).not.toHaveProperty('rawHtml');
    expect(record).not.toHaveProperty('pageTitle');
  });
});

describe('append and query', () => {
  it('keeps every append, even when they arrive together', async () => {
    await Promise.all(Array.from({ length: 50 }, (_, i) => append({ category: 'ad', decision: 'auto-deny', score: i }, NOW)));
    expect(await stored()).toHaveLength(50);
  });

  it('returns newest first and filters by category and decision', async () => {
    await append({ category: 'ad', decision: 'auto-deny' }, NOW - 2);
    await append({ category: 'scam', decision: 'ask-block' }, NOW - 1);
    await append({ category: 'ad', decision: 'ask-allow' }, NOW);

    const all = await query();
    expect(all.map((record) => record.ts)).toEqual([NOW, NOW - 1, NOW - 2]);
    expect((await query({ category: 'ad' })).map((record) => record.decision)).toEqual(['ask-allow', 'auto-deny']);
    expect((await query({ decision: 'ask-block' })).length).toBe(1);
  });
});

describe('prune', () => {
  it('removes entries older than the retention window', async () => {
    await append({ category: 'ad' }, NOW - 8 * DAY);
    await append({ category: 'ad' }, NOW - 6 * DAY);
    const removed = await prune(NOW, 7);
    expect(removed).toBe(1);
    expect(await stored()).toHaveLength(1);
  });

  it('enforces the entry cap by keeping the newest entries', async () => {
    for (let i = 0; i < 5; i++) await append({ category: 'ad', score: i }, NOW + i);
    await prune(NOW + 10, 7, 3);
    const kept = await stored();
    expect(kept.map((record) => record.score)).toEqual([2, 3, 4]);
  });

  it('clear empties the log', async () => {
    await append({ category: 'ad' }, NOW);
    await clear();
    expect(await stored()).toEqual([]);
  });
});
