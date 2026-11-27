/**
 * Tab-under and forced-redirect detection (spec 5.3), from `webNavigation.onCommitted`.
 *
 * Only the top frame counts. The per-tab site history lives in session storage, so it survives a
 * service-worker restart but not a browser restart.
 */
import { append } from '../lib/log.js';
import { blockTab, openPrompt } from './prompts.js';
import { createdWithin, getTabHints, recentClick, recentClientRedirects, recordCommit, setPageFlags } from '../lib/page-state.js';
import { rememberedAction, ruleFor } from './remembered.js';
import { classify, scoreSignals } from '../lib/scoring.js';
import { siteKey } from '../lib/site-key.js';
import { getSettings } from '../lib/storage.js';

export const TAB_UNDER_WINDOW_MS = 1_500;
export const REDIRECT_WINDOW_MS = 10_000;
export const REDIRECT_MIN_COUNT = 3;

/** Transitions the user chose on purpose. A tab-under is never one of these. */
const USER_TRANSITIONS = new Set(['typed', 'auto_bookmark']);

/**
 * Pure: the keys for one committed navigation. `tabUnder` means the tab created a window moments
 * ago and then moved to another site with no user action. `redirectCount` counts the recent
 * cross-site client redirects, including this one.
 */
export function redirectSignalKeys({ tabUnder, redirectCount, userClicked }) {
  const keys = [];
  if (tabUnder) keys.push('TAB_UNDER');
  if (redirectCount >= REDIRECT_MIN_COUNT && !userClicked) keys.push('REDIRECT_CHAIN');
  return keys;
}

/**
 * Pure: whether the user's last click was on a link to the page the tab just moved to. A click
 * anywhere else does not explain the move: tab-unders are triggered by a click, and then the
 * script moves the tab itself.
 */
export function clickExplainsNavigation(click, url) {
  if (!click || !click.href) return false;
  const target = siteKey(url);
  return target !== null && siteKey(click.href) === target;
}

/**
 * Pure: the site a chain of redirects started from. The last commit that was not a client redirect
 * is where the user was before the chain began. A decision about the chain belongs to that site,
 * and to no other one: the intermediate hops are not sites the user visited on purpose.
 */
export function chainOriginSite(commits) {
  for (let index = commits.length - 1; index >= 0; index--) {
    if (!commits[index].clientRedirect) return commits[index].site;
  }
  return commits[0]?.site ?? null;
}

export async function handleCommitted(details, now = Date.now()) {
  if (details.frameId !== 0) return null;
  const site = siteKey(details.url);
  if (site === null) return null;

  const transitionType = details.transitionType ?? '';
  const clientRedirect = (details.transitionQualifiers ?? []).includes('client_redirect');
  const { commits } = await getTabHints(details.tabId);
  const previous = commits.at(-1);
  const crossSite = previous !== undefined && previous.site !== site;

  await recordCommit(details.tabId, { ts: now, site, crossSite, clientRedirect, transitionType });
  // A new site starts clean: the old page's beforeunload, keyboard lock and "allowed" choice say
  // nothing about this one.
  if (crossSite) await setPageFlags(details.tabId, { beforeunload: false, keyboardLock: false, suppressedUntil: 0, page: null });

  const tabUnder =
    crossSite &&
    !USER_TRANSITIONS.has(transitionType) &&
    (await createdWithin(details.tabId, now, TAB_UNDER_WINDOW_MS)) &&
    !clickExplainsNavigation(await recentClick(details.tabId, now, TAB_UNDER_WINDOW_MS), details.url);

  const redirects = await recentClientRedirects(details.tabId, now, REDIRECT_WINDOW_MS);
  const userClicked = (await recentClick(details.tabId, now, REDIRECT_WINDOW_MS)) !== null;

  const keys = redirectSignalKeys({ tabUnder, redirectCount: redirects.length, userClicked });
  if (keys.length === 0) return null;

  const result = scoreSignals(keys);
  const { askThreshold } = await getSettings();
  // The site the decision belongs to: where the user was when it started. A tab-under belongs to
  // the page that opened the window, a redirect chain to the site the chain started on. The prompt
  // stores the rule under this same key, so the choice is remembered for the next time.
  const openerSite = tabUnder ? (previous?.site ?? null) : chainOriginSite(commits);
  // A site the user already answered is never asked again (spec 5.5).
  const siteRule = await ruleFor(openerSite);
  const remembered = rememberedAction({ siteRule, score: result.score, askThreshold });
  if (remembered !== null) {
    const decision = remembered === 'allow' ? 'remembered-allow' : 'remembered-block';
    await append({
      tabSite: openerSite,
      targetSite: site,
      category: result.category,
      score: result.score,
      reasons: result.reasons,
      decision,
      remembered: true,
      ts: now,
    });
    if (remembered === 'block') {
      if (tabUnder) await chrome.tabs.goBack(details.tabId).catch(() => undefined);
      else await blockTab(details.tabId);
    }
    return { decision, category: result.category, score: result.score };
  }

  // Redirects are never enforced by closing the tab: the user decides through the prompt.
  const { decision, category } = classify({ result, askThreshold });
  if (decision === 'ask-pending') {
    const prompt = await openPrompt({
      kind: 'page',
      openerTabId: details.tabId,
      openerSite,
      targetUrl: details.url,
      targetSite: site,
      category,
      score: result.score,
      reasons: result.reasons,
    }, now);
    // The user answered for this site while the move was being scored: the answer covers it.
    if (prompt.decision) {
      await append({
        tabSite: openerSite,
        targetSite: site,
        category: result.category,
        score: result.score,
        reasons: result.reasons,
        decision: prompt.decision,
        remembered: true,
        ts: now,
      });
      return { decision: prompt.decision, category: result.category, score: result.score };
    }
  }
  return { decision, category, score: result.score };
}
