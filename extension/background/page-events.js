/**
 * Messages from the content scripts (spec 5.3 to 5.5). The page can report anything, so every value
 * here is only a hint. Decisions use the browser's own events, plus signals that are only sent
 * when the page's data is already consistent with a scam.
 */
import { append } from '../lib/log.js';
import { blockTab, openPrompt } from './prompts.js';
import { isConsentOverlay } from '../lib/consent.js';
import { LEGIT_PATTERNS } from '../lib/legit-patterns.js';
import {
  getTabHints,
  recordClick,
  recordDialog,
  recordFullscreen,
  recordOpen,
  setPageFlags,
  setPageScan,
} from '../lib/page-state.js';
import { rememberedAction, ruleFor } from './remembered.js';
import { classify, scoreSignals } from '../lib/scoring.js';
import { scamHits, scamPoints } from '../lib/scam-text.js';
import { siteKey } from '../lib/site-key.js';
import { getSettings, getSiteRule } from '../lib/storage.js';

export const DIALOG_WINDOW_MS = 10_000;
export const DIALOG_BURST_MIN = 3;
export const FULLSCREEN_GESTURE_MS = 2_000;
export const OVERLAY_MIN_RATIO = 0.8;
export const OVERLAY_MIN_Z = 1000;
export const SCAN_LOG_GAP_MS = 60_000;
const NO_MEDIA_TAGS = new Set(['VIDEO', 'CANVAS', 'IFRAME']);

const str = (value, max = 200) => String(value ?? '').slice(0, max);

/**
 * Decide one page-level event. An "ask" opens the prompt, which logs the answer. Anything else
 * is logged when it matters. Returns the classification.
 */
async function decideAndLog({ tabId, tabUrl, targetUrl, keys, bonus = 0, now }) {
  const result = scoreSignals(keys, bonus);
  const { askThreshold } = await getSettings();
  // A site the user already answered is never asked again (spec 5.5).
  const siteRule = await ruleFor(siteKey(tabUrl));
  const remembered = rememberedAction({ siteRule, score: result.score, askThreshold });
  if (remembered !== null) {
    const decision = remembered === 'allow' ? 'remembered-allow' : 'remembered-block';
    await append({
      tabUrl,
      targetUrl,
      category: result.category,
      score: result.score,
      reasons: result.reasons,
      decision,
      remembered: true,
      ts: now,
    });
    if (remembered === 'block') await blockTab(tabId);
    return { decision, category: result.category, score: result.score };
  }

  const { decision, category } = classify({ result, askThreshold });
  if (decision === 'ask-pending') {
    const prompt = await openPrompt({ kind: 'page', openerTabId: tabId, openerSite: siteKey(tabUrl), targetUrl, targetSite: siteKey(targetUrl), category, score: result.score, reasons: result.reasons }, now);
    // The user answered for this site while the detection was being scored: the answer covers it.
    if (prompt.decision) {
      await append({ tabUrl, targetUrl, category, score: result.score, reasons: result.reasons, decision: prompt.decision, remembered: true, ts: now });
      return { decision: prompt.decision, category, score: result.score };
    }
    return { decision, category, score: result.score };
  }
  if (decision !== 'allow' || result.score > 0) {
    await append({
      tabUrl,
      targetUrl,
      category,
      score: result.score,
      reasons: result.reasons,
      decision,
      remembered: false,
      ts: now,
    });
  }
  return { decision, category, score: result.score };
}

/** Records a click the content script saw. The popup handler reads these within 1.5 s. */
export function handleClick(tabId, message, now = Date.now()) {
  return recordClick(tabId, {
    ts: now,
    href: str(message.href, 2000),
    overlay: message.overlay === true,
    isLinkOrButton: message.isLinkOrButton === true,
  });
}

/** Page-level events from the main-world wrappers, relayed by the isolated script. */
export async function handlePageEvent(tabId, sender, kind, detail = {}, now = Date.now()) {
  const pageUrl = sender.url ?? '';
  switch (kind) {
    case 'open':
      await recordOpen(tabId, {
        ts: now,
        kind: 'open',
        hasActivation: typeof detail.hasActivation === 'boolean' ? detail.hasActivation : null,
        features: str(detail.features),
      });
      return {};

    case 'open-blocked':
      // The main-world wrapper refused window.open on a site where the user chose Block, so no
      // window was ever created. The log records it like any other remembered block.
      await append({
        tabUrl: pageUrl,
        targetUrl: str(detail.url, 500) || pageUrl,
        category: 'ad',
        score: 0,
        reasons: [{ id: 'REMEMBERED_BLOCK', weight: 0, text: 'You told PopBlock to block pop-ups on this site.' }],
        decision: 'remembered-block',
        remembered: true,
        ts: now,
      });
      return {};

    case 'notification':
    case 'push':
      // The main-world wrapper already denied it. The log records what was stopped.
      await append({
        tabUrl: pageUrl,
        targetUrl: pageUrl,
        category: 'notification',
        score: 100,
        reasons: scoreSignals(['NOTIFICATION_REQUEST']).reasons,
        decision: 'auto-deny',
        remembered: false,
        ts: now,
      });
      return {};

    case 'fullscreen': {
      const tag = str(detail.tag, 20).toUpperCase();
      const gestureAge = Number.isFinite(detail.sinceGestureMs) ? detail.sinceGestureMs : Infinity;
      // Video players put their own box (a DIV holding the <video>) into fullscreen, not the video.
      const hasMedia = NO_MEDIA_TAGS.has(tag) || detail.hasMedia === true;
      await recordFullscreen(tabId, { ts: now, tag, gestureAge });
      if (!(await getSettings()).fullscreenAutoExit) return { exit: false };
      const keys = [];
      if (!hasMedia && gestureAge <= FULLSCREEN_GESTURE_MS) keys.push('FULLSCREEN_NO_MEDIA');
      if (keys.length === 0) return { exit: false };

      const result = scoreSignals(keys);
      const { decision, category } = classify({ result });
      await append({
        tabUrl: pageUrl,
        targetUrl: pageUrl,
        category,
        score: result.score,
        reasons: result.reasons,
        decision,
        remembered: false,
        ts: now,
      });
      if (decision === 'auto-exit' && sender.tab?.windowId !== undefined) {
        await leaveFullscreen(sender.tab.windowId);
      }
      return { exit: decision === 'auto-exit' };
    }

    case 'keyboard-lock':
      await setPageFlags(tabId, { keyboardLock: true });
      return {};

    case 'beforeunload':
      await setPageFlags(tabId, { beforeunload: true });
      return {};

    case 'dialog': {
      const count = await recordDialog(tabId, now, DIALOG_WINDOW_MS);
      if (count === DIALOG_BURST_MIN) {
        await decideAndLog({ tabId, tabUrl: pageUrl, targetUrl: pageUrl, keys: ['DIALOG_BURST'], now });
      }
      return {};
    }

    default:
      return {};
  }
}

/** Fallback when the page's own exitFullscreen did not work: drop the window out of fullscreen. */
async function leaveFullscreen(windowId) {
  const win = await chrome.windows.get(windowId).catch(() => null);
  if (win?.state === 'fullscreen') {
    await chrome.windows.update(windowId, { state: 'maximized' }).catch(() => undefined);
  }
}

/**
 * A page scan: overlays measured by the content script and the page's visible text, which is
 * used only to count scam hits and then dropped. Overlays are scored; scam text needs a companion
 * signal (beforeunload, keyboard lock or dialog burst) or it does not, by itself, ask.
 */
export async function handlePageScan(tabId, sender, message, now = Date.now()) {
  const pageUrl = sender.url ?? '';
  const overlays = Array.isArray(message.overlays) ? message.overlays.slice(0, 10) : [];
  const bigOverlays = overlays.filter((overlay) => overlay.ratio >= OVERLAY_MIN_RATIO && overlay.zIndex >= OVERLAY_MIN_Z);
  const consentOverlay = bigOverlays.some((overlay) => isConsentOverlay(overlay));

  const hints = await getTabHints(tabId);
  if (hints.suppressedUntil > now) return {};
  const hits = scamHits(typeof message.text === 'string' ? message.text : '');

  const keys = [];
  if (bigOverlays.length > 0) keys.push(consentOverlay ? 'CONSENT_OVERLAY' : 'PAGE_OVERLAY');
  if (hits > 0) {
    keys.push('SCAM_TEXT');
    if (hints.beforeunload) keys.push('BEFOREUNLOAD_WITH_SCAM');
    if (hints.keyboardLock) keys.push('KEYBOARD_LOCK_WITH_SCAM');
  }

  const bonus = hits > 0 ? scamPoints(hits) - scoreSignals(['SCAM_TEXT']).score : 0;
  const scan = { ts: now, hits, overlays: bigOverlays.length, consentOverlay, loggedAt: hints.page?.loggedAt ?? 0 };
  await setPageScan(tabId, scan);

  if (keys.length === 0) return {};
  const result = scoreSignals(keys, bonus);
  const { askThreshold } = await getSettings();
  const site = siteKey(pageUrl);
  // A site the user already answered is never asked again (spec 5.5).
  const siteRule = await ruleFor(site);
  const remembered = rememberedAction({ siteRule, score: result.score, askThreshold });
  // One prompt per minute at most, so a page that keeps scanning does not flood the user.
  const due = now - (hints.page?.loggedAt ?? 0) >= SCAN_LOG_GAP_MS;

  if (remembered !== null) {
    const decision = remembered === 'allow' ? 'remembered-allow' : 'remembered-block';
    if (due) {
      await append({ tabUrl: pageUrl, targetUrl: pageUrl, category: result.category, score: result.score, reasons: result.reasons, decision, remembered: true, ts: now });
      await setPageScan(tabId, { ...scan, loggedAt: now });
    }
    if (remembered === 'block') await blockTab(tabId);
    return {};
  }

  const { decision, category } = classify({ result, askThreshold });
  if (due && decision === 'ask-pending') {
    const prompt = await openPrompt({ kind: 'page', openerTabId: tabId, openerSite: site, targetUrl: pageUrl, targetSite: site, category, score: result.score, reasons: result.reasons }, now);
    await setPageScan(tabId, { ...scan, loggedAt: now });
    // The user answered for this site while the scan was being scored: the answer covers it.
    if (prompt.decision) {
      await append({ tabUrl: pageUrl, targetUrl: pageUrl, category, score: result.score, reasons: result.reasons, decision: prompt.decision, remembered: true, ts: now });
    }
  } else if (due && decision !== 'allow') {
    await append({ tabUrl: pageUrl, targetUrl: pageUrl, category, score: result.score, reasons: result.reasons, decision, remembered: false, ts: now });
    await setPageScan(tabId, { ...scan, loggedAt: now });
  }
  return {};
}

/** Whether notification prompts are allowed on this page's site. Read by the main-world wrapper. */
export async function notificationsAllowed(url) {
  const key = siteKey(url ?? '');
  if (!key) return false;
  const rule = await getSiteRule(key);
  return rule?.notifications === 'allow';
}

/** Whether the user chose Block for pop-ups on this page's site. Read by the main-world wrapper. */
export async function popupsBlocked(url) {
  const key = siteKey(url ?? '');
  if (!key) return false;
  return (await getSiteRule(key))?.popups === 'block';
}

/** Route one content-script message. Returns the reply. */
export async function handleContentMessage(message, sender, now = Date.now()) {
  const tabId = sender.tab?.id;
  if (tabId === undefined) return {};
  switch (message?.type) {
    case 'click':
      await handleClick(tabId, message, now);
      return {};
    case 'page-event':
      return handlePageEvent(tabId, sender, str(message.kind, 40), message.detail, now);
    case 'page-scan':
      return handlePageScan(tabId, sender, message, now);
    case 'page-hello':
      return {
        allowNotifications: await notificationsAllowed(sender.url),
        blockPopups: await popupsBlocked(sender.url),
        legitPatterns: LEGIT_PATTERNS,
      };
    default:
      return {};
  }
}
