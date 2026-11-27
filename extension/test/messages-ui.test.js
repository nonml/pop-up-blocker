import { beforeEach, describe, expect, it } from 'vitest';
import { handleMessage } from '../background/messages.js';
import { handleBeforeNavigate } from '../background/navigation-hint.js';
import { append } from '../lib/log.js';
import { getDomainRules, setSettings } from '../lib/storage.js';
import { installChromeMock } from './chrome-mock.js';

let chrome;
const page = (tabId) => ({ url: chrome.runtime.getURL('ui/blocked.html'), tab: { id: tabId }, frameId: 0 });

beforeEach(() => {
  chrome = installChromeMock();
  chrome.tabs._tabs.set(1, { id: 1, url: 'https://news.example.com/a', windowId: 7 });
});

describe('ui messages', () => {
  it('reports popup status for a tab', async () => {
    await append({ tabSite: 'example.com', targetSite: 'x.test', category: 'ad', decision: 'ask-block' });
    const status = await handleMessage({ type: 'popup:status', payload: { tabId: 1 } }, page(9));
    expect(status).toEqual(expect.objectContaining({ site: 'example.com', blockedCount: 0, paused: false }));
    expect(status.decisions).toHaveLength(1);
    expect(status.sinkhole).toEqual({ connected: false, reason: 'disabled' });
  });

  it('returns the site the blocked tab was sent to, and only allows it after the confirm step', async () => {
    await handleBeforeNavigate({ frameId: 0, tabId: 4, url: 'https://evil.test/login' });
    await handleBeforeNavigate({ frameId: 0, tabId: 4, url: chrome.runtime.getURL('ui/blocked.html?r=threat') });
    expect(await handleMessage({ type: 'blocked:info' }, page(4))).toEqual({ site: 'evil.test' });
    await expect(handleMessage({ type: 'blocked:allow-site', payload: { site: 'evil.test' } }, page(4))).rejects.toThrow('confirm');
    await handleMessage({ type: 'blocked:allow-site', payload: { site: 'evil.test', confirmed: true } }, page(4));
    expect((await getDomainRules()).allow).toEqual(['evil.test']);
    expect([...chrome.declarativeNetRequest._dynamic.values()].some((rule) => rule.action.type === 'allow')).toBe(true);
  });

  it('does not let a framed blocked page read or allow its tab site', async () => {
    await handleBeforeNavigate({ frameId: 0, tabId: 4, url: 'https://news.test/' });
    const framed = { ...page(4), frameId: 7 };
    expect(await handleMessage({ type: 'blocked:info' }, framed)).toEqual({ site: null });
    await expect(handleMessage({ type: 'blocked:allow-site', payload: { site: 'news.test', confirmed: true } }, framed)).rejects.toThrow('blocked page itself');
    expect((await getDomainRules()).allow).toEqual([]);
  });

  it('refuses to allow a site other than the one the tab was sent to', async () => {
    await handleBeforeNavigate({ frameId: 0, tabId: 4, url: 'https://evil.test/' });
    await expect(handleMessage({ type: 'blocked:allow-site', payload: { site: 'bank.test', confirmed: true } }, page(4))).rejects.toThrow('not the one');
  });

  it('ignores subframe navigations for the hint', async () => {
    expect(await handleBeforeNavigate({ frameId: 2, tabId: 4, url: 'https://evil.test/' })).toBeNull();
  });

  it('answers about:info and sinkhole status', async () => {
    expect(await handleMessage({ type: 'about:info' }, page(1))).toEqual({ version: '0.1.0', dynamicRules: 0, staticRulesets: 2, siteRules: 0 });
    await setSettings({ sinkhole: { enabled: false } });
    expect(await handleMessage({ type: 'sinkhole:status' }, page(1))).toEqual({ connected: false, reason: 'disabled' });
  });

  it('rejects messages from web pages', async () => {
    await expect(handleMessage({ type: 'about:info' }, { url: 'https://evil.test/' })).rejects.toThrow('extension pages');
  });
});
