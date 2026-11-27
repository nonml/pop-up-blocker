import { EXCEPTIONS, RULES, SHARED_HOSTS, WILDCARDS } from './psl-data.js';

const RULE_SET = new Set(RULES);
const WILDCARD_SET = new Set(WILDCARDS);
const EXCEPTION_SET = new Set(EXCEPTIONS);
const SHARED_LIST = SHARED_HOSTS.map((host) => host.toLowerCase());

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Registrable domain (eTLD+1) of a lowercase hostname, using the bundled Public Suffix List.
 * IP addresses and bare public suffixes are returned unchanged.
 */
export function registrableDomain(hostname) {
  if (IPV4.test(hostname) || hostname.includes(':')) return hostname;
  const labels = hostname.split('.');
  const count = labels.length;
  if (count <= 1) return hostname;

  // An exception rule (!www.ck) wins over every other rule. Its parent is the public suffix.
  let suffixLength = 0;
  for (let i = 0; i < count; i++) {
    if (EXCEPTION_SET.has(labels.slice(i).join('.'))) {
      suffixLength = count - i - 1;
      break;
    }
  }

  // Otherwise the longest matching rule wins. A wildcard (*.ck) matches any label under its base.
  if (suffixLength === 0) {
    for (let i = 0; i < count; i++) {
      const candidate = labels.slice(i).join('.');
      const parent = labels.slice(i + 1).join('.');
      if (RULE_SET.has(candidate) || (parent !== '' && WILDCARD_SET.has(parent))) {
        suffixLength = Math.max(suffixLength, count - i);
      }
    }
  }

  // No rule matched: the implicit "*" rule makes the last label the public suffix.
  if (suffixLength === 0) suffixLength = 1;
  if (suffixLength >= count) return hostname;
  return labels.slice(count - suffixLength - 1).join('.');
}

function sharedHostFor(hostname) {
  return SHARED_LIST.find((shared) => hostname === shared || hostname.endsWith(`.${shared}`)) ?? null;
}

/**
 * The key a per-site rule is stored under. Most sites use the registrable domain. Shared hosts
 * (protected list, spec 5.4) use the full hostname plus the first path segment, so allowing one
 * Google Site does not allow every Google Site.
 *
 * Returns null for anything that is not an http or https URL.
 */
export function siteKey(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

  const hostname = parsed.hostname.replace(/\.$/, '');
  if (hostname === '') return null;

  if (sharedHostFor(hostname)) {
    const segment = parsed.pathname.split('/')[1] ?? '';
    return segment === '' ? hostname : `${hostname}/${segment}`;
  }
  return registrableDomain(hostname);
}
