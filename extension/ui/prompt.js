/**
 * The "ask each time" dialog (spec 5.6, 5.7). It always reloads the pending record by ID, so it
 * works after a service-worker restart. Esc is Block, the safe answer.
 */
import { call } from './api.js';

const TITLES = {
  ad: 'An ad pop-up was stopped',
  scam: 'A page looks like a scam',
  tabunder: 'A page changed behind your back',
  redirect: 'A page keeps sending you elsewhere',
};

/** Pure: the text for one prompt view. */
export function describePrompt(view) {
  const title = TITLES[view.category] ?? 'PopBlock stopped something';
  const from = view.openerSite ?? 'a page you are on';
  const summary =
    view.kind === 'page'
      ? `This happened on ${from}.`
      : view.count > 1
        ? `${view.count} pop-ups from ${from}.`
        : `A new window${view.targetSite ? ` for ${view.targetSite}` : ''} opened from ${from}.`;
  return { title, summary, reasons: view.reasons.map((reason) => reason.text).filter(Boolean) };
}

function init() {
  const $ = (id) => document.getElementById(id);
  const id = location.hash.slice(1);
  let busy = false;

  // Remembering is on by default: the point of answering "Allow" is that this site stops asking.
  // The label names the site it applies to, and the checkbox (or R) turns it off.
  $('remember').checked = true;

  function render(view) {
    const text = describePrompt(view);
    $('title').textContent = text.title;
    $('summary').textContent = text.summary;
    $('reasons').replaceChildren(
      ...text.reasons.map((reason) => Object.assign(document.createElement('li'), { textContent: reason })),
    );
    $('remember-label').textContent = view.openerSite ? `Remember for ${view.openerSite}` : 'Remember for this site';
    $('remember').disabled = !view.openerSite;
    $('restore').hidden = !view.restorable;
  }

  async function refresh(announce) {
    const view = await call('prompt:get', { id });
    if (!view) {
      finished('This prompt was already answered.');
      return;
    }
    render(view);
    if (announce && view.count > 1) $('live').textContent = `${view.count} pop-ups are now waiting.`;
  }

  function finished(message) {
    $('title').textContent = message;
    $('summary').textContent = '';
    $('reasons').replaceChildren();
    $('live').textContent = '';
    for (const button of document.querySelectorAll('button')) button.disabled = true;
  }

  async function answer(action) {
    if (busy) return;
    busy = true;
    try {
      await call('prompt:resolve', { id, action, remember: $('remember').checked });
      finished('Done.');
      // The background owns the prompt window/tab: it navigates this tab to the allowed page,
      // or removes it. Closing it here would close the allowed page too (Chromium allows a
      // script-opened tab to close itself even after it has navigated).
    } catch (error) {
      $('live').textContent = error instanceof Error ? error.message : String(error);
      busy = false;
    }
  }

  $('block').addEventListener('click', () => void answer('block'));
  $('allow').addEventListener('click', () => void answer('allow'));
  $('restore').addEventListener('click', () => void answer('restore'));

  document.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    const key = event.key.toLowerCase();
    if (key === 'b' || key === 'escape') void answer('block');
    else if (key === 'a') void answer('allow');
    else if (key === 'r') $('remember').checked = !$('remember').checked;
    else return;
    event.preventDefault();
  });

  // Keep focus inside the dialog: Tab wraps between its controls.
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab') return;
    const controls = [...document.querySelectorAll('button:not([hidden]):not(:disabled), input:not(:disabled)')];
    if (controls.length === 0) return;
    const first = controls[0];
    const last = controls.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      last.focus();
      event.preventDefault();
    } else if (!event.shiftKey && document.activeElement === last) {
      first.focus();
      event.preventDefault();
    }
  });

  chrome.storage.onChanged.addListener((_changes, area) => {
    if (area === 'session') void refresh(true).catch(() => undefined);
  });

  $('block').focus();
  void refresh(false).catch((error) => finished(error instanceof Error ? error.message : String(error)));
}

if (typeof document !== 'undefined' && document.getElementById('prompt')) init();
