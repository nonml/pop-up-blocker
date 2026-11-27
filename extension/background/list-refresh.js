/**
 * Daily list delta (spec 5.2). The sinkhole writes `rules/delta.json` and `rules/delta-meta.json`
 * next to the extension after each list update. This reads them from the extension's own files
 * (no network) and swaps the delta into the dynamic rules with IDs from DELTA_ID_BASE up.
 *
 * Whether Chromium serves a changed file of an unpacked extension without a reload is an open
 * assumption. When the read fails, the result says "unreadable" and the options page offers a reload.
 */
import { DELTA_ID_BASE } from './dnr.js';

export const MAX_DELTA_RULES = 25_000;
export const THREAT_REDIRECT_PATH = '/ui/blocked.html?r=threat';
const APPLIED_KEY = 'deltaApplied';

/** Pure: true when the rule has exactly the shape the list builder emits. */
export function isValidDeltaRule(rule) {
  if (typeof rule !== 'object' || rule === null) return false;
  if (!Number.isInteger(rule.id) || rule.id < DELTA_ID_BASE || rule.id >= DELTA_ID_BASE + MAX_DELTA_RULES) return false;
  const action = rule.action;
  const actionOk =
    action?.type === 'block' ||
    (action?.type === 'redirect' && action.redirect?.extensionPath === THREAT_REDIRECT_PATH);
  const condition = rule.condition;
  return (
    actionOk &&
    Number.isInteger(rule.priority) &&
    Array.isArray(condition?.requestDomains) &&
    condition.requestDomains.every((domain) => typeof domain === 'string') &&
    Array.isArray(condition.resourceTypes)
  );
}

async function readJson(path) {
  const response = await fetch(chrome.runtime.getURL(path), { cache: 'no-store' });
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response.json();
}

/**
 * Apply the delta if its `generatedAt` is newer than the one already applied. Resolves to
 * `{ status: 'applied' | 'current' | 'unreadable' | 'invalid', count, generatedAt }`.
 */
export async function refreshLists() {
  let meta;
  try {
    meta = await readJson('rules/delta-meta.json');
  } catch {
    return { status: 'unreadable', count: 0, generatedAt: null };
  }
  if (typeof meta?.generatedAt !== 'string') return { status: 'invalid', count: 0, generatedAt: null };

  const applied = (await chrome.storage.local.get(APPLIED_KEY))[APPLIED_KEY];
  if (applied?.generatedAt === meta.generatedAt) {
    return { status: 'current', count: applied.count, generatedAt: meta.generatedAt };
  }

  let rules;
  try {
    rules = await readJson('rules/delta.json');
  } catch {
    return { status: 'unreadable', count: 0, generatedAt: meta.generatedAt };
  }
  if (!Array.isArray(rules) || rules.length > MAX_DELTA_RULES || !rules.every(isValidDeltaRule)) {
    return { status: 'invalid', count: 0, generatedAt: meta.generatedAt };
  }

  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: existing.filter((rule) => rule.id >= DELTA_ID_BASE).map((rule) => rule.id),
    addRules: rules,
  });
  await chrome.storage.local.set({ [APPLIED_KEY]: { generatedAt: meta.generatedAt, count: rules.length } });
  return { status: 'applied', count: rules.length, generatedAt: meta.generatedAt };
}
