/**
 * Runs in the page's own JavaScript world (spec 5.3). It wraps the APIs that pop-ups, notification
 * prompts and fullscreen takeovers use, then reports each call to the isolated world.
 *
 * The page can see and change these wrappers, so what they report is only a hint. The browser's
 * own events decide what happens. The events go out on a per-page channel name, which the isolated
 * world sets on <html> before it sends `pb-flush`. Calls made before that are queued.
 *
 * Plain script, no imports: content scripts in the MAIN world cannot use ES modules.
 */
(() => {
  const pending = [];
  let channel = null;
  let lastGestureAt = 0;

  const readChannel = () => document.documentElement?.dataset?.pbChannel ?? null;

  const emit = (kind, detail = {}) => {
    const payload = JSON.stringify({ kind, detail });
    const name = channel ?? readChannel();
    if (name) {
      channel = name;
      window.dispatchEvent(new CustomEvent(name, { detail: payload }));
    } else {
      pending.push(payload);
    }
  };

  window.addEventListener('pb-flush', () => {
    channel = readChannel();
    if (!channel) return;
    for (const payload of pending.splice(0)) {
      window.dispatchEvent(new CustomEvent(channel, { detail: payload }));
    }
  });

  // Track the last user gesture so the isolated world can tell how fresh a fullscreen request is.
  const gesture = () => {
    lastGestureAt = Date.now();
  };
  window.addEventListener('pointerdown', gesture, { capture: true, passive: true });
  window.addEventListener('keydown', gesture, { capture: true, passive: true });

  const hasActivation = () => navigator.userActivation?.isActive === true;
  const sinceGesture = () => (lastGestureAt === 0 ? Infinity : Date.now() - lastGestureAt);

  // Notifications and push are allowed only where the user has allowed them (set by the isolated world).
  const notificationsAllowed = () => document.documentElement?.dataset?.pbAllowNotif === '1';

  const wrap = (owner, name, make) => {
    const original = owner[name];
    if (typeof original !== 'function') return;
    owner[name] = make(original);
  };

  // On a site where the user chose Block, window.open does nothing and returns null, exactly like
  // the browser's built-in blocker. No window is created, so nothing flashes. Sign-in and payment
  // pop-ups on the built-in list still go through. Only the host part of each pattern is compared here.
  const popupsBlocked = () => document.documentElement?.dataset?.pbBlockPopups === '1';
  const looksLegit = (target) => {
    try {
      const url = new URL(String(target), location.href);
      if (url.protocol !== 'https:') return false;
      const host = url.hostname.toLowerCase();
      if (host.split('.').some((label) => label.startsWith('3dsecure'))) return true;
      const patterns = JSON.parse(document.documentElement.dataset.pbLegit || '[]');
      return patterns.some((pattern) => {
        const patternHost = String(pattern).split('/')[0];
        return patternHost.startsWith('*.') ? host.endsWith(patternHost.slice(1)) : host === patternHost || host === 'www.' + patternHost;
      });
    } catch {
      return false;
    }
  };

  wrap(window, 'open', (original) =>
    function open(...args) {
      if (popupsBlocked() && !looksLegit(args[0])) {
        emit('open-blocked', { url: String(args[0] ?? '') });
        return null;
      }
      emit('open', { hasActivation: hasActivation(), features: String(args[2] ?? '') });
      return original.apply(this, args);
    },
  );

  if (window.Notification) {
    const originalRequest = Notification.requestPermission;
    Notification.requestPermission = function requestPermission(callback) {
      emit('notification', {});
      if (notificationsAllowed() && typeof originalRequest === 'function') {
        return originalRequest.call(Notification, callback);
      }
      if (typeof callback === 'function') callback('denied');
      return Promise.resolve('denied');
    };
  }

  if (window.PushManager?.prototype) {
    const originalSubscribe = PushManager.prototype.subscribe;
    PushManager.prototype.subscribe = function subscribe(...args) {
      emit('push', {});
      if (notificationsAllowed()) return originalSubscribe.apply(this, args);
      return Promise.reject(new DOMException('Blocked by PopBlock', 'NotAllowedError'));
    };
  }

  wrap(Element.prototype, 'requestFullscreen', (original) =>
    function requestFullscreen(...args) {
      const hasMedia = typeof this.querySelector === 'function' && this.querySelector('video, canvas, iframe') !== null;
      emit('fullscreen', { tag: this.tagName, hasMedia, sinceGestureMs: sinceGesture() });
      return original.apply(this, args);
    },
  );

  if (navigator.keyboard?.lock) {
    const originalLock = navigator.keyboard.lock;
    navigator.keyboard.lock = function lock(...args) {
      emit('keyboard-lock', {});
      return originalLock.apply(this, args);
    };
  }

  const originalAddEventListener = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function addEventListener(type, ...rest) {
    if (type === 'beforeunload' && this === window) emit('beforeunload', {});
    return originalAddEventListener.call(this, type, ...rest);
  };

  for (const kind of ['alert', 'confirm', 'prompt']) {
    wrap(window, kind, (original) =>
      function dialog(...args) {
        emit('dialog', { kind });
        return original.apply(this, args);
      },
    );
  }
})();
