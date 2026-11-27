/**
 * Cookie consent banners (spec 5.3). They are a common overlay, so the page-overlay signal must not
 * fire for them, and the consent-overlay signal is a negative weight.
 *
 * Input is plain data gathered by the content script: element IDs and class names, and visible text.
 */

/** IDs and class-name fragments of common consent frameworks. */
export const CONSENT_MARKERS = Object.freeze([
  'onetrust',
  'cookiebot',
  'didomi',
  'qc-cmp',
  'truste',
  'usercentrics',
  'trustarc',
  'cookie-consent',
  'cookie-banner',
  'cookieconsent',
]);

/** Phrases that appear in consent banners. Matched case-insensitively. */
export const CONSENT_PHRASES = Object.freeze([
  'we use cookies',
  'accept all cookies',
  'accept cookies',
  'cookie preferences',
  'cookie settings',
  'manage cookies',
  'consent to the use of cookies',
  'cookies policy',
]);

/**
 * True when an overlay looks like a consent banner. `ids` and `classes` are strings from the
 * element and its direct children. `text` is the visible text of the overlay.
 */
export function isConsentOverlay({ ids = [], classes = [], text = '' }) {
  const haystack = [...ids, ...classes].map((value) => value.toLowerCase());
  if (haystack.some((value) => CONSENT_MARKERS.some((marker) => value.includes(marker)))) return true;

  const lower = text.toLowerCase();
  return CONSENT_PHRASES.some((phrase) => lower.includes(phrase));
}
