/**
 * Message router for the extension's own pages (options, popup, prompt, blocked). Content scripts
 * and web pages cannot reach it: the sender must be an extension page.
 */
import { append, clear, query } from '../lib/log.js';
import { siteKey } from '../lib/site-key.js';
import {
  cleanDomain,
  getDomainRules,
  getSettings,
  getSiteRule,
  getSiteRules,
  setDomainRules,
  setSettings,
  setSiteRule,
} from '../lib/storage.js';
import { allowOnce, syncDynamicRules } from './dnr.js';
import { reportWrong } from './feedback.js';
import { refreshLists } from './list-refresh.js';
import { lastSiteFor } from './navigation-hint.js';
import { handleContentMessage } from './page-events.js';
import { getPrompt, resolvePrompt } from './prompts.js';
import { createSinkholeClient } from './sinkhole-client.js';

/** True only for pages that the extension itself serves. */
export function isExtensionPage(sender) {
  return typeof sender?.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
}

async function sinkhole() {
  return createSinkholeClient((await getSettings()).sinkhole);
}

/** Everything the toolbar popup shows for one tab. */
async function popupStatus({ tabId }) {
  const tab = await chrome.tabs.get(tabId);
  const site = siteKey(tab.url ?? '');
  const matched = await chrome.declarativeNetRequest.getMatchedRules({ tabId }).catch(() => ({ rulesMatchedInfo: [] }));
  const decisions = site ? (await query({ limit: 500 })).filter((entry) => entry.tabUrlSite === site).slice(0, 5) : [];
  const rule = site ? await getSiteRule(site) : null;
  return {
    site,
    blockedCount: matched.rulesMatchedInfo.length,
    paused: rule?.pauseBlocking === true,
    decisions,
    sinkhole: await (await sinkhole()).status(),
  };
}

/** Allow a whole site after the blocked page's confirm step. */
async function allowSite({ site, confirmed }, sender) {
  // Only the top-level blocked page of a tab may do this, and only for the site that tab was sent
  // to. A blocked page embedded as a frame inside another site must not be able to allow that site.
  if (sender?.frameId !== 0 || sender.tab?.id === undefined) throw new Error('allowing a site works only from the blocked page itself');
  if (confirmed !== true) throw new Error('allowing a blocked site needs the confirm step');
  const domain = cleanDomain(site);
  if (domain === null) throw new Error('not a valid site');
  if (domain !== (await lastSiteFor(sender.tab.id))) throw new Error('that site is not the one this tab was sent to');
  const rules = await getDomainRules();
  const saved = await setDomainRules({ allow: [...rules.allow, domain], deny: rules.deny.filter((d) => d !== domain) });
  await syncDynamicRules();
  // The DNS sinkhole blocks the same lists. Ask it too; this only works when it is switched on, and
  // it takes effect after its next list rebuild.
  const dns = await (await sinkhole()).allow(domain);
  return { ...saved, sinkhole: dns };
}

const handlers = {
  'settings:get': () => getSettings(),
  'settings:set': (payload) => setSettings(payload),
  'site-rules:get': () => getSiteRules(),
  'site-rule:set': async ({ key, rule }) => {
    const saved = await setSiteRule(key, rule);
    await syncDynamicRules();
    return saved;
  },
  'domain-rules:get': () => getDomainRules(),
  'domain-rules:set': async (payload) => {
    const saved = await setDomainRules(payload);
    await syncDynamicRules();
    return saved;
  },
  'log:query': (payload) => query(payload ?? {}),
  'log:append': (payload) => append(payload ?? {}),
  'log:clear': () => clear(),
  'log:feedback': ({ id }) => reportWrong(id),
  'once:allow': ({ url }) => allowOnce(url),
  'prompt:get': ({ id }) => getPrompt(id),
  'prompt:resolve': ({ id, action, remember }) => resolvePrompt(id, { action, remember: remember === true }),
  'popup:status': popupStatus,
  'sinkhole:status': async () => (await sinkhole()).status(),
  'sinkhole:pause': async (payload) => (await sinkhole()).pause(payload?.minutes),
  'sinkhole:resume': async () => (await sinkhole()).resume(),
  'blocked:info': async (_payload, sender) => ({
    site: sender.frameId !== 0 || sender.tab?.id === undefined ? null : await lastSiteFor(sender.tab.id),
  }),
  'blocked:allow-site': allowSite,
  'lists:check': () => refreshLists(),
  'extension:reload': () => {
    setTimeout(() => chrome.runtime.reload(), 100);
    return true;
  },
  'about:info': async () => ({
    version: chrome.runtime.getManifest().version,
    dynamicRules: (await chrome.declarativeNetRequest.getDynamicRules()).length,
    staticRulesets: (await chrome.declarativeNetRequest.getEnabledRulesets()).length,
    siteRules: Object.keys(await getSiteRules()).length,
  }),
};

/** Dispatch one message. Throws for unknown types and invalid payloads. */
export async function handleMessage(message, sender) {
  if (!isExtensionPage(sender)) throw new Error('messages are only accepted from extension pages');
  const handler = Object.hasOwn(handlers, message?.type) ? handlers[message.type] : undefined;
  if (!handler) throw new Error(`unknown message type: ${String(message?.type)}`);
  return handler(message.payload, sender);
}

/**
 * Register the listener. Call once, at the top level of the service worker. Extension pages get
 * { ok, result } replies. Content scripts share this channel, so they get the raw reply that
 * page-events.js returns, which the isolated world reads directly.
 */
export function installMessageListener() {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!isExtensionPage(sender)) {
      handleContentMessage(message, sender).then(sendResponse, () => sendResponse({}));
      return true;
    }
    handleMessage(message, sender).then(
      (result) => sendResponse({ ok: true, result }),
      (error) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
    );
    return true;
  });
}
