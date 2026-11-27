import { beforeEach, describe, expect, it } from 'vitest';
import { evaluateNewWindow, handleCreatedNavigationTarget } from '../background/popups.js';
import { handleCommitted } from '../background/redirects.js';
import { handlePageEvent, handlePageScan } from '../background/page-events.js';
import { resolvePrompt } from '../background/prompts.js';
import { installChromeMock } from './chrome-mock.js';
import { recordOpen } from '../lib/page-state.js';
import { getSiteRule, setSiteRule } from '../lib/storage.js';

const NOW = 1_000_000;
const OPENER = 'https://news.example.com/article';
const TARGET = 'https://ads.tracker.test/offer';
const SCAM_TEXT = 'Your computer is infected. Call Microsoft Support now.';
let chrome;

beforeEach(() => {
  chrome = installChromeMock();
  chrome.tabs._tabs.set(1, { id: 1, url: OPENER, windowId: 7 });
  chrome.tabs._tabs.set(2, { id: 2, url: 'about:blank', windowId: 7 });
  chrome.windows._windows.set(7, { id: 7, state: 'normal' });
});

const sender = (tabId, windowId = 7) => ({ url: OPENER, tab: { id: tabId, windowId } });

async function pending() {
  return Object.values((await chrome.storage.session.get('pending')).pending ?? {});
}

async function logEntries() {
  return (await chrome.storage.local.get('log')).log ?? [];
}

/** The page the user was on, with a scam overlay and scam wording: a page-level detection. */
async function scamPage(tabId = 1) {
  await handlePageEvent(tabId, sender(tabId), 'beforeunload', {}, NOW);
  await handlePageScan(tabId, sender(tabId), { text: SCAM_TEXT, overlays: [] }, NOW);
}

describe('a remembered allow is honoured by every detection path', () => {
  it('does not ask again about a page-level scam detection', async () => {
    await setSiteRule('example.com', { popups: 'allow', source: 'prompt' });
    await scamPage();
    expect(await pending()).toEqual([]);
    expect((await logEntries()).at(-1)).toEqual(expect.objectContaining({ decision: 'remembered-allow', remembered: true }));
  });

  it('does not ask again about a tab-under', async () => {
    chrome.webNavigation._frames.set('1:0', { url: OPENER });
    await setSiteRule('example.com', { popups: 'allow', source: 'prompt' });
    await handleCommitted({ tabId: 1, frameId: 0, url: OPENER, transitionType: 'typed' }, NOW - 3_000);
    await handleCreatedNavigationTarget({ sourceTabId: 1, sourceFrameId: 0, tabId: 2, url: TARGET }, NOW - 500);
    const outcome = await handleCommitted({ tabId: 1, frameId: 0, url: TARGET, transitionType: 'link' }, NOW);
    expect(outcome.decision).toBe('remembered-allow');
    expect(await pending()).toEqual([]);
  });

  it('does not ask again about a redirect chain', async () => {
    await setSiteRule('a.test', { popups: 'allow', source: 'prompt' });
    const hops = ['https://a.test/', 'https://b.test/', 'https://c.test/', 'https://d.test/'];
    let outcome = null;
    for (const [index, url] of hops.entries()) {
      outcome = await handleCommitted(
        { tabId: 9, frameId: 0, url, transitionType: 'server_redirect', transitionQualifiers: index === 0 ? [] : ['client_redirect'] },
        NOW + index * 1_000,
      );
    }
    expect(outcome.decision).toBe('remembered-allow');
    expect(await pending()).toEqual([]);
  });

  it('does not ask again about a burst of dialogs', async () => {
    await setSiteRule('example.com', { popups: 'allow', source: 'prompt' });
    for (let index = 0; index < 3; index++) {
      await handlePageEvent(1, sender(1), 'dialog', {}, NOW + index * 100);
    }
    expect(await pending()).toEqual([]);
  });

  it('still asks about a site that was never answered', async () => {
    await scamPage();
    expect(await pending()).toHaveLength(1);
  });

  it('covers a pop-up that arrives after the user answered, instead of asking again', async () => {
    await recordOpen(1, { ts: NOW - 100, kind: 'open', hasActivation: false, features: '' });
    await evaluateNewWindow({ sourceTabId: 1, sourceFrameId: 0, tabId: 2, url: TARGET }, NOW);
    const [record] = await pending();
    await resolvePrompt(record.id, { action: 'allow', remember: true }, NOW);

    // A pop-up that was being scored while the user answered must not ask the same question again.
    await recordOpen(1, { ts: NOW + 100, kind: 'open', hasActivation: false, features: '' });
    const outcome = await evaluateNewWindow({ sourceTabId: 1, sourceFrameId: 0, tabId: 3, url: TARGET }, NOW + 100);
    expect(outcome.decision).toBe('remembered-allow');
    expect(await pending()).toEqual([]);
  });
});

describe('a remembered block is honoured by the page-level paths', () => {
  it('sends the tab to the blocked page instead of asking', async () => {
    await setSiteRule('example.com', { popups: 'block', source: 'prompt' });
    await scamPage();
    expect(await pending()).toEqual([]);
    expect(chrome.tabs._updated.at(-1).url).toContain('ui/blocked.html');
  });

  it('leaves a low score alone: a remembered block is about pop-ups, not about every overlay', async () => {
    await setSiteRule('example.com', { popups: 'block', source: 'prompt' });
    await handlePageScan(1, sender(1), { text: 'hello', overlays: [{ ratio: 0.95, zIndex: 2000, ids: [], classes: [], text: '' }] }, NOW);
    expect(chrome.tabs._updated).toEqual([]);
    expect(await pending()).toEqual([]);
  });
});

describe('the prompt remembers the choice', () => {
  it('stops asking after the user allows the site in the prompt', async () => {
    await recordOpen(1, { ts: NOW - 100, kind: 'open', hasActivation: false, features: '' });
    await evaluateNewWindow({ sourceTabId: 1, sourceFrameId: 0, tabId: 2, url: TARGET }, NOW);
    const [record] = await pending();
    await resolvePrompt(record.id, { action: 'allow', remember: true }, NOW);

    // The next pop-up from the same site is allowed without asking.
    await recordOpen(1, { ts: NOW + 5_000, kind: 'open', hasActivation: false, features: '' });
    const outcome = await evaluateNewWindow({ sourceTabId: 1, sourceFrameId: 0, tabId: 3, url: TARGET }, NOW + 5_000);
    expect(outcome.decision).toBe('remembered-allow');
    expect(await pending()).toEqual([]);
  });

  it('stores the rule under the site the prompt names', async () => {
    await setSiteRule('example.com', { notifications: 'allow', source: 'options' });
    await recordOpen(1, { ts: NOW - 100, kind: 'open', hasActivation: false, features: '' });
    await evaluateNewWindow({ sourceTabId: 1, sourceFrameId: 0, tabId: 2, url: TARGET }, NOW);
    const [record] = await pending();
    await resolvePrompt(record.id, { action: 'allow', remember: true }, NOW);
    const rule = await getSiteRule('example.com');
    expect(rule.popups).toBe('allow');
    // The notification permission on the same site survives the answer about pop-ups.
    expect(rule.notifications).toBe('allow');
  });

  it('names the site the redirect chain started from, so the choice is remembered', async () => {
    const hops = ['https://a.test/', 'https://b.test/', 'https://c.test/', 'https://d.test/'];
    for (const [index, url] of hops.entries()) {
      await handleCommitted(
        { tabId: 9, frameId: 0, url, transitionType: 'server_redirect', transitionQualifiers: index === 0 ? [] : ['client_redirect'] },
        NOW + index * 1_000,
      );
    }
    const [record] = await pending();
    expect(record.openerSite).toBe('a.test');
  });
});
