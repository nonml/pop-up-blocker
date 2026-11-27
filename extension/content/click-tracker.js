/**
 * Isolated world (spec 5.3, click-jacking). Records each click at capture phase, before the page's
 * own handlers run. It sends the link's resolved href and whether the click landed on a transparent
 * full-page overlay. Plain script: defines one global function, pbStartClickTracker.
 */

/** A transparent element covering most of the viewport. A click on it is probably a click-jack. */
function pbIsTransparentOverlay(element) {
  const style = getComputedStyle(element);
  if (style.position !== 'fixed' && style.position !== 'absolute') return false;
  const rect = element.getBoundingClientRect();
  const viewport = window.innerWidth * window.innerHeight;
  if (viewport <= 0 || (rect.width * rect.height) / viewport < 0.8) return false;
  const opacity = Number.parseFloat(style.opacity);
  return opacity < 0.1 || style.backgroundColor === 'transparent' || style.backgroundColor === 'rgba(0, 0, 0, 0)';
}

/**
 * Start tracking. `send` receives each click as a plain object. Returns a function that gives the
 * time of the last pointer or key gesture, and a `wake` function the page signals can call.
 */
function pbStartClickTracker(send) {
  let lastGestureAt = 0;
  let onClick = () => undefined;

  const onPointerDown = () => {
    lastGestureAt = Date.now();
  };

  const onClickCapture = (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const link = target?.closest?.('a[href]') ?? null;
    const control = target?.closest?.('button, [role="button"], input[type="button"], input[type="submit"]') ?? null;
    send({
      type: 'click',
      href: link ? link.href : '',
      overlay: target !== null && pbIsTransparentOverlay(target),
      isLinkOrButton: Boolean(link || control),
    });
    onClick();
  };

  window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
  window.addEventListener('click', onClickCapture, { capture: true, passive: true });

  return {
    lastGestureAt: () => lastGestureAt,
    onClick: (listener) => {
      onClick = listener;
    },
  };
}
