/**
 * Pop-up detection (spec 5.3 to 5.5). A new window is scored from browser-level facts (its opener,
 * its target) and page-level hints (clicks and opens recorded by the content scripts). Nothing is
 * closed here except a site the user has told us to block. "Ask" is logged as ask-pending until the
 * prompt exists.
 */
import { append } from '../lib/log.js';
import { isLegitTarget } from '../lib/legit-patterns.js';
import { getTabHints, recentClick, recentOpen, recordBurst, recordCreated } from '../lib/page-state.js';
import { openPrompt } from './prompts.js';
import { classify, scoreSignals } from '../lib/scoring.js';
import { siteKey } from '../lib/site-key.js';
import { getSettings, getSiteRule } from '../lib/storage.js';

export const CLICK_WINDOW_MS = 1_500;
export const OPEN_WINDOW_MS = 1_500;
const REPEAT_BURST_MIN = 2;

/** Two URLs point at the same page when origin and path match. The query and fragment are ignored. */
export function samePage(a, b) {
  try {
    const left = new URL(a);
    const right = new URL(b);
    return left.origin === right.origin && left.pathname === right.pathname;
  } catch {
    return false;
  }
}

/**
 * Pure: the signal keys for one pop-up. `facts` carries browser facts (`openerUrl`, `targetUrl`,
 * `frameCrossSite`, `burstCount`) and page hints (`hasActivation`, `features`, `click`).
 */
export function popupSignalKeys(facts) {
  const keys = [];
  if (facts.frameCrossSite) keys.push('OPENER_CROSS_SITE_FRAME');
  if (siteKey(facts.targetUrl) !== siteKey(facts.openerUrl)) keys.push('TARGET_DIFFERENT_SITE');
  if (facts.hasActivation === false) keys.push('NO_USER_ACTIVATION');
  if (facts.features) keys.push('POPUP_WINDOW_FEATURES');
  if (facts.targetUrl === 'about:blank') keys.push('BLANK_THEN_WRITTEN');
  if (facts.burstCount >= REPEAT_BURST_MIN) keys.push('REPEAT_BURST');

  const { click } = facts;
  if (click) {
    if (click.href && samePage(click.href, facts.targetUrl)) keys.push('CLICK_MATCHED_TARGET');
    if (click.overlay) keys.push('CLICK_ON_OVERLAY');
    if (!click.isLinkOrButton) keys.push('CLICK_NOT_LINK');
  }
  return keys;
}

/**
 * Score and decide one new window. `now` is injectable for tests. Returns the decision, or null
 * when the window was already handled.
 */
export async function evaluateNewWindow({ sourceTabId, sourceFrameId, tabId, url }, now = Date.now()) {
  if (sourceTabId === undefined || sourceTabId < 0) return null;

  const hints = await getTabHints(sourceTabId);
  if (hints.suppressedUntil > now) return { decision: 'allow', category: 'none', score: 0 };

  const [tab, frame, click, open, burstCount, settings] = await Promise.all([
    chrome.tabs.get(sourceTabId).catch(() => null),
    chrome.webNavigation.getFrame({ tabId: sourceTabId, frameId: sourceFrameId ?? 0 }).catch(() => null),
    recentClick(sourceTabId, now, CLICK_WINDOW_MS),
    recentOpen(sourceTabId, now, OPEN_WINDOW_MS),
    recordBurst(sourceTabId, now),
    getSettings(),
  ]);

  const openerUrl = tab?.url ?? '';
  const frameUrl = frame?.url ?? openerUrl;
  const targetUrl = url || 'about:blank';

  // An untrusted page can lie about its hints, so activation is taken from a recorded click or
  // from a page-reported open, and the browser's own events decide everything else.
  const hasActivation = open?.hasActivation ?? (click ? true : null);
  const facts = {
    openerUrl,
    targetUrl,
    frameCrossSite: (sourceFrameId ?? 0) !== 0 && frame !== null && siteKey(frameUrl) !== siteKey(openerUrl),
    burstCount,
    hasActivation,
    features: open?.features ?? '',
    click,
  };

  const keys = popupSignalKeys(facts);
  const legit = isLegitTarget(targetUrl) && hasActivation === true;
  const result = scoreSignals(keys);
  const openerSite = siteKey(openerUrl);
  const siteRule = openerSite ? await getSiteRule(openerSite) : null;
  const { decision, category } = classify({ result, legit, siteRule, askThreshold: settings.askThreshold });

  if (decision === 'remembered-block') {
    await chrome.tabs.remove(tabId).catch(() => undefined);
    // Put the user back on the page they were reading.
    await chrome.tabs.update(sourceTabId, { active: true }).catch(() => undefined);
  }

  if (decision === 'ask-pending') {
    const prompt = await openPrompt(
      {
        kind: 'new-window',
        tabId,
        openerTabId: sourceTabId,
        targetUrl,
        openerSite,
        targetSite: siteKey(targetUrl),
        category,
        score: result.score,
        reasons: result.reasons,
      },
      now,
    );
    // The user answered for this site while the pop-up was being scored: the answer covers it.
    if (prompt.decision) {
      await append({
        tabUrl: openerUrl,
        targetUrl,
        category,
        score: result.score,
        reasons: result.reasons,
        decision: prompt.decision,
        remembered: true,
        ts: now,
      });
      return { decision: prompt.decision, category, score: result.score };
    }
    return { decision, category, score: result.score };
  }

  if (decision !== 'allow' || result.score > 0 || legit) {
    await append({
      tabUrl: openerUrl,
      targetUrl,
      category: legit ? 'legit' : category,
      score: result.score,
      reasons: result.reasons,
      decision,
      remembered: decision.startsWith('remembered'),
      ts: now,
    });
  }
  return { decision, category, score: result.score };
}

/** `webNavigation.onCreatedNavigationTarget`: the primary event for a pop-up (spec 5.3). */
export async function handleCreatedNavigationTarget(details, now = Date.now()) {
  await recordCreated(details.sourceTabId, now);
  return evaluateNewWindow(details, now);
}

/** `tabs.onCreated`: only a window opened by another tab with no navigation target yet, e.g. a blank one. */
export async function handleTabCreated(tab, now = Date.now()) {
  if (tab.openerTabId === undefined) return null;
  const url = tab.pendingUrl ?? tab.url ?? 'about:blank';
  if (url !== 'about:blank') return null;
  return evaluateNewWindow({ sourceTabId: tab.openerTabId, sourceFrameId: 0, tabId: tab.id, url }, now);
}
