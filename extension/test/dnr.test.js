import { beforeEach, describe, expect, it } from 'vitest';
import { allowOnce, buildDynamicRules, conditionForKey, pruneOnceRules, syncDynamicRules } from '../background/dnr.js';
import { installChromeMock } from './chrome-mock.js';
import { setDomainRules, setSiteRule } from '../lib/storage.js';

let chrome;

beforeEach(() => {
  chrome = installChromeMock();
});

function domains(count, prefix = 'site') {
  return Array.from({ length: count }, (_, i) => `${prefix}${i}.example.test`);
}

describe('buildDynamicRules', () => {
  it('turns allow entries into allow rules that beat the static block rules', () => {
    const rules = buildDynamicRules({ domainRules: { allow: ['ok.example.test'], deny: [] }, siteRules: {} });
    expect(rules).toEqual([
      expect.objectContaining({
        id: 1,
        priority: 101,
        action: { type: 'allow' },
        condition: expect.objectContaining({ requestDomains: ['ok.example.test'] }),
      }),
    ]);
  });

  it('turns deny entries into a page redirect plus a block for other resources', () => {
    const rules = buildDynamicRules({ domainRules: { allow: [], deny: ['bad.example.test'] }, siteRules: {} });
    expect(rules).toHaveLength(2);
    expect(rules[0].action).toEqual({ type: 'redirect', redirect: { extensionPath: '/ui/blocked.html?r=user' } });
    expect(rules[0].condition.resourceTypes).toEqual(['main_frame', 'sub_frame']);
    expect(rules[1].action).toEqual({ type: 'block' });
    expect(rules[1].condition.resourceTypes).not.toContain('main_frame');
  });

  it('packs more than 2,000 domains into one rule per chunk', () => {
    const rules = buildDynamicRules({ domainRules: { allow: domains(4500), deny: [] }, siteRules: {} });
    expect(rules.map((rule) => rule.condition.requestDomains.length)).toEqual([2000, 2000, 500]);
  });

  it('pauses blocking on a site for the main frame only, at a higher priority than user lists', () => {
    const rules = buildDynamicRules({
      domainRules: { allow: [], deny: ['bad.example.test'] },
      siteRules: { 'example.com': { pauseBlocking: true, source: 'options' } },
    });
    const pause = rules.at(-1);
    expect(pause.action).toEqual({ type: 'allowAllRequests' });
    expect(pause.priority).toBe(200);
    expect(pause.condition).toEqual({ requestDomains: ['example.com'], resourceTypes: ['main_frame'] });
  });

  it('uses a path prefix for shared-host keys and skips keys that look unsafe', () => {
    expect(conditionForKey('sites.google.com/view')).toEqual({ urlFilter: '||sites.google.com/view' });
    expect(conditionForKey('evil*.com')).toBeNull();

    const rules = buildDynamicRules({
      domainRules: { allow: [], deny: [] },
      siteRules: {
        'sites.google.com/view': { pauseBlocking: true, source: 'options' },
        'evil*.com': { pauseBlocking: true, source: 'options' },
      },
    });
    expect(rules).toHaveLength(1);
    expect(rules[0].condition.urlFilter).toBe('||sites.google.com/view');
  });

  it('ignores site rules that do not pause blocking', () => {
    const rules = buildDynamicRules({
      domainRules: { allow: [], deny: [] },
      siteRules: { 'example.com': { popups: 'allow', source: 'prompt' } },
    });
    expect(rules).toEqual([]);
  });
});

describe('syncDynamicRules', () => {
  it('replaces the previous dynamic rules rather than adding to them', async () => {
    await setDomainRules({ allow: ['ok.example.test'], deny: ['bad.example.test'] });
    await syncDynamicRules();
    const firstCount = chrome.declarativeNetRequest._dynamic.size;
    await syncDynamicRules();
    expect(chrome.declarativeNetRequest._dynamic.size).toBe(firstCount);
    expect(firstCount).toBe(3);
  });

  it('removes all rules when the user has none left', async () => {
    await setDomainRules({ allow: ['ok.example.test'], deny: [] });
    await syncDynamicRules();
    await setDomainRules({ allow: [], deny: [] });
    await syncDynamicRules();
    expect(chrome.declarativeNetRequest._dynamic.size).toBe(0);
  });

  it('applies a pause from a stored site rule', async () => {
    await setSiteRule('example.com', { pauseBlocking: true, source: 'options' });
    await syncDynamicRules();
    const rules = [...chrome.declarativeNetRequest._dynamic.values()];
    expect(rules.map((rule) => rule.action.type)).toEqual(['allowAllRequests']);
  });
});

describe('allowOnce and pruneOnceRules', () => {
  it('adds a short session allow for the site and returns its id and expiry', async () => {
    const result = await allowOnce('https://news.example.com/story', 1_000);
    expect(result.key).toBe('example.com');
    expect(result.expiresAt).toBe(1_000 + 5 * 60 * 1000);
    const session = [...chrome.declarativeNetRequest._session.values()];
    expect(session).toEqual([expect.objectContaining({ id: result.id, action: { type: 'allowAllRequests' } })]);
  });

  it('gives each one-time allow a new id', async () => {
    const first = await allowOnce('https://a.example.com/', 0);
    const second = await allowOnce('https://b.example.org/', 0);
    expect(second.id).not.toBe(first.id);
  });

  it('refuses a URL that is not http or https', async () => {
    await expect(allowOnce('chrome://settings')).rejects.toThrow(TypeError);
  });

  it('removes only the one-time allows whose time has passed', async () => {
    const early = await allowOnce('https://a.example.com/', 0);
    const late = await allowOnce('https://b.example.org/', 10 * 60 * 1000);
    const removed = await pruneOnceRules(6 * 60 * 1000);
    expect(removed).toBe(1);
    const remaining = [...chrome.declarativeNetRequest._session.keys()];
    expect(remaining).toEqual([late.id]);
    expect(remaining).not.toContain(early.id);
  });
});
