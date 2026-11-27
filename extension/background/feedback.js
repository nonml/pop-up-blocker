/**
 * "This was wrong" on a log entry (spec 5.9). The feedback always points the opposite way from
 * what the entry decided, and it is stored as a site rule for the tab's site so the next pop-up
 * from that site gets the answer the user just asked for.
 */
import { getEntry, markFeedback } from '../lib/log.js';
import { getSiteRule, setSiteRule } from '../lib/storage.js';
import { syncDynamicRules } from './dnr.js';

export const FALSE_POSITIVE = 'false-positive';
export const FALSE_NEGATIVE = 'false-negative';

const BLOCKED_DECISIONS = new Set(['ask-block', 'auto-deny', 'auto-exit', 'remembered-block']);
const POPUP_CATEGORIES = new Set(['ad', 'scam', 'tabunder', 'redirect']);

/** Pure: a blocked decision is wrong as a false positive, an allowed one as a false negative. */
export function feedbackKind(entry) {
  return BLOCKED_DECISIONS.has(entry.decision) ? FALSE_POSITIVE : FALSE_NEGATIVE;
}

/**
 * Pure: the site-rule change that the feedback implies, or null when no site rule can express it.
 * A blocked entry the user calls wrong means "allow this site". An allowed entry the user calls
 * wrong means "block this site". Fullscreen exits cannot be remembered per site.
 */
export function oppositeRule(entry) {
  const key = entry.tabUrlSite;
  if (!key) return null;
  const wasBlocked = feedbackKind(entry) === FALSE_POSITIVE;

  if (entry.category === 'notification') {
    return wasBlocked ? { key, patch: { notifications: 'allow' } } : null;
  }
  if (POPUP_CATEGORIES.has(entry.category)) {
    return { key, patch: { popups: wasBlocked ? 'allow' : 'block' } };
  }
  return null;
}

/**
 * Record the feedback and apply the opposite site rule. Resolves to what was done. Throws when
 * the entry no longer exists, so the options page can say so.
 */
export async function reportWrong(id, now = Date.now()) {
  const entry = await getEntry(id);
  if (!entry) throw new Error('that log entry no longer exists');

  const feedback = feedbackKind(entry);
  const change = oppositeRule(entry);
  if (change === null) {
    await markFeedback(id, feedback);
    return { feedback, rule: null };
  }

  const current = await getSiteRule(change.key);
  const rule = await setSiteRule(change.key, {
    ...(current ?? {}),
    ...change.patch,
    source: 'feedback',
    createdAt: current?.createdAt ?? now,
  });
  await markFeedback(id, feedback);
  await syncDynamicRules();
  return { feedback, rule: { key: change.key, ...rule } };
}
