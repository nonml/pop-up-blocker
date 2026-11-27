/* global pbStartClickTracker, pbStartPageSignals */
/**
 * Isolated-world entry point (spec 5.1 and 5.3). Runs at document_start in every frame. It creates
 * the per-page channel name, relays the main-world events to the service worker, and exits a
 * fullscreen takeover when the service worker decides to. It loads after click-tracker.js and
 * page-signals.js, which it calls. Plain script, no imports.
 */
(() => {
  const random = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const channel = `pb-${random}`;
  document.documentElement.dataset.pbChannel = channel;

  const send = (message) => {
    try {
      return chrome.runtime.sendMessage(message).catch(() => ({}));
    } catch {
      // The extension was reloaded or removed. Nothing else to do on this page.
      return Promise.resolve({});
    }
  };

  const clicks = pbStartClickTracker(send);
  const signals = pbStartPageSignals(send);
  clicks.onClick(() => signals.connect());

  send({ type: 'page-hello' }).then((reply) => {
    if (reply?.allowNotifications) document.documentElement.dataset.pbAllowNotif = '1';
    if (reply?.blockPopups) {
      document.documentElement.dataset.pbBlockPopups = '1';
      document.documentElement.dataset.pbLegit = JSON.stringify(reply.legitPatterns ?? []);
    }
  });

  // Events that make the visible text matter right away: a keyboard lock, a beforeunload handler
  // or a dialog burst. Everything else waits for the next scheduled scan.
  const SCAN_NOW = new Set(['keyboard-lock', 'beforeunload', 'dialog']);

  window.addEventListener(channel, (event) => {
    let message;
    try {
      message = JSON.parse(event.detail);
    } catch {
      return;
    }
    if (typeof message?.kind !== 'string') return;

    if (message.kind === 'fullscreen') {
      send({ type: 'page-event', kind: 'fullscreen', detail: message.detail }).then((reply) => {
        if (reply?.exit) document.exitFullscreen?.().catch(() => undefined);
      });
      return;
    }

    send({ type: 'page-event', kind: message.kind, detail: message.detail });
    if (SCAN_NOW.has(message.kind)) signals.scanSoon();
  });

  // Tell the main world that the channel is ready, so it can send what it queued.
  window.addEventListener('load', () => signals.scanSoon(), { once: true });
  window.dispatchEvent(new Event('pb-flush'));
})();
