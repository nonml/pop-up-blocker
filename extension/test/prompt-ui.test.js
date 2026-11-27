import { beforeEach, describe, expect, it, vi } from 'vitest';

const VIEW = {
  id: 'p1',
  placement: 'tab',
  kind: 'new-window',
  openerSite: 'example.com',
  targetSite: 'x.test',
  category: 'ad',
  score: 65,
  reasons: [{ text: 'It opened without a click.' }],
  count: 1,
  restorable: false,
};

function mount() {
  document.body.innerHTML = `
    <main id="prompt"><h1 id="title"></h1><p id="summary"></p><ul id="reasons"></ul><p id="live"></p>
    <input type="checkbox" id="remember"><span id="remember-label"></span>
    <button id="block"></button><button id="allow"></button><button id="restore" hidden></button></main>`;
  location.hash = '#p1';
}

const registered = [];
const realAdd = document.addEventListener.bind(document);
document.addEventListener = (type, fn, options) => {
  registered.push([type, fn]);
  realAdd(type, fn, options);
};

async function load(view = VIEW) {
  for (const [type, fn] of registered.splice(0)) document.removeEventListener(type, fn);
  vi.resetModules();
  mount();
  const send = vi.fn((message) => Promise.resolve({ ok: true, result: message.type === 'prompt:get' ? view : { decision: 'ask-block' } }));
  globalThis.chrome = { runtime: { sendMessage: send }, storage: { onChanged: { addListener: vi.fn() } } };
  window.close = vi.fn();
  const module = await import('../ui/prompt.js');
  await vi.waitFor(() => expect(document.getElementById('title').textContent).not.toBe(''));
  return { send, module };
}

const key = (k) => document.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
const resolved = (send) => send.mock.calls.filter(([m]) => m.type === 'prompt:resolve').map(([m]) => m.payload);

beforeEach(() => {
  document.body.innerHTML = '';
});

describe('prompt page', () => {
  it('shows plain-language text, focuses Block, and shows reasons', async () => {
    const { module } = await load();
    expect(document.getElementById('title').textContent).toBe('An ad pop-up was stopped');
    expect(document.getElementById('reasons').textContent).toContain('without a click');
    expect(document.activeElement).toBe(document.getElementById('block'));
    expect(module.describePrompt({ ...VIEW, count: 3 }).summary).toBe('3 pop-ups from example.com.');
  });

  it('B blocks, A allows, Escape blocks', async () => {
    for (const [k, action] of [['b', 'block'], ['a', 'allow'], ['Escape', 'block']]) {
      const { send } = await load();
      key(k);
      await vi.waitFor(() => expect(resolved(send)).toEqual([{ id: 'p1', action, remember: true }]));
    }
  });

  it('remembers by default, and R turns it off', async () => {
    const { send } = await load();
    expect(document.getElementById('remember').checked).toBe(true);
    key('r');
    expect(document.getElementById('remember').checked).toBe(false);
    key('b');
    await vi.waitFor(() => expect(resolved(send)).toEqual([{ id: 'p1', action: 'block', remember: false }]));
  });

  it('answers only once when keys repeat', async () => {
    const { send } = await load();
    key('b');
    key('b');
    await vi.waitFor(() => expect(resolved(send)).toHaveLength(1));
  });

  // The background navigates an allowed pop-up's tab away from this page. If the page closed
  // itself as well, Chromium would close the allowed page with it.
  it('leaves closing the prompt to the background after any answer', async () => {
    for (const k of ['a', 'b']) {
      await load();
      key(k);
      await vi.waitFor(() => expect(document.getElementById('title').textContent).toBe('Done.'));
      expect(window.close).not.toHaveBeenCalled();
    }
  });

  it('shows Restore only for a tab-under', async () => {
    await load({ ...VIEW, category: 'tabunder', restorable: true });
    expect(document.getElementById('restore').hidden).toBe(false);
  });

  it('says so when the prompt is gone', async () => {
    await load(null);
    expect(document.getElementById('title').textContent).toContain('already answered');
  });
});
