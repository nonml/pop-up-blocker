/**
 * Isolated world (spec 5.3, page signals). Watches the DOM for full-page overlays and reports them
 * with the page's visible text, which the service worker scans for scam wording. Plain script:
 * defines one global function, pbStartPageSignals.
 *
 * Cost limits from the spec: mutations are batched per animation frame, only added elements are
 * checked, and at most 50 style reads happen per batch. The observer disconnects after 60 s with
 * no overlay and reconnects on the next click.
 */

const PB_OVERLAY_MIN_RATIO = 0.8;
const PB_OVERLAY_MIN_Z = 1000;
const PB_MIN_ELEMENT_RATIO = 0.25;
const PB_MAX_STYLE_READS = 50;
const PB_SCAN_GAP_MS = 10_000;
const PB_IDLE_DISCONNECT_MS = 60_000;
const PB_TEXT_CHARS = 20_000;

/** Describe a full-page fixed or sticky element, or return null when it is not one. */
function pbOverlayFor(element) {
  const style = getComputedStyle(element);
  if (style.position !== 'fixed' && style.position !== 'sticky') return null;
  const zIndex = Number.parseInt(style.zIndex, 10);
  if (!Number.isFinite(zIndex) || zIndex < PB_OVERLAY_MIN_Z) return null;
  const viewport = window.innerWidth * window.innerHeight;
  const area = element.offsetWidth * element.offsetHeight;
  if (viewport <= 0 || area / viewport < PB_MIN_ELEMENT_RATIO) return null;

  const rect = element.getBoundingClientRect();
  const ratio = (rect.width * rect.height) / viewport;
  if (ratio < PB_OVERLAY_MIN_RATIO) return null;
  return {
    ratio,
    zIndex,
    ids: [element.id].filter(Boolean),
    classes: [...element.classList].slice(0, 20),
    text: (element.innerText ?? '').slice(0, 2_000),
  };
}

/**
 * Start watching. `send` takes plain messages. `wake` is called by the click tracker. Returns the
 * function to call on each click to reconnect a disconnected observer.
 */
function pbStartPageSignals(send) {
  let observer = null;
  let frame = 0;
  let idleTimer = 0;
  let lastScanAt = 0;
  let scanTimer = 0;
  const added = new Set();

  const scanText = () => {
    lastScanAt = Date.now();
    send({ type: 'page-scan', text: (document.body?.innerText ?? '').slice(0, PB_TEXT_CHARS), overlays: lastOverlays });
    lastOverlays = [];
  };
  let lastOverlays = [];

  const scheduleScan = () => {
    const wait = Math.max(0, PB_SCAN_GAP_MS - (Date.now() - lastScanAt));
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scanText, wait);
  };

  const flush = () => {
    frame = 0;
    let reads = 0;
    let found = false;
    for (const element of added) {
      if (reads >= PB_MAX_STYLE_READS) break;
      if (!element.isConnected) continue;
      reads++;
      const overlay = pbOverlayFor(element);
      if (overlay) {
        lastOverlays.push(overlay);
        found = true;
      }
    }
    added.clear();
    if (found) {
      scheduleScan();
      clearTimeout(idleTimer);
      idleTimer = setTimeout(disconnect, PB_IDLE_DISCONNECT_MS);
    }
  };

  const onMutations = (records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof Element) added.add(node);
      }
    }
    if (added.size > 0 && frame === 0) frame = requestAnimationFrame(flush);
  };

  const connect = () => {
    if (observer || !document.documentElement) return;
    observer = new MutationObserver(onMutations);
    observer.observe(document.documentElement, { childList: true, subtree: true });
  };

  function disconnect() {
    observer?.disconnect();
    observer = null;
  }

  connect();
  scheduleScan();
  return {
    // Reconnect after an idle disconnect. Called on each click.
    connect,
    // Scan the page text soon, for example after a keyboard lock or a beforeunload handler.
    scanSoon: scheduleScan,
  };
}
