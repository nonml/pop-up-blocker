/**
 * Short-lived per-tab hints kept in chrome.storage.session (spec 5.8). They are cleared when the
 * browser closes, and each list is capped, so this never grows without limit.
 *
 * Hints from the page (click, open, dialog, scan) are only evidence. The browser's own events
 * decide what happens (spec 5.3).
 */

const MAX_ITEMS = 20;
const BURST_WINDOW_MS = 10_000;

let chain = Promise.resolve();
function exclusive(task) {
  const run = chain.then(task);
  chain = run.catch(() => undefined);
  return run;
}

function emptyTab() {
  return { clicks: [], opens: [], created: [], dialogs: [], fullscreen: [], commits: [], page: null, beforeunload: false, keyboardLock: false };
}

async function readAll() {
  const { tabState = {} } = await chrome.storage.session.get('tabState');
  return tabState;
}

function push(list, item) {
  list.push(item);
  if (list.length > MAX_ITEMS) list.splice(0, list.length - MAX_ITEMS);
}

/** Mutate one tab's entry under the lock. Returns whatever `fn` returns. */
function updateTab(tabId, fn) {
  return exclusive(async () => {
    const state = await readAll();
    const entry = state[tabId] ?? emptyTab();
    const result = fn(entry);
    state[tabId] = entry;
    await chrome.storage.session.set({ tabState: state });
    return result;
  });
}

export function getTabHints(tabId) {
  return exclusive(async () => (await readAll())[tabId] ?? emptyTab());
}

export function recordClick(tabId, click) {
  return updateTab(tabId, (entry) => push(entry.clicks, click));
}

/** The most recent click within `windowMs` of `now`, or null. */
export async function recentClick(tabId, now, windowMs) {
  const entry = await getTabHints(tabId);
  const last = entry.clicks.at(-1);
  return last && now - last.ts <= windowMs ? last : null;
}

export function recordOpen(tabId, open) {
  return updateTab(tabId, (entry) => push(entry.opens, open));
}

export async function recentOpen(tabId, now, windowMs) {
  const entry = await getTabHints(tabId);
  const last = entry.opens.at(-1);
  return last && now - last.ts <= windowMs ? last : null;
}

/** A new window was created from this tab (webNavigation.onCreatedNavigationTarget). */
export function recordCreated(tabId, ts) {
  return updateTab(tabId, (entry) => push(entry.created, ts));
}

/** True when this tab created a window within `windowMs` of `now`. */
export async function createdWithin(tabId, now, windowMs) {
  const entry = await getTabHints(tabId);
  return entry.created.some((ts) => now - ts <= windowMs);
}

export function recordCommit(tabId, commit) {
  return updateTab(tabId, (entry) => push(entry.commits, commit));
}

/** Cross-site client redirects committed within `windowMs` of `now`. */
export async function recentClientRedirects(tabId, now, windowMs) {
  const entry = await getTabHints(tabId);
  return entry.commits.filter((commit) => commit.clientRedirect && commit.crossSite && now - commit.ts <= windowMs);
}

/** Record one dialog and return how many fell in the window, including this one. */
export function recordDialog(tabId, ts, windowMs) {
  return updateTab(tabId, (entry) => {
    push(entry.dialogs, ts);
    return entry.dialogs.filter((time) => ts - time <= windowMs).length;
  });
}

export function recordFullscreen(tabId, request) {
  return updateTab(tabId, (entry) => push(entry.fullscreen, request));
}

export function setPageFlags(tabId, flags) {
  return updateTab(tabId, (entry) => Object.assign(entry, flags));
}

export function setPageScan(tabId, scan) {
  return updateTab(tabId, (entry) => {
    entry.page = scan;
  });
}

/** Pop-ups opened from one tab. Records this one and returns the count in the last 10 s. */
export function recordBurst(openerTabId, now) {
  return exclusive(async () => {
    const { openerBursts = {} } = await chrome.storage.session.get('openerBursts');
    const times = (openerBursts[openerTabId] ?? []).filter((time) => now - time <= BURST_WINDOW_MS);
    times.push(now);
    openerBursts[openerTabId] = times;
    await chrome.storage.session.set({ openerBursts });
    return times.length;
  });
}

export function forgetTab(tabId) {
  return exclusive(async () => {
    const state = await readAll();
    delete state[tabId];
    await chrome.storage.session.set({ tabState: state });
  });
}

export { BURST_WINDOW_MS };
