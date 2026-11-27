import { SIGNALS } from './signals.js';

export const ASK_THRESHOLD = 50;
export const MIN_SCORE = 0;
export const MAX_SCORE = 200;

/**
 * Add up the signals for one event. `keys` are keys of SIGNALS. Duplicates count once. `bonus` adds
 * points that are not a signal of their own, such as several scam hits (see scamPoints).
 * Returns the clamped score, the category of the strongest category-bearing signal, and the reasons.
 */
export function scoreSignals(keys, bonus = 0) {
  const unique = [...new Set(keys)].map((key) => {
    const signal = SIGNALS[key];
    if (!signal) throw new TypeError(`unknown signal: ${key}`);
    return signal;
  });

  const total = unique.reduce((sum, signal) => sum + signal.weight, 0) + bonus;
  const score = Math.min(MAX_SCORE, Math.max(MIN_SCORE, total));

  let category = 'none';
  let best = -Infinity;
  for (const signal of unique) {
    if (signal.category && signal.weight > best) {
      best = signal.weight;
      category = signal.category;
    }
  }

  const reasons = unique.map((signal) => ({ id: signal.id, text: signal.reason, weight: signal.weight }));
  return { score, category, reasons };
}

/**
 * Turn a scored event into a decision (spec 5.4 and 5.5).
 *
 * - `legit` is set when a legitimate pattern matched and the pop-up had a user click: allow, no prompt.
 * - notification and fullscreen are automatic, so they never ask.
 * - A remembered site rule decides next.
 * - Otherwise the score decides: at or above the threshold asks (logged as ask-pending until the prompt
 *   exists), and below it allows.
 */
export function classify({ result, legit = false, siteRule = null, askThreshold = ASK_THRESHOLD }) {
  if (legit) return { decision: 'allow', category: 'legit' };
  if (result.category === 'notification') return { decision: 'auto-deny', category: 'notification' };
  if (result.category === 'fullscreen') return { decision: 'auto-exit', category: 'fullscreen' };
  if (siteRule?.popups === 'allow') return { decision: 'remembered-allow', category: result.category };
  if (siteRule?.popups === 'block') return { decision: 'remembered-block', category: result.category };
  if (result.score >= askThreshold) return { decision: 'ask-pending', category: result.category };
  return { decision: 'allow', category: result.category };
}
