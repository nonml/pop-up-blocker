/**
 * Decision log in chrome.storage.local (spec 5.8). Entries keep only sites, never full URLs, so
 * a log export cannot reveal the paths or query strings a user visited.
 */
import { siteKey } from './site-key.js';

export const LOG_CAP = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const REASON_TEXT_MAX = 200;
const URL_IN_TEXT = /https?:\/\/\S+/g;

// Storage writes are read-modify-write, so they run one at a time.
let chain = Promise.resolve();
function exclusive(task) {
  const run = chain.then(task);
  chain = run.catch(() => undefined);
  return run;
}

function newId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function cleanReason(reason) {
  return {
    id: String(reason?.id ?? 'unknown').slice(0, 40),
    weight: Number.isFinite(reason?.weight) ? reason.weight : 0,
    text: String(reason?.text ?? '').replace(URL_IN_TEXT, '[url]').slice(0, REASON_TEXT_MAX),
  };
}

/**
 * Build the stored record from a raw event. The tab and target URLs are reduced to site keys here,
 * and every other field is copied through a whitelist.
 */
export function toRecord(entry, now = Date.now()) {
  return {
    id: typeof entry.id === 'string' ? entry.id : newId(),
    ts: Number.isFinite(entry.ts) ? entry.ts : now,
    tabUrlSite: entry.tabSite ?? (entry.tabUrl ? siteKey(entry.tabUrl) : null),
    targetSite: entry.targetSite ?? (entry.targetUrl ? siteKey(entry.targetUrl) : null),
    category: String(entry.category ?? 'unknown'),
    score: Number.isFinite(entry.score) ? entry.score : 0,
    reasons: Array.isArray(entry.reasons) ? entry.reasons.slice(0, 20).map(cleanReason) : [],
    decision: String(entry.decision ?? 'allow'),
    remembered: entry.remembered === true,
    ...(entry.feedback ? { feedback: entry.feedback } : {}),
  };
}

/** Append one event. Keeps the newest LOG_CAP entries. Resolves to the stored record. */
export function append(entry, now = Date.now()) {
  return exclusive(async () => {
    const record = toRecord(entry, now);
    const { log = [] } = await chrome.storage.local.get('log');
    log.push(record);
    if (log.length > LOG_CAP) log.splice(0, log.length - LOG_CAP);
    await chrome.storage.local.set({ log });
    return record;
  });
}

/** Drop entries older than `days`, then cap the total at `cap`. Resolves to the number removed. */
export function prune(now, days, cap = LOG_CAP) {
  return exclusive(async () => {
    const { log = [] } = await chrome.storage.local.get('log');
    const cutoff = now - days * DAY_MS;
    let kept = log.filter((record) => record.ts >= cutoff);
    if (kept.length > cap) kept = kept.slice(kept.length - cap);
    const removed = log.length - kept.length;
    if (removed > 0) await chrome.storage.local.set({ log: kept });
    return removed;
  });
}

/** Newest first. Filters are optional. */
export async function query({ category, decision, limit = 100 } = {}) {
  const { log = [] } = await chrome.storage.local.get('log');
  const out = [];
  for (let i = log.length - 1; i >= 0 && out.length < limit; i--) {
    const record = log[i];
    if (category && record.category !== category) continue;
    if (decision && record.decision !== decision) continue;
    out.push(record);
  }
  return out;
}

/** Remove every entry. Used by the options page's Clear button. */
export function clear() {
  return exclusive(() => chrome.storage.local.set({ log: [] }));
}

/** One stored entry by ID, or null. */
export async function getEntry(id) {
  const { log = [] } = await chrome.storage.local.get('log');
  return log.find((record) => record.id === id) ?? null;
}

/** Store the user's feedback on one entry. Resolves to the updated record, or null if it is gone. */
export function markFeedback(id, feedback) {
  return exclusive(async () => {
    const { log = [] } = await chrome.storage.local.get('log');
    const record = log.find((entry) => entry.id === id);
    if (!record) return null;
    record.feedback = feedback;
    await chrome.storage.local.set({ log });
    return record;
  });
}
