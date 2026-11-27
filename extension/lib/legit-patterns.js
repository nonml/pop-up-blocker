/**
 * Sign-in and payment endpoints that open pop-ups on purpose (spec 5.4). A pop-up to one of these
 * with a user click is allowed without a prompt.
 *
 * Each entry is a host, or `*.host` for any subdomain, optionally followed by a path prefix.
 */
const PATTERNS = [
  // Sign-in and OAuth
  'accounts.google.com',
  'login.microsoftonline.com',
  'login.live.com',
  'appleid.apple.com',
  'github.com/login/oauth',
  '*.okta.com',
  '*.auth0.com',
  // Payment and 3-D Secure
  'paypal.com/checkoutnow',
  'js.stripe.com',
  'checkout.shopify.com',
];

/** Parse "*.host/path" or "host/path" into a matcher. */
function compile(pattern) {
  const slash = pattern.indexOf('/');
  const host = slash === -1 ? pattern : pattern.slice(0, slash);
  const path = slash === -1 ? '' : pattern.slice(slash);
  if (host.startsWith('*.')) return { suffix: host.slice(1), path };
  return { host, path };
}

const COMPILED = PATTERNS.map(compile);

/** A plain host matches itself and its www. form. Wildcards match any subdomain. */
function matches(entry, hostname, pathname) {
  const hostOk = entry.suffix ? hostname.endsWith(entry.suffix) : hostname === entry.host || hostname === `www.${entry.host}`;
  return hostOk && pathname.startsWith(entry.path);
}

/** True when the URL belongs to a legitimate sign-in or payment flow. `extra` takes the same syntax. */
export function isLegitTarget(url, extra = []) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;

  const hostname = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;
  const compiledExtra = extra.map(compile);
  return [...COMPILED, ...compiledExtra].some((entry) => matches(entry, hostname, pathname)) || hasThreeDSecureLabel(hostname);
}

/** `*.3dsecure.*`: any hostname label that starts with 3dsecure. */
function hasThreeDSecureLabel(hostname) {
  return hostname.split('.').some((label) => label.startsWith('3dsecure'));
}

export const LEGIT_PATTERNS = Object.freeze([...PATTERNS]);
