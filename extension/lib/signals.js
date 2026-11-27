/**
 * Every detection signal with its weight and reason (spec 5.3). Weights are −100..+100.
 *
 * `category` marks a signal that decides what kind of event it is. The highest-weight signal with a
 * category sets the category (spec 5.4). Signals without one only add or subtract points.
 */
export const SIGNALS = Object.freeze({
  OPENER_CROSS_SITE_FRAME: { id: 'opener-cross-site-frame', weight: 30, reason: 'Opened from an embedded cross-site frame' },
  TARGET_DIFFERENT_SITE: { id: 'target-different-site', weight: 15, reason: 'Opens a different site' },
  NO_USER_ACTIVATION: { id: 'no-user-activation', weight: 40, category: 'ad', reason: 'Opened without a click' },
  POPUP_WINDOW_FEATURES: { id: 'popup-window-features', weight: 10, reason: 'Opened as a popup window' },
  BLANK_THEN_WRITTEN: { id: 'blank-then-written', weight: 20, category: 'ad', reason: 'Blank window filled in by the page' },
  REPEAT_BURST: { id: 'repeat-burst', weight: 20, category: 'ad', reason: 'Another pop-up from this page within 10 seconds' },
  CLICK_MATCHED_TARGET: { id: 'click-matched-target', weight: -80, reason: 'You clicked a link to this site' },
  CLICK_ON_OVERLAY: { id: 'click-on-overlay', weight: 40, category: 'ad', reason: 'Click landed on a transparent overlay' },
  CLICK_NOT_LINK: { id: 'click-not-link', weight: 35, category: 'ad', reason: 'Click was not on a link or button' },
  PAGE_OVERLAY: { id: 'page-overlay', weight: 20, reason: 'Full-page element covers the screen' },
  CONSENT_OVERLAY: { id: 'consent-overlay', weight: -40, reason: 'Cookie consent banner' },
  SCAM_TEXT: { id: 'scam-text', weight: 35, category: 'scam', reason: 'Scam wording on the page' },
  BEFOREUNLOAD_WITH_SCAM: { id: 'beforeunload-with-scam', weight: 20, category: 'scam', reason: 'Page blocks leaving while showing scam wording' },
  FULLSCREEN_NO_MEDIA: { id: 'fullscreen-no-media', weight: 50, category: 'fullscreen', reason: 'Asked for fullscreen with no video' },
  KEYBOARD_LOCK_WITH_SCAM: { id: 'keyboard-lock-with-scam', weight: 40, category: 'scam', reason: 'Locked the keyboard on a scam page' },
  DIALOG_BURST: { id: 'dialog-burst', weight: 25, category: 'scam', reason: 'Repeated alert or confirm dialogs' },
  TAB_UNDER: { id: 'tab-under', weight: 60, category: 'tabunder', reason: 'Page moved away right after opening a window' },
  REDIRECT_CHAIN: { id: 'redirect-chain', weight: 50, category: 'redirect', reason: 'Forced redirect chain' },
  NOTIFICATION_REQUEST: { id: 'notification-request', weight: 100, category: 'notification', reason: 'Asked to show notifications' },
});
