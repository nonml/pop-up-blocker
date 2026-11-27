import { beforeEach, describe, expect, it } from 'vitest';
import { evaluateNewWindow, handleCreatedNavigationTarget, handleTabCreated, popupSignalKeys, samePage } from '../background/popups.js';
import { handleCommitted, redirectSignalKeys } from '../background/redirects.js';
import { handleContentMessage, handlePageEvent, handlePageScan } from '../background/page-events.js';
import { installChromeMock } from './chrome-mock.js';
import { recordClick, recordOpen, setPageFlags } from '../lib/page-state.js';
import { setSiteRule } from '../lib/storage.js';

const NOW = 1_000_000;
const OPENER = 'https://news.example.com/article';
const TARGET = 'https://ads.tracker.test/offer';
let chrome;

beforeEach(() => {
  chrome = installChromeMock();
  chrome.tabs._tabs.set(1, { id: 1, url: OPENER, windowId: 7 });
  chrome.tabs._tabs.set(2, { id: 2, url: 'about:blank', windowId: 7 });
  chrome.windows._windows.set(7, { id: 7, state: 'normal' });
});

async function logEntries() {
  return (await chrome.storage.local.get('log')).log ?? [];
}

describe('samePage', () => {
  it('ignores query and fragment, but not the path', () => {
    expect(samePage('https://a.test/x?y=1#z', 'https://a.test/x')).toBe(true);
    expect(samePage('https://a.test/x', 'https://a.test/y')).toBe(false);
    expect(samePage('https://a.test/x', 'https://b.test/x')).toBe(false);
  });
});

describe('popupSignalKeys', () => {
  const base = { openerUrl: OPENER, targetUrl: TARGET, frameCrossSite: false, burstCount: 1, hasActivation: true, features: '', click: null };

  it('adds the different-site signal for a new site', () => {
    expect(popupSignalKeys(base)).toEqual(['TARGET_DIFFERENT_SITE']);
  });

  it('adds the burst signal from the second pop-up', () => {
    expect(popupSignalKeys({ ...base, burstCount: 2 })).toContain('REPEAT_BURST');
  });

  it('flags a click that did not land on a link', () => {
    expect(popupSignalKeys({ ...base, click: { href: '', overlay: false, isLinkOrButton: false } })).toContain('CLICK_NOT_LINK');
  });
});

describe('evaluateNewWindow', () => {
  it('asks about a pop-up opened without a click by turning its tab into the prompt', async () => {
    await recordOpen(1, { ts: NOW - 100, kind: 'open', hasActivation: false, features: 'width=400' });
    const outcome = await evaluateNewWindow({ sourceTabId: 1, sourceFrameId: 0, tabId: 2, url: TARGET }, NOW);
    expect(outcome).toEqual({ decision: 'ask-pending', category: 'ad', score: 65 });
    expect(chrome.tabs._updated.at(-1).url).toContain('ui/prompt.html#');
    const pending = Object.values((await chrome.storage.session.get('pending')).pending);
    expect(pending).toEqual([expect.objectContaining({ placement: 'tab', category: 'ad', targetSite: 'tracker.test' })]);
    expect(await logEntries()).toEqual([]);
  });

  it('allows a pop-up that the user clicked for, and logs nothing when it scores zero', async () => {
    await recordClick(1, { ts: NOW - 100, href: TARGET, overlay: false, isLinkOrButton: true });
    const outcome = await evaluateNewWindow({ sourceTabId: 1, sourceFrameId: 0, tabId: 2, url: TARGET }, NOW);
    expect(outcome.decision).toBe('allow');
    expect(await logEntries()).toEqual([]);
  });

  it('allows a legitimate sign-in pop-up after a click and logs it as legit', async () => {
    const oauth = 'https://accounts.google.com/o/oauth2/auth?client_id=x';
    await recordClick(1, { ts: NOW - 100, href: oauth, overlay: false, isLinkOrButton: true });
    const outcome = await evaluateNewWindow({ sourceTabId: 1, sourceFrameId: 0, tabId: 3, url: oauth }, NOW);
    expect(outcome).toEqual({ decision: 'allow', category: 'legit', score: 0 });
    expect((await logEntries())[0].category).toBe('legit');
  });

  it('closes a pop-up when the user has told us to block this site', async () => {
    await setSiteRule('example.com', { popups: 'block', source: 'options' });
    await recordOpen(1, { ts: NOW - 100, kind: 'open', hasActivation: false, features: '' });
    const outcome = await evaluateNewWindow({ sourceTabId: 1, sourceFrameId: 0, tabId: 2, url: TARGET }, NOW);
    expect(outcome.decision).toBe('remembered-block');
    expect(chrome.tabs._removed).toEqual([2]);
  });

  it('adds the repeat-burst signal when the same page opens a second pop-up within 10 s', async () => {
    await evaluateNewWindow({ sourceTabId: 1, sourceFrameId: 0, tabId: 2, url: TARGET }, NOW);
    const second = await evaluateNewWindow({ sourceTabId: 1, sourceFrameId: 0, tabId: 3, url: TARGET }, NOW + 2_000);
    const reasons = (await logEntries()).at(-1).reasons.map((reason) => reason.id);
    expect(reasons).toContain('repeat-burst');
    expect(second).toBeDefined();
  });

  it('ignores a window with no opener', async () => {
    expect(await evaluateNewWindow({ sourceTabId: -1, tabId: 2, url: TARGET }, NOW)).toBeNull();
  });
});

describe('navigation-target and tabs.onCreated handlers', () => {
  it('scores a window from the navigation-target event', async () => {
    await handleCreatedNavigationTarget({ sourceTabId: 1, sourceFrameId: 0, tabId: 2, url: TARGET }, NOW);
    expect((await logEntries()).length).toBe(1);
  });

  it('scores a blank window from tabs.onCreated, and leaves a titled one alone', async () => {
    const blank = await handleTabCreated({ id: 4, openerTabId: 1, pendingUrl: 'about:blank' }, NOW);
    expect(blank).not.toBeNull();
    const titled = await handleTabCreated({ id: 5, openerTabId: 1, url: TARGET }, NOW);
    expect(titled).toBeNull();
  });
});

describe('redirects', () => {
  it('detects a tab-under: a new window, then a cross-site move with no click', async () => {
    chrome.webNavigation._frames.set('1:0', { url: OPENER });
    await handleCommitted({ tabId: 1, frameId: 0, url: OPENER, transitionType: 'typed' }, NOW - 3_000);
    await handleCreatedNavigationTarget({ sourceTabId: 1, sourceFrameId: 0, tabId: 2, url: TARGET }, NOW - 500);
    const outcome = await handleCommitted({ tabId: 1, frameId: 0, url: TARGET, transitionType: 'link' }, NOW);
    expect(outcome).toEqual({ decision: 'ask-pending', category: 'tabunder', score: 60 });
  });

  it('still detects a tab-under when the click was not on a link to the destination', async () => {
    chrome.webNavigation._frames.set('1:0', { url: OPENER });
    await handleCommitted({ tabId: 1, frameId: 0, url: OPENER, transitionType: 'typed' }, NOW - 3_000);
    await recordClick(1, { ts: NOW - 300, href: '', overlay: false, isLinkOrButton: true });
    await handleCreatedNavigationTarget({ sourceTabId: 1, sourceFrameId: 0, tabId: 2, url: TARGET }, NOW - 200);
    const outcome = await handleCommitted({ tabId: 1, frameId: 0, url: TARGET, transitionType: 'link' }, NOW);
    expect(outcome?.category).toBe('tabunder');
  });

  it('does not flag a move that follows a click on a link to that page', async () => {
    await handleCommitted({ tabId: 1, frameId: 0, url: OPENER, transitionType: 'typed' }, NOW - 3_000);
    await recordClick(1, { ts: NOW - 300, href: TARGET, overlay: false, isLinkOrButton: true });
    await handleCreatedNavigationTarget({ sourceTabId: 1, sourceFrameId: 0, tabId: 2, url: TARGET }, NOW - 200);
    expect(await handleCommitted({ tabId: 1, frameId: 0, url: TARGET, transitionType: 'link' }, NOW)).toBeNull();
  });

  it('does not treat a typed address as a tab-under', async () => {
    await handleCommitted({ tabId: 1, frameId: 0, url: OPENER, transitionType: 'link' }, NOW - 3_000);
    await handleCreatedNavigationTarget({ sourceTabId: 1, sourceFrameId: 0, tabId: 2, url: TARGET }, NOW - 500);
    expect(await handleCommitted({ tabId: 1, frameId: 0, url: TARGET, transitionType: 'typed' }, NOW)).toBeNull();
  });

  it('ignores subframe commits', async () => {
    expect(await handleCommitted({ tabId: 1, frameId: 3, url: TARGET, transitionType: 'link' }, NOW)).toBeNull();
  });

  it('detects three cross-site client redirects in 10 s with no click', async () => {
    const hops = ['https://a.test/', 'https://b.test/', 'https://c.test/', 'https://d.test/'];
    let outcome = null;
    for (const [index, url] of hops.entries()) {
      outcome = await handleCommitted(
        { tabId: 9, frameId: 0, url, transitionType: 'server_redirect', transitionQualifiers: index === 0 ? [] : ['client_redirect'] },
        NOW + index * 1_000,
      );
    }
    expect(outcome).toEqual({ decision: 'ask-pending', category: 'redirect', score: 50 });
  });

  it('does not flag a redirect chain that follows a click', () => {
    expect(redirectSignalKeys({ tabUnder: false, redirectCount: 3, userClicked: true })).toEqual([]);
    expect(redirectSignalKeys({ tabUnder: false, redirectCount: 2, userClicked: false })).toEqual([]);
  });
});

describe('page events', () => {
  const sender = (tabId, windowId = 7) => ({ url: OPENER, tab: { id: tabId, windowId } });

  it('exits fullscreen for a takeover with no video, and drops the window out of fullscreen', async () => {
    chrome.windows._windows.set(7, { id: 7, state: 'fullscreen' });
    const reply = await handlePageEvent(1, sender(1), 'fullscreen', { tag: 'DIV', sinceGestureMs: 500 }, NOW);
    expect(reply).toEqual({ exit: true });
    expect(chrome.windows._windows.get(7).state).toBe('maximized');
    expect((await logEntries())[0].category).toBe('fullscreen');
  });

  it('leaves a video fullscreen alone', async () => {
    expect(await handlePageEvent(1, sender(1), 'fullscreen', { tag: 'VIDEO', sinceGestureMs: 100 }, NOW)).toEqual({ exit: false });
    expect(await logEntries()).toEqual([]);
  });

  it('leaves a player box that holds a video alone', async () => {
    chrome.windows._windows.set(7, { id: 7, state: 'fullscreen' });
    expect(await handlePageEvent(1, sender(1), 'fullscreen', { tag: 'DIV', hasMedia: true, sinceGestureMs: 100 }, NOW)).toEqual({ exit: false });
    expect(chrome.windows._windows.get(7).state).toBe('fullscreen');
    expect(await logEntries()).toEqual([]);
  });

  it('does nothing to fullscreen when the setting is off', async () => {
    await chrome.storage.local.set({ settings: { fullscreenAutoExit: false } });
    chrome.windows._windows.set(7, { id: 7, state: 'fullscreen' });
    expect(await handlePageEvent(1, sender(1), 'fullscreen', { tag: 'DIV', sinceGestureMs: 500 }, NOW)).toEqual({ exit: false });
    expect(chrome.windows._windows.get(7).state).toBe('fullscreen');
  });

  it('logs a denied notification request', async () => {
    await handlePageEvent(1, sender(1), 'notification', {}, NOW);
    expect((await logEntries())[0]).toEqual(expect.objectContaining({ category: 'notification', decision: 'auto-deny' }));
  });

  it('asks about a scam page that locks the keyboard and has scam wording', async () => {
    await handlePageEvent(1, sender(1), 'keyboard-lock', {}, NOW);
    await handlePageScan(1, sender(1), { text: 'Your computer is infected. Call Microsoft Support now.', overlays: [] }, NOW);
    const pending = Object.values((await chrome.storage.session.get('pending')).pending);
    expect(pending).toEqual([expect.objectContaining({ kind: 'page', placement: 'window', category: 'scam' })]);
  });

  it('does not log a consent banner', async () => {
    const overlay = { ratio: 0.95, zIndex: 2000, ids: ['onetrust-consent-sdk'], classes: [], text: '' };
    await handlePageScan(1, sender(1), { text: 'hello', overlays: [overlay] }, NOW);
    expect(await logEntries()).toEqual([]);
  });

  it('opens at most one scam prompt per minute for the same page', async () => {
    await handlePageEvent(1, sender(1), 'beforeunload', {}, NOW);
    await handlePageScan(1, sender(1), { text: 'Virus detected', overlays: [] }, NOW);
    await handlePageScan(1, sender(1), { text: 'Virus detected', overlays: [] }, NOW + 10_000);
    const pending = Object.values((await chrome.storage.session.get('pending')).pending);
    expect(pending).toHaveLength(1);
    expect(pending[0].count).toBe(1);
  });

  it('does not prompt on a tab whose detection was suppressed', async () => {
    await setPageFlags(1, { suppressedUntil: NOW + 60_000 });
    await handlePageEvent(1, sender(1), 'beforeunload', {}, NOW);
    await handlePageScan(1, sender(1), { text: 'Virus detected', overlays: [] }, NOW);
    expect((await chrome.storage.session.get('pending')).pending ?? {}).toEqual({});
  });

  it('reports the notification permission for the page through handleContentMessage', async () => {
    expect(await handleContentMessage({ type: 'page-hello' }, sender(1))).toEqual(expect.objectContaining({ allowNotifications: false, blockPopups: false }));
    await setSiteRule('example.com', { notifications: 'allow', source: 'options' });
    expect(await handleContentMessage({ type: 'page-hello' }, sender(1))).toEqual(expect.objectContaining({ allowNotifications: true }));
  });

  it('tells the page to block window.open only where the user chose Block, and logs the refusal', async () => {
    await setSiteRule('example.com', { popups: 'block', source: 'prompt' });
    const hello = await handleContentMessage({ type: 'page-hello' }, sender(1));
    expect(hello.blockPopups).toBe(true);
    expect(hello.legitPatterns).toContain('accounts.google.com');
    await handleContentMessage({ type: 'page-event', kind: 'open-blocked', detail: { url: 'https://ads.test/x' } }, sender(1), NOW);
    expect((await logEntries()).at(-1)).toEqual(expect.objectContaining({ decision: 'remembered-block', remembered: true }));
  });

  it('records clicks from content messages', async () => {
    await handleContentMessage({ type: 'click', href: TARGET, overlay: false, isLinkOrButton: true }, sender(1), NOW);
    expect(await handleContentMessage({ type: 'unknown' }, sender(1))).toEqual({});
  });
});
