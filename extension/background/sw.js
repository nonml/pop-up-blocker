/**
 * Service worker entry point (spec 5.10). Every listener is registered synchronously at the top
 * level. Nothing is kept in memory between events: state lives in chrome.storage.
 */
import { ensureAlarms, handleAlarm } from './alarms.js';
import { syncDynamicRules, pruneOnceRules } from './dnr.js';
import { installMessageListener } from './messages.js';
import { handleCreatedNavigationTarget, handleTabCreated } from './popups.js';
import { handleBeforeNavigate } from './navigation-hint.js';
import { handleClosed } from './prompts.js';
import { handleCommitted } from './redirects.js';
import { forgetTab } from '../lib/page-state.js';
import { getSchemaVersion, migrate } from '../lib/storage.js';

async function startUp() {
  await ensureAlarms();
  await syncDynamicRules();
  await pruneOnceRules();
}

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await migrate(await getSchemaVersion());
    await startUp();
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void startUp();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  void handleAlarm(alarm);
});

// Pop-up detection (spec 5.3). The navigation-target event is the primary source.
chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  void handleCreatedNavigationTarget(details);
});
chrome.tabs.onCreated.addListener((tab) => {
  void handleTabCreated(tab);
});
chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  void handleBeforeNavigate(details);
});
chrome.webNavigation.onCommitted.addListener((details) => {
  void handleCommitted(details);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  void handleClosed({ tabId }).finally(() => forgetTab(tabId));
});
chrome.windows.onRemoved.addListener((windowId) => {
  void handleClosed({ windowId });
});

installMessageListener();
