import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

/**
 * The content scripts are classic scripts with no imports, so load each source and return the
 * functions it defines. happy-dom has no layout, so the bounding box is stubbed where it matters.
 */
function load(file, names) {
  const source = readFileSync(join(import.meta.dirname, '..', 'content', file), 'utf8');
  return new Function(`${source}\nreturn { ${names.join(', ')} };`)();
}

const clickTracker = load('click-tracker.js', ['pbIsTransparentOverlay', 'pbStartClickTracker']);
const pageSignals = load('page-signals.js', ['pbOverlayFor', 'pbStartPageSignals']);

function fullscreenBox(element) {
  element.getBoundingClientRect = () => ({ width: window.innerWidth, height: window.innerHeight, top: 0, left: 0, right: window.innerWidth, bottom: window.innerHeight });
  Object.defineProperty(element, 'offsetWidth', { value: window.innerWidth, configurable: true });
  Object.defineProperty(element, 'offsetHeight', { value: window.innerHeight, configurable: true });
  return element;
}

function make(tag, style = {}) {
  const element = document.createElement(tag);
  Object.assign(element.style, style);
  document.body.appendChild(element);
  return element;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('pbIsTransparentOverlay (click tracker)', () => {
  it('flags a fixed, full-page, transparent element', () => {
    const overlay = fullscreenBox(make('div', { position: 'fixed', opacity: '0', backgroundColor: 'transparent' }));
    expect(clickTracker.pbIsTransparentOverlay(overlay)).toBe(true);
  });

  it('does not flag a visible full-page element', () => {
    const panel = fullscreenBox(make('div', { position: 'fixed', opacity: '1', backgroundColor: 'rgb(255, 255, 255)' }));
    expect(clickTracker.pbIsTransparentOverlay(panel)).toBe(false);
  });

  it('does not flag a small transparent element', () => {
    const small = make('div', { position: 'fixed', opacity: '0' });
    small.getBoundingClientRect = () => ({ width: 40, height: 40 });
    expect(clickTracker.pbIsTransparentOverlay(small)).toBe(false);
  });
});

describe('pbStartClickTracker', () => {
  it('sends the resolved link href and marks a link click', () => {
    const sent = [];
    clickTracker.pbStartClickTracker((message) => sent.push(message));
    const link = make('a');
    link.href = 'https://offer.example.test/landing';
    link.textContent = 'Claim';
    link.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual({ type: 'click', href: 'https://offer.example.test/landing', overlay: false, isLinkOrButton: true });
  });

  it('marks a click that is not on a link or button', () => {
    const sent = [];
    clickTracker.pbStartClickTracker((message) => sent.push(message));
    const plain = make('span');
    plain.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(sent).toContainEqual(expect.objectContaining({ href: '', isLinkOrButton: false }));
  });
});

describe('pbOverlayFor (page signals)', () => {
  it('describes a fixed, high z-index, full-page element', () => {
    const overlay = fullscreenBox(make('div', { position: 'fixed', zIndex: '2000' }));
    overlay.id = 'promo';
    const found = pageSignals.pbOverlayFor(overlay);
    expect(found).toEqual(expect.objectContaining({ zIndex: 2000, ids: ['promo'] }));
    expect(found.ratio).toBeCloseTo(1, 2);
  });

  it('ignores a low z-index element', () => {
    expect(pageSignals.pbOverlayFor(fullscreenBox(make('div', { position: 'fixed', zIndex: '10' })))).toBeNull();
  });

  it('ignores an element that is not fixed or sticky', () => {
    expect(pageSignals.pbOverlayFor(fullscreenBox(make('div', { position: 'static', zIndex: '2000' })))).toBeNull();
  });
});

describe('pbStartPageSignals', () => {
  it('sends a page scan soon after it starts, and returns connect and scanSoon', async () => {
    const sent = [];
    const api = pageSignals.pbStartPageSignals((message) => sent.push(message));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent[0]).toEqual(expect.objectContaining({ type: 'page-scan', overlays: [] }));
    expect(typeof api.connect).toBe('function');
    expect(typeof api.scanSoon).toBe('function');
  });
});
