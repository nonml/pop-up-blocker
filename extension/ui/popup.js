/** Toolbar popup (spec 5.9): this tab's counts, a per-site pause, recent decisions, DNS status. */
import { call } from './api.js';

const DECISION_TEXT = {
  'ask-block': 'blocked (you chose)',
  'ask-allow': 'allowed (you chose)',
  'auto-deny': 'denied automatically',
  'auto-exit': 'fullscreen exited',
  'remembered-block': 'blocked (remembered)',
  'remembered-allow': 'allowed (remembered)',
  allow: 'allowed',
};

/** Pure: one line for a log entry. */
export function decisionLine(entry) {
  return `${entry.category}: ${DECISION_TEXT[entry.decision] ?? entry.decision}${entry.targetSite ? ` (${entry.targetSite})` : ''}`;
}

async function init() {
  const $ = (id) => document.getElementById(id);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined) return;
  const status = await call('popup:status', { tabId: tab.id });

  $('site').textContent = status.site ?? 'This page';
  $('count').textContent = `${status.blockedCount} request${status.blockedCount === 1 ? '' : 's'} blocked on this tab`;
  $('pause').checked = status.paused;
  $('pause').disabled = status.site === null;
  $('decisions').replaceChildren(
    ...status.decisions.map((entry) => Object.assign(document.createElement('li'), { textContent: decisionLine(entry) })),
  );

  if (status.sinkhole.connected) {
    $('dns').hidden = false;
    $('dns-status').textContent = status.sinkhole.paused ? 'DNS blocking paused. ' : 'DNS blocking on. ';
  }

  $('pause').addEventListener('change', async () => {
    const rules = await call('site-rules:get');
    const current = rules[status.site] ?? null;
    const paused = $('pause').checked;
    const next = paused
      ? { ...(current ?? {}), pauseBlocking: true, source: current?.source ?? 'options' }
      : current && (current.popups || current.notifications)
        ? { ...current, pauseBlocking: false }
        : null;
    await call('site-rule:set', { key: status.site, rule: next });
    $('reload').hidden = false;
  });

  $('dns-pause').addEventListener('click', async () => {
    const result = await call('sinkhole:pause', { minutes: 15 });
    $('dns-status').textContent = result.connected ? 'DNS blocking paused for 15 minutes. ' : 'Could not pause DNS. ';
  });
}

if (typeof document !== 'undefined' && document.getElementById('popup')) void init();
