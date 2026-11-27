/** Options page (spec 5.9). Pure helpers are exported for tests; the page wiring is in init(). */
import { call } from './api.js';

/** Pure: split a textarea into trimmed, non-empty lines. */
export function linesToList(text) {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/** Pure: read the settings fields into a patch that the worker will validate. */
export function settingsPatch(values) {
  return {
    enabled: values.enabled,
    askThreshold: Number(values.askThreshold),
    notificationsAutoDeny: values.notificationsAutoDeny,
    fullscreenAutoExit: values.fullscreenAutoExit,
    logRetentionDays: Number(values.logRetentionDays),
  };
}

/** Pure: a short description of a site rule. */
export function describeRule(rule) {
  const parts = [];
  if (rule.popups) parts.push(`pop-ups ${rule.popups === 'allow' ? 'allowed' : 'blocked'}`);
  if (rule.notifications) parts.push('notifications allowed');
  if (rule.pauseBlocking) parts.push('blocking paused');
  return parts.join(', ') || 'no effect';
}

/** Pure: what the list check found, in words. */
export function describeRefresh(result) {
  switch (result.status) {
    case 'applied':
      return `Lists updated: ${result.count} rules added.`;
    case 'current':
      return 'Lists are up to date.';
    case 'unreadable':
      return 'The new list files could not be read. Reload the extension to pick them up.';
    default:
      return 'The list update was not valid and was ignored.';
  }
}

const cell = (text) => Object.assign(document.createElement('td'), { textContent: text });

function init() {
  const $ = (id) => document.getElementById(id);
  const say = (text) => {
    $('message').textContent = text;
  };
  const guard = (fn) => async () => {
    try {
      await fn();
    } catch (error) {
      say(error instanceof Error ? error.message : String(error));
    }
  };

  // Tabs
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  function select(tab) {
    for (const other of tabs) {
      const on = other === tab;
      other.setAttribute('aria-selected', String(on));
      other.tabIndex = on ? 0 : -1;
      $(other.getAttribute('aria-controls')).hidden = !on;
    }
    tab.focus();
    void loaders[tab.id]?.().catch((error) => say(error instanceof Error ? error.message : String(error)));
  }
  for (const tab of tabs) tab.addEventListener('click', () => select(tab));
  $('tabs').addEventListener('keydown', (event) => {
    const index = tabs.indexOf(document.activeElement);
    if (index === -1) return;
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (step === 0) return;
    event.preventDefault();
    select(tabs[(index + step + tabs.length) % tabs.length]);
  });

  // Log
  async function loadLog() {
    const category = $('log-category').value || undefined;
    const entries = await call('log:query', { category, limit: 200 });
    $('log-rows').replaceChildren(
      ...entries.map((entry) => {
        const row = document.createElement('tr');
        const wrong = document.createElement('button');
        wrong.type = 'button';
        wrong.textContent = entry.feedback ? 'Reported' : 'This was wrong';
        wrong.disabled = Boolean(entry.feedback);
        wrong.addEventListener('click', guard(async () => {
          const result = await call('log:feedback', { id: entry.id });
          say(result.rule ? `Saved a rule for ${result.rule.key}.` : 'Thanks. This kind of entry cannot be remembered per site.');
          await loadLog();
        }));
        const action = document.createElement('td');
        action.append(wrong);
        row.append(
          cell(new Date(entry.ts).toLocaleString()),
          cell(entry.tabUrlSite ?? ''),
          cell(entry.targetSite ?? ''),
          cell(entry.category),
          cell(entry.decision),
          action,
        );
        return row;
      }),
    );
  }
  $('log-category').addEventListener('change', guard(loadLog));
  $('log-clear').addEventListener('click', guard(async () => {
    if (!confirm('Delete the whole log?')) return;
    await call('log:clear');
    await loadLog();
  }));
  $('log-export').addEventListener('click', guard(async () => {
    const entries = await call('log:query', { limit: 20000 });
    const link = Object.assign(document.createElement('a'), {
      href: URL.createObjectURL(new Blob([JSON.stringify(entries, null, 2)], { type: 'application/json' })),
      download: 'popblock-log.json',
    });
    link.click();
    URL.revokeObjectURL(link.href);
  }));

  // Site rules
  async function loadSites() {
    const rules = await call('site-rules:get');
    $('site-rows').replaceChildren(
      ...Object.entries(rules).map(([key, rule]) => {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = 'Delete';
        remove.setAttribute('aria-label', `Delete rule for ${key}`);
        remove.addEventListener('click', guard(async () => {
          await call('site-rule:set', { key, rule: null });
          await loadSites();
        }));
        const action = document.createElement('td');
        action.append(remove);
        const row = document.createElement('tr');
        row.append(cell(key), cell(describeRule(rule)), cell(rule.source), action);
        return row;
      }),
    );
  }

  // Domains
  async function loadDomains() {
    const rules = await call('domain-rules:get');
    $('domains-allow').value = rules.allow.join('\n');
    $('domains-deny').value = rules.deny.join('\n');
  }
  $('domains-save').addEventListener('click', guard(async () => {
    await call('domain-rules:set', { allow: linesToList($('domains-allow').value), deny: linesToList($('domains-deny').value) });
    say('Saved.');
  }));

  // Settings
  async function loadSettings() {
    const s = await call('settings:get');
    $('set-enabled').checked = s.enabled;
    $('set-threshold').value = s.askThreshold;
    $('set-notifications').checked = s.notificationsAutoDeny;
    $('set-fullscreen').checked = s.fullscreenAutoExit;
    $('set-retention').value = s.logRetentionDays;
  }
  $('settings-save').addEventListener('click', guard(async () => {
    await call('settings:set', settingsPatch({
      enabled: $('set-enabled').checked,
      askThreshold: $('set-threshold').value,
      notificationsAutoDeny: $('set-notifications').checked,
      fullscreenAutoExit: $('set-fullscreen').checked,
      logRetentionDays: $('set-retention').value,
    }));
    say('Saved.');
  }));

  // Sinkhole
  async function loadSinkhole() {
    const s = (await call('settings:get')).sinkhole;
    $('sink-enabled').checked = s.enabled;
    $('sink-port').value = s.port;
    $('sink-token').value = s.token;
  }
  async function saveSinkhole() {
    await call('settings:set', {
      sinkhole: { enabled: $('sink-enabled').checked, port: Number($('sink-port').value), token: $('sink-token').value.trim() },
    });
  }
  $('sink-save').addEventListener('click', guard(async () => {
    await saveSinkhole();
    say('Saved.');
  }));
  $('sink-test').addEventListener('click', guard(async () => {
    await saveSinkhole();
    const status = await call('sinkhole:status');
    $('sink-result').textContent = status.connected
      ? `Connected. ${status.listCount ?? '?'} domains loaded${status.paused ? ', currently paused' : ''}.`
      : `Not connected (${status.reason}).`;
  }));

  // About
  async function loadAbout() {
    const info = await call('about:info');
    const rows = [
      ['Version', info.version],
      ['Built-in rule lists', info.staticRulesets],
      ['Your dynamic rules', info.dynamicRules],
      ['Site rules', info.siteRules],
    ];
    $('about').replaceChildren(
      ...rows.flatMap(([name, value]) => [
        Object.assign(document.createElement('dt'), { textContent: name }),
        Object.assign(document.createElement('dd'), { textContent: String(value) }),
      ]),
    );
  }

  $('lists-check').addEventListener('click', guard(async () => {
    const result = await call('lists:check');
    $('lists-result').textContent = describeRefresh(result);
    $('lists-reload').hidden = result.status !== 'unreadable';
  }));
  $('lists-reload').addEventListener('click', guard(async () => {
    await call('extension:reload');
  }));

  const loaders = {
    'tab-log': loadLog,
    'tab-sites': loadSites,
    'tab-domains': loadDomains,
    'tab-settings': loadSettings,
    'tab-sinkhole': loadSinkhole,
    'tab-about': loadAbout,
  };
  void guard(loadLog)();
}

if (typeof document !== 'undefined' && document.getElementById('options')) init();
