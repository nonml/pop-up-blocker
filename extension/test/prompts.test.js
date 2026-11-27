import { beforeEach, describe, expect, it } from 'vitest';
import { choosePlacement, getPrompt, handleClosed, openPrompt, resolvePrompt, SUPPRESS_MS } from '../background/prompts.js';
import { installChromeMock } from './chrome-mock.js';
import { getTabHints } from '../lib/page-state.js';
import { getSiteRule } from '../lib/storage.js';

const NOW = 1_000_000;
const OPENER = 'https://news.example.com/article';
const TARGET = 'https://ads.tracker.test/offer';
let chrome;

async function pendingRecords() {
  return Object.values((await chrome.storage.session.get('pending')).pending ?? {});
}

async function logEntries() {
  return (await chrome.storage.local.get('log')).log ?? [];
}

/** The pop-up case: the browser has just made tab 2 for TARGET. */
function newWindowEvent(overrides = {}) {
  return {
    kind: 'new-window',
    openerTabId: 1,
    tabId: 2,
    openerSite: 'example.com',
    targetUrl: TARGET,
    targetSite: 'tracker.test',
    category: 'ad',
    score: 65,
    reasons: ['No user action'],
    ...overrides,
  };
}

beforeEach(() => {
  chrome = installChromeMock();
  chrome.tabs._tabs.set(1, { id: 1, url: OPENER, windowId: 7 });
  chrome.tabs._tabs.set(2, { id: 2, url: TARGET, windowId: 7 });
  chrome.windows._windows.set(7, { id: 7, state: 'normal' });
});

describe('choosePlacement', () => {
  it('uses a window for a detection on a page the user is already viewing', () => {
    expect(choosePlacement({ kind: 'page', targetUrl: OPENER })).toEqual({ placement: 'window', focusOpener: false });
  });

  it('uses a window and keeps the opener focused for a blank pop-up', () => {
    expect(choosePlacement({ kind: 'new-window', targetUrl: 'about:blank' })).toEqual({ placement: 'window', focusOpener: true });
    expect(choosePlacement({ kind: 'new-window', targetUrl: '' })).toEqual({ placement: 'window', focusOpener: true });
  });

  it('turns the pop-up tab itself into the prompt when it has a URL', () => {
    expect(choosePlacement({ kind: 'new-window', targetUrl: TARGET })).toEqual({ placement: 'tab', focusOpener: false });
  });
});

describe('openPrompt', () => {
  it('turns the new tab into the prompt page and records the pending prompt', async () => {
    const view = await openPrompt(newWindowEvent(), NOW);
    expect(view).toEqual(expect.objectContaining({ placement: 'tab', category: 'ad', targetSite: 'tracker.test' }));
    expect(chrome.tabs._updated.at(-1)).toEqual({ tabId: 2, url: expect.stringContaining(`ui/prompt.html#${view.id}`) });
    expect(view).not.toHaveProperty('tabIds');
    expect(view).not.toHaveProperty('openerTabId');
  });

  it('opens a small extension window for a page detection', async () => {
    const view = await openPrompt({ kind: 'page', openerTabId: 1, openerSite: 'example.com', targetUrl: OPENER, targetSite: 'example.com', category: 'scam', score: 90, reasons: [] }, NOW);
    expect(view.placement).toBe('window');
    const [record] = await pendingRecords();
    expect(chrome.windows._windows.get(record.windowId)).toEqual(expect.objectContaining({ type: 'popup', url: expect.stringContaining(`ui/prompt.html#${view.id}`) }));
  });

  it('brings the opener forward for a blank pop-up', async () => {
    await openPrompt(newWindowEvent({ targetUrl: 'about:blank' }), NOW);
    expect(chrome.tabs._updated.at(-1)).toEqual({ tabId: 1, active: true });
  });

  it('groups a second pop-up from the same opener into the open prompt', async () => {
    const first = await openPrompt(newWindowEvent(), NOW);
    chrome.tabs._tabs.set(3, { id: 3, url: 'https://other.test/', windowId: 7 });
    const second = await openPrompt(newWindowEvent({ tabId: 3, targetUrl: 'https://other.test/' }), NOW + 100);
    expect(second.id).toBe(first.id);
    expect(second.count).toBe(2);
    expect(await pendingRecords()).toHaveLength(1);
    expect(chrome.tabs._updated.at(-1)).toEqual({ tabId: 3, url: expect.stringContaining(`ui/prompt.html#${first.id}`) });
  });

  it('lets each joined pop-up load its own URL when the user allows', async () => {
    const first = await openPrompt(newWindowEvent(), NOW);
    chrome.tabs._tabs.set(3, { id: 3, url: 'https://other.test/', windowId: 7 });
    await openPrompt(newWindowEvent({ tabId: 3, targetUrl: 'https://other.test/', targetSite: 'other.test' }), NOW + 100);
    await resolvePrompt(first.id, { action: 'allow' }, NOW + 200);
    expect(chrome.tabs._updated.filter((u) => u.url && !u.url.startsWith('chrome-extension'))).toEqual([
      { tabId: 2, url: TARGET },
      { tabId: 3, url: 'https://other.test/' },
    ]);
    expect(chrome.tabs._removed).toEqual([]);
  });

  it('keeps one prompt when two pop-ups from the same opener arrive at once', async () => {
    const views = await Promise.all([openPrompt(newWindowEvent(), NOW), openPrompt(newWindowEvent({ tabId: 2 }), NOW)]);
    expect(views[0].id).toBe(views[1].id);
    expect(await pendingRecords()).toHaveLength(1);
  });

  it('returns a prompt view that can be read back by ID', async () => {
    const view = await openPrompt(newWindowEvent(), NOW);
    expect(await getPrompt(view.id)).toEqual(view);
    expect(await getPrompt('missing')).toBeNull();
  });
});

describe('resolvePrompt', () => {
  it('block on a pop-up tab removes it and logs ask-block', async () => {
    const view = await openPrompt(newWindowEvent(), NOW);
    const result = await resolvePrompt(view.id, { action: 'block' }, NOW);
    expect(result).toEqual({ decision: 'ask-block', remembered: false });
    expect(chrome.tabs._removed).toContain(2);
    expect(chrome.tabs._tabs.has(1)).toBe(true);
    expect(await pendingRecords()).toHaveLength(0);
    expect(await logEntries()).toEqual([expect.objectContaining({ decision: 'ask-block', category: 'ad', targetSite: 'tracker.test' })]);
  });

  it('allow on a pop-up tab loads the target without adding an allow rule, so threat pages stay blocked', async () => {
    const view = await openPrompt(newWindowEvent(), NOW);
    const result = await resolvePrompt(view.id, { action: 'allow' }, NOW);
    expect(result).toEqual({ decision: 'ask-allow', remembered: false });
    expect(chrome.tabs._updated.at(-1)).toEqual({ tabId: 2, url: TARGET });
    expect(chrome.declarativeNetRequest._session.size).toBe(0);
    expect(await logEntries()).toEqual([expect.objectContaining({ decision: 'ask-allow' })]);
  });

  it('closing the prompt window counts as Block and clears the pending prompt', async () => {
    const pending = await openPrompt(newWindowEvent(), NOW);
    await handleClosed({ tabId: 1 });
    expect(await getPrompt(pending.id)).toBeNull();
    expect((await logEntries()).at(-1)).toEqual(expect.objectContaining({ decision: 'ask-block' }));
  });

  it('allow on a page detection suppresses detection on that tab for ten minutes', async () => {
    const view = await openPrompt({ kind: 'page', openerTabId: 1, openerSite: 'example.com', targetUrl: OPENER, targetSite: 'example.com', category: 'scam', score: 90, reasons: [] }, NOW);
    await resolvePrompt(view.id, { action: 'allow' }, NOW);
    expect((await getTabHints(1)).suppressedUntil).toBe(NOW + SUPPRESS_MS);
    expect(chrome.tabs._updated.filter((u) => u.tabId === 1)).toEqual([]);
  });

  it('block on a page detection sends the opener tab to the blocked page', async () => {
    const view = await openPrompt({ kind: 'page', openerTabId: 1, openerSite: 'example.com', targetUrl: OPENER, targetSite: 'example.com', category: 'scam', score: 90, reasons: [] }, NOW);
    await resolvePrompt(view.id, { action: 'block' }, NOW);
    expect(chrome.tabs._updated.find((u) => u.tabId === 1 && u.url)?.url).toContain('ui/blocked.html?r=scam');
  });

  it('restore goes back on the tab-under source and closes the prompt window', async () => {
    const view = await openPrompt({ kind: 'page', openerTabId: 1, openerSite: 'example.com', targetUrl: OPENER, targetSite: 'other.test', category: 'tabunder', score: 60, reasons: [] }, NOW);
    expect(view.restorable).toBe(true);
    const [record] = await pendingRecords();
    await resolvePrompt(view.id, { action: 'restore' }, NOW);
    expect(chrome.tabs._back).toEqual([1]);
    expect(chrome.windows._windows.has(record.windowId)).toBe(false);
  });

  it('block on a tab-under restores the original page instead of blocking it', async () => {
    const view = await openPrompt({ kind: 'page', openerTabId: 1, openerSite: 'example.com', targetUrl: OPENER, targetSite: 'other.test', category: 'tabunder', score: 60, reasons: [] }, NOW);
    await resolvePrompt(view.id, { action: 'block' }, NOW);
    expect(chrome.tabs._back).toEqual([1]);
    expect(chrome.tabs._updated.some((u) => u.url?.includes('blocked.html'))).toBe(false);
  });

  it('remember stores a site rule for the opener site', async () => {
    const view = await openPrompt(newWindowEvent(), NOW);
    const result = await resolvePrompt(view.id, { action: 'block', remember: true }, NOW);
    expect(result.remembered).toBe(true);
    expect(await getSiteRule('example.com')).toEqual(expect.objectContaining({ popups: 'block', source: 'prompt' }));
    expect((await logEntries())[0].remembered).toBe(true);
  });

  it('does not remember anything when the choice is not remembered', async () => {
    const view = await openPrompt(newWindowEvent(), NOW);
    await resolvePrompt(view.id, { action: 'allow', remember: false }, NOW);
    expect(await getSiteRule('example.com')).toBeFalsy();
  });

  it('refuses a second answer to the same prompt', async () => {
    const view = await openPrompt(newWindowEvent(), NOW);
    await resolvePrompt(view.id, { action: 'block' }, NOW);
    await expect(resolvePrompt(view.id, { action: 'block' }, NOW)).rejects.toThrow('already been answered');
  });

  it('rejects an unknown action without changing anything', async () => {
    const view = await openPrompt(newWindowEvent(), NOW);
    await expect(resolvePrompt(view.id, { action: 'delete-everything' }, NOW)).rejects.toThrow('unknown action');
    expect(await pendingRecords()).toHaveLength(1);
    expect(chrome.tabs._removed).toEqual([]);
  });
});
