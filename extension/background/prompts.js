/**
 * "Ask each time" prompts (spec 5.6). A pop-up is never closed on its own when the score is at
 * or above the threshold. Instead the prompt is shown, and the user picks Block or Allow.
 *
 * Three placements:
 *  - "tab": a new window that has a URL. Its own tab is turned into the prompt, so the target
 *    never loads while the user decides.
 *  - "window": a blank pop-up, or detection on a page the user is already on. A small extension
 *    window shows the prompt, and the page cannot cover it or take its focus.
 *
 * Pending state is kept in chrome.storage.session, so a service-worker restart loses nothing.
 */
import { append } from '../lib/log.js';
import { setPageFlags } from '../lib/page-state.js';
import { getSiteRule, setSiteRule } from '../lib/storage.js';
import { syncDynamicRules } from './dnr.js';
import { ruleFor } from './remembered.js';

export const PROMPT_PAGE = 'ui/prompt.html';
export const BLOCKED_PAGE = 'ui/blocked.html';
export const PROMPT_WINDOW = { type: 'popup', width: 440, height: 340, focused: true };
export const SUPPRESS_MS = 10 * 60 * 1000;

let chain = Promise.resolve();
function exclusive(task) {
  const run = chain.then(task);
  chain = run.catch(() => undefined);
  return run;
}

/** Full extension URL, so tabs.update and windows.create accept it. */
function extensionUrl(path) {
  return chrome.runtime.getURL(path);
}

/**
 * Send a tab to the blocked page. This is what the prompt's Block button does for a detection on a
 * page the user is already on, and what a remembered block does.
 */
export function blockTab(tabId) {
  return chrome.tabs.update(tabId, { url: extensionUrl(`${BLOCKED_PAGE}?r=scam`) }).catch(() => undefined);
}

/**
 * Store the user's choice for a site. The existing rule is kept and only the pop-up part is
 * replaced, so answering about pop-ups does not undo a notification permission on the same site.
 */
async function rememberForSite(site, popups) {
  const current = await getSiteRule(site);
  await setSiteRule(site, {
    ...(current ?? {}),
    popups,
    source: 'prompt',
    createdAt: current?.createdAt ?? Date.now(),
  });
}

function newId() {
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

function isBlank(url) {
  return url === 'about:blank' || url === '';
}

/**
 * Pure: where the prompt goes. `kind` is "new-window" for a pop-up the browser just created, or
 * "page" for detection on a tab the user is already viewing.
 */
export function choosePlacement({ kind, targetUrl }) {
  if (kind === 'page') return { placement: 'window', focusOpener: false };
  if (isBlank(targetUrl)) return { placement: 'window', focusOpener: true };
  return { placement: 'tab', focusOpener: false };
}

async function readState() {
  const { pending = {}, byOpener = {} } = await chrome.storage.session.get(['pending', 'byOpener']);
  return { pending, byOpener };
}

async function writeState(state) {
  await chrome.storage.session.set(state);
}

/** The plain-language view the prompt page needs. Tab IDs stay in the background. */
function view(record) {
  return {
    id: record.id,
    placement: record.placement,
    kind: record.kind,
    openerSite: record.openerSite,
    targetSite: record.targetSite,
    category: record.category,
    score: record.score,
    reasons: record.reasons,
    count: record.count,
    restorable: record.restorable,
  };
}

/**
 * Show a prompt for one pop-up or detection. A second pop-up from the same opener joins the open
 * prompt instead of getting another window (spec 5.6, prompt fatigue). Every joined tab keeps its
 * own target URL, so "Allow" can load each one.
 *
 * Returns the prompt view, or `{decision: 'remembered-allow'|'remembered-block'}` when a rule the
 * user made while this pop-up was being scored decides it instead of a prompt.
 */
export function openPrompt(event, now = Date.now()) {
  return exclusive(async () => {
    const state = await readState();
    const openerKey = String(event.openerTabId ?? event.tabId);
    const existingId = state.byOpener[openerKey];
    const existing = existingId ? state.pending[existingId] : undefined;
    const { placement, focusOpener } = choosePlacement(event);
    const promptUrl = extensionUrl(`${PROMPT_PAGE}#`);

    if (existing) {
      existing.count += 1;
      existing.reasons = existing.reasons.length >= event.reasons.length ? existing.reasons : event.reasons;
      if (event.tabId !== undefined) {
        existing.tabs.push({ tabId: event.tabId, url: event.targetUrl });
        if (placement === 'tab') {
          await chrome.tabs.update(event.tabId, { url: `${promptUrl}${existingId}` }).catch(() => undefined);
        }
      }
      await writeState(state);
      return view(existing);
    }

    // The user may have answered for this site while this pop-up was being scored. The rule and
    // this check share the lock, so the answer cannot slip in between them: a pop-up that arrives
    // after the answer is covered by it, instead of asking the same question all over again.
    const siteRule = await ruleFor(event.openerSite);
    if (siteRule?.popups === 'allow') {
      if (event.tabId !== undefined && !isBlank(event.targetUrl)) {
        const tab = await chrome.tabs.get(event.tabId).catch(() => null);
        // Only when it is not already going there: reloading the target would show as a flash.
        if (tab && tab.url !== event.targetUrl) {
          await chrome.tabs.update(event.tabId, { url: event.targetUrl }).catch(() => undefined);
        }
      }
      return { decision: 'remembered-allow' };
    }
    if (siteRule?.popups === 'block') {
      if (event.tabId !== undefined) await chrome.tabs.remove(event.tabId).catch(() => undefined);
      else await blockTab(event.openerTabId);
      return { decision: 'remembered-block' };
    }

    const id = newId();
    const record = {
      id,
      kind: event.kind,
      placement,
      openerTabId: event.openerTabId ?? event.tabId,
      openerSite: event.openerSite ?? null,
      targetUrl: event.targetUrl,
      targetSite: event.targetSite ?? null,
      category: event.category,
      score: event.score,
      reasons: event.reasons,
      restorable: event.category === 'tabunder',
      tabs: event.kind === 'new-window' && event.tabId !== undefined ? [{ tabId: event.tabId, url: event.targetUrl }] : [],
      windowId: null,
      count: 1,
      createdAt: now,
    };

    if (placement === 'tab' && event.tabId !== undefined) {
      await chrome.tabs.update(event.tabId, { url: `${promptUrl}${id}` });
    } else {
      const win = await chrome.windows.create({ ...PROMPT_WINDOW, url: `${promptUrl}${id}` });
      record.windowId = win?.id ?? null;
    }
    if (focusOpener && record.openerTabId !== undefined) {
      await chrome.tabs.update(record.openerTabId, { active: true }).catch(() => undefined);
    }

    state.pending[id] = record;
    state.byOpener[openerKey] = id;
    await writeState(state);
    return view(record);
  });
}

/** Read one pending prompt for the prompt page. Null when it no longer exists. */
export async function getPrompt(id) {
  const { pending } = await readState();
  return pending[id] ? view(pending[id]) : null;
}

async function finish(state, record) {
  delete state.pending[record.id];
  const key = String(record.openerTabId);
  if (state.byOpener[key] === record.id) delete state.byOpener[key];
  await writeState(state);
}

/**
 * The prompt window or tab, or the page that opened it, was closed without an answer. Closing is
 * treated as Block, so a dead prompt never absorbs later detections.
 */
export async function handleClosed({ tabId, windowId }) {
  const { pending } = await readState();
  for (const record of Object.values(pending)) {
    const hit =
      (windowId !== undefined && record.windowId === windowId) ||
      (tabId !== undefined && (record.openerTabId === tabId || record.tabs.some((t) => t.tabId === tabId)));
    if (hit) await resolvePrompt(record.id, { action: 'block' }).catch(() => undefined);
  }
}

/**
 * Apply the user's choice. `action` is "block", "allow" or "restore" (tab-under only). `remember`
 * stores a site rule. Returns the logged decision.
 */
export function resolvePrompt(id, { action, remember = false }, now = Date.now()) {
  return exclusive(async () => {
    const state = await readState();
    const record = state.pending[id];
    if (!record) throw new Error('this prompt has already been answered');
    if (!['block', 'allow', 'restore'].includes(action)) throw new TypeError(`unknown action: ${String(action)}`);

    const rememberSite = remember && record.openerSite ? record.openerSite : null;

    if (action === 'block' && record.restorable) {
      // A tab-under moved the tab itself: blocking means putting the original page back.
      await chrome.tabs.goBack(record.openerTabId).catch(() => undefined);
      for (const { tabId } of record.tabs) await chrome.tabs.remove(tabId).catch(() => undefined);
      if (record.windowId !== null) await chrome.windows.remove(record.windowId).catch(() => undefined);
      if (rememberSite) await rememberForSite(rememberSite, 'block');
    } else if (action === 'block') {
      if (record.kind === 'page') {
        await chrome.tabs.update(record.openerTabId, { url: extensionUrl(`${BLOCKED_PAGE}?r=scam`) }).catch(() => undefined);
      }
      for (const { tabId } of record.tabs) await chrome.tabs.remove(tabId).catch(() => undefined);
      if (record.windowId !== null) await chrome.windows.remove(record.windowId).catch(() => undefined);
      await chrome.tabs.update(record.openerTabId, { active: true }).catch(() => undefined);
      if (rememberSite) await rememberForSite(rememberSite, 'block');
    } else if (action === 'allow') {
      if (record.kind === 'page') {
        await setPageFlags(record.openerTabId, { suppressedUntil: now + SUPPRESS_MS });
      }
      // A blank pop-up is left alone: it navigates by itself once the page sets its URL. No allow rule
      // is added: a target on the threat list must still reach the blocked page.
      for (const { tabId, url } of record.tabs) {
        if (isBlank(url)) continue;
        await chrome.tabs.update(tabId, { url }).catch(() => undefined);
      }
      if (record.windowId !== null) await chrome.windows.remove(record.windowId).catch(() => undefined);
      if (rememberSite) await rememberForSite(rememberSite, 'allow');
    } else {
      // restore: put the tab-under source back where it was
      await chrome.tabs.goBack(record.openerTabId).catch(() => undefined);
      if (record.windowId !== null) await chrome.windows.remove(record.windowId).catch(() => undefined);
    }

    await syncDynamicRules();
    const decision = action === 'allow' ? 'ask-allow' : 'ask-block';
    await append({
      tabSite: record.openerSite,
      targetSite: record.targetSite,
      category: record.category,
      score: record.score,
      reasons: record.reasons,
      decision,
      remembered: rememberSite !== null,
      ts: now,
    });
    await finish(state, record);
    return { decision, remembered: rememberSite !== null };
  });
}
