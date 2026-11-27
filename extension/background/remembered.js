/**
 * Remembered decisions (spec 5.5). Every detection path checks the site's rule before it prompts,
 * so a site the user answered once is not asked about again.
 *
 * - "allow" means the site is trusted: nothing is asked about it, whatever the score.
 * - "block" means the detection is blocked without asking, but only when it was serious enough to
 *   ask in the first place. A remembered block is about the site's pop-ups, not about every
 *   full-page element on the page, so a low score is left alone.
 */
import { getSiteRule } from '../lib/storage.js';

/** The rule for a site key, or null when the site has none. */
export async function ruleFor(site) {
  if (!site) return null;
  return getSiteRule(site);
}

/** What a remembered rule means for one scored event: "allow", "block" or null. */
export function rememberedAction({ siteRule, score, askThreshold }) {
  if (siteRule?.popups === 'allow') return 'allow';
  if (siteRule?.popups === 'block' && score >= askThreshold) return 'block';
  return null;
}
