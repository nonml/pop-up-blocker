import { beforeEach, describe, expect, it } from 'vitest';
import { feedbackKind, oppositeRule, reportWrong } from '../background/feedback.js';
import { append, getEntry } from '../lib/log.js';
import { getSiteRule } from '../lib/storage.js';
import { installChromeMock } from './chrome-mock.js';

let chrome;

beforeEach(() => {
  chrome = installChromeMock();
});

const entry = (overrides) => ({ tabUrlSite: 'example.com', category: 'ad', decision: 'ask-block', ...overrides });

describe('oppositeRule', () => {
  it('allows the site when a blocked pop-up was wrong', () => {
    expect(oppositeRule(entry({}))).toEqual({ key: 'example.com', patch: { popups: 'allow' } });
  });

  it('blocks the site when an allowed pop-up was wrong', () => {
    expect(oppositeRule(entry({ decision: 'ask-allow' }))).toEqual({ key: 'example.com', patch: { popups: 'block' } });
  });

  it('allows notifications when a denied request was wrong, and has no rule for the reverse', () => {
    expect(oppositeRule(entry({ category: 'notification', decision: 'auto-deny' })).patch).toEqual({ notifications: 'allow' });
    expect(oppositeRule(entry({ category: 'notification', decision: 'allow' }))).toBeNull();
  });

  it('has no site rule for fullscreen or for entries without a page site', () => {
    expect(oppositeRule(entry({ category: 'fullscreen', decision: 'auto-exit' }))).toBeNull();
    expect(oppositeRule(entry({ tabUrlSite: null }))).toBeNull();
  });
});

describe('reportWrong', () => {
  it('marks the entry and stores a feedback site rule', async () => {
    const record = await append({ tabSite: 'example.com', targetSite: 'x.test', category: 'ad', decision: 'ask-block' });
    const result = await reportWrong(record.id, 5);
    expect(result.feedback).toBe('false-positive');
    expect((await getEntry(record.id)).feedback).toBe('false-positive');
    expect(await getSiteRule('example.com')).toEqual(expect.objectContaining({ popups: 'allow', source: 'feedback' }));
  });

  it('keeps other fields of an existing rule', async () => {
    const record = await append({ tabSite: 'example.com', category: 'ad', decision: 'ask-block' });
    await chrome.storage.local.set({ siteRules: { 'example.com': { notifications: 'allow', source: 'options', createdAt: 1 } } });
    await reportWrong(record.id);
    expect(await getSiteRule('example.com')).toEqual(expect.objectContaining({ notifications: 'allow', popups: 'allow', createdAt: 1 }));
  });

  it('still records feedback when no site rule applies', async () => {
    const record = await append({ tabSite: 'example.com', category: 'fullscreen', decision: 'auto-exit' });
    expect(await reportWrong(record.id)).toEqual({ feedback: 'false-positive', rule: null });
    expect(feedbackKind({ decision: 'allow' })).toBe('false-negative');
  });

  it('rejects an unknown entry', async () => {
    await expect(reportWrong('missing')).rejects.toThrow('no longer exists');
  });
});
