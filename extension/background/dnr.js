/**
 * Dynamic and session declarativeNetRequest rules (spec 5.2). The static rulesets come from
 * rules/ads.json and rules/threats.json and are not touched here.
 *
 * Priorities: site pause 200, user deny 100, user allow 101, one-time allow 300.
 */
import { getDomainRules, getSiteRules } from '../lib/storage.js';
import { siteKey } from '../lib/site-key.js';

const CHUNK_SIZE = 2_000;
const ALL_TYPES = [
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'webtransport',
  'webbundle',
  'other',
];
const PAGE_TYPES = ['main_frame', 'sub_frame'];
const OTHER_TYPES = ALL_TYPES.filter((type) => type !== 'sub_frame' && type !== 'main_frame');
const PRIORITY_PAUSE = 200;
const PRIORITY_ALLOW = 101;
const PRIORITY_DENY = 100;
const PRIORITY_ONCE = 300;
const ONCE_TTL_MS = 5 * 60 * 1000;
/** Dynamic rule IDs from here up belong to the daily list delta (list-refresh.js). */
export const DELTA_ID_BASE = 1_000_000;
const KEY_PATTERN = /^[a-z0-9.-]+(\/[a-z0-9._~-]+)?$/;

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** The request condition for a site key: the host, or a host-plus-path prefix for shared hosts. */
export function conditionForKey(key) {
  if (!KEY_PATTERN.test(key)) return null;
  if (!key.includes('/')) return { requestDomains: [key] };
  return { urlFilter: `||${key}` };
}

/**
 * Pure: turn the stored rules into dynamic rules. Rule IDs are sequential from 1 and are rebuilt
 * on every sync, so no ID is ever reused for a different rule within one sync.
 */
export function buildDynamicRules({ domainRules, siteRules }) {
  const rules = [];
  const add = (rule) => {
    rules.push({ id: rules.length + 1, ...rule });
  };

  for (const domains of chunks(domainRules.allow, CHUNK_SIZE)) {
    add({ priority: PRIORITY_ALLOW, action: { type: 'allow' }, condition: { requestDomains: domains, resourceTypes: ALL_TYPES } });
  }

  const pageRedirect = { type: 'redirect', redirect: { extensionPath: '/ui/blocked.html?r=user' } };
  for (const domains of chunks(domainRules.deny, CHUNK_SIZE)) {
    add({ priority: PRIORITY_DENY, action: pageRedirect, condition: { requestDomains: domains, resourceTypes: PAGE_TYPES } });
    add({ priority: PRIORITY_DENY, action: { type: 'block' }, condition: { requestDomains: domains, resourceTypes: OTHER_TYPES } });
  }

  for (const [key, rule] of Object.entries(siteRules)) {
    if (rule.pauseBlocking !== true) continue;
    const condition = conditionForKey(key);
    if (condition === null) continue;
    add({
      priority: PRIORITY_PAUSE,
      action: { type: 'allowAllRequests' },
      condition: { ...condition, resourceTypes: ['main_frame'] },
    });
  }
  return rules;
}

/** Replace the user's dynamic rules with the ones derived from the stored settings. The delta rules stay. */
export function syncDynamicRules() {
  return exclusiveSync(syncNow);
}

let syncChain = Promise.resolve();
// Two syncs at once would read the same existing rules and then both try to add the same IDs.
function exclusiveSync(task) {
  const run = syncChain.then(task);
  syncChain = run.catch(() => undefined);
  return run;
}

async function syncNow() {
  const [domainRules, siteRules] = await Promise.all([getDomainRules(), getSiteRules()]);
  const addRules = buildDynamicRules({ domainRules, siteRules });
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: existing.filter((rule) => rule.id < DELTA_ID_BASE).map((rule) => rule.id),
    addRules,
  });
  return addRules.length;
}

/**
 * Allow everything on this site's top-level page for a few minutes. The rule lives in session
 * storage, so it is also gone when the browser closes.
 */
export async function allowOnce(url, now = Date.now()) {
  const key = siteKey(url);
  const condition = key === null ? null : conditionForKey(key);
  if (condition === null) throw new TypeError('URL cannot be allowed once');

  const session = await chrome.storage.session.get(['onceRules', 'nextOnceId']);
  const id = session.nextOnceId ?? 1;
  const onceRules = session.onceRules ?? {};
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [],
    addRules: [
      {
        id,
        priority: PRIORITY_ONCE,
        action: { type: 'allowAllRequests' },
        condition: { ...condition, resourceTypes: ['main_frame'] },
      },
    ],
  });
  onceRules[id] = { key, expiresAt: now + ONCE_TTL_MS };
  await chrome.storage.session.set({ onceRules, nextOnceId: id + 1 });
  return { id, key, expiresAt: onceRules[id].expiresAt };
}

/** Remove one-time rules whose time is up. Returns how many were removed. */
export async function pruneOnceRules(now = Date.now()) {
  const { onceRules = {} } = await chrome.storage.session.get('onceRules');
  const expired = Object.keys(onceRules)
    .map(Number)
    .filter((id) => onceRules[id].expiresAt <= now);
  if (expired.length === 0) return 0;

  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: expired, addRules: [] });
  for (const id of expired) delete onceRules[id];
  await chrome.storage.session.set({ onceRules });
  return expired.length;
}
