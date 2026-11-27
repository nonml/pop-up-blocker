/**
 * Scheduled work. Alarms survive service-worker restarts, so nothing here depends on memory.
 */
import { LOG_CAP, prune } from '../lib/log.js';
import { getSettings } from '../lib/storage.js';
import { pruneOnceRules } from './dnr.js';
import { refreshLists } from './list-refresh.js';

export const PRUNE_LOG_ALARM = 'prune-log';
export const EXPIRE_ONCE_ALARM = 'expire-once';
export const REFRESH_LISTS_ALARM = 'refresh-lists';

/** Create the recurring alarms if they are missing. Safe to call on every start. */
export async function ensureAlarms() {
  const existing = new Set((await chrome.alarms.getAll()).map((alarm) => alarm.name));
  if (!existing.has(PRUNE_LOG_ALARM)) {
    await chrome.alarms.create(PRUNE_LOG_ALARM, { delayInMinutes: 60, periodInMinutes: 24 * 60 });
  }
  if (!existing.has(EXPIRE_ONCE_ALARM)) {
    await chrome.alarms.create(EXPIRE_ONCE_ALARM, { delayInMinutes: 1, periodInMinutes: 1 });
  }
  if (!existing.has(REFRESH_LISTS_ALARM)) {
    await chrome.alarms.create(REFRESH_LISTS_ALARM, { delayInMinutes: 5, periodInMinutes: 24 * 60 });
  }
}

/** Route one fired alarm to its job. Unknown names are ignored. */
export async function handleAlarm(alarm, now = Date.now()) {
  switch (alarm.name) {
    case PRUNE_LOG_ALARM: {
      const { logRetentionDays } = await getSettings();
      return prune(now, logRetentionDays, LOG_CAP);
    }
    case EXPIRE_ONCE_ALARM:
      return pruneOnceRules(now);
    case REFRESH_LISTS_ALARM:
      return refreshLists();
    default:
      return 0;
  }
}
