import { domainToASCII } from 'node:url';
import type { ParseResult, SourceFormat } from './types.js';

/** Addresses that appear in hosts-format lines before the name. */
const HOSTS_ADDRESSES = new Set(['0.0.0.0', '127.0.0.1', '::', '::1', '0:0:0:0:0:0:0:0', '::0']);

/**
 * Names that hosts files use for the machine itself. They are skipped, not counted as invalid,
 * because many public hosts files include them.
 */
const LOCAL_ONLY_NAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'local',
  'broadcasthost',
  'ip6-localhost',
  'ip6-loopback',
  'ip6-localnet',
  'ip6-mcastprefix',
  'ip6-allnodes',
  'ip6-allrouters',
  'ip6-allhosts',
]);

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const NON_ASCII_RE = /[^\p{ASCII}]/u;

/**
 * Normalise one hostname: lowercase, drop the trailing dot, convert IDN to punycode, and check
 * the LDH and length rules. Returns null when the name is not a valid domain.
 */
export function normaliseDomain(raw: string): string | null {
  let name = raw.trim().toLowerCase();
  if (name.endsWith('.')) name = name.slice(0, -1);
  if (name === '') return null;

  if (NON_ASCII_RE.test(name)) {
    const ascii = domainToASCII(name);
    if (ascii === '') return null;
    name = ascii;
  }

  if (name.length > 253) return null;

  const labels = name.split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!LABEL_RE.test(label)) return null;
  }

  // A numeric last label means an IP address, not a domain name.
  if (/^\d+$/.test(labels[labels.length - 1] ?? '')) return null;

  return name;
}

/**
 * Parse one list in the given format. Comments, blank lines and local-only names are skipped.
 * Everything else is either a normalised domain or counted as invalid.
 */
export function parseList(text: string, format: SourceFormat): ParseResult {
  const seen = new Set<string>();
  let total = 0;
  let invalid = 0;

  for (const rawLine of text.split(/\r?\n/)) {
    const hash = rawLine.indexOf('#');
    const line = (hash === -1 ? rawLine : rawLine.slice(0, hash)).trim();
    if (line === '') continue;

    const tokens = line.split(/\s+/);
    let candidate: string | undefined;

    if (format === 'hosts') {
      if (tokens.length >= 2 && HOSTS_ADDRESSES.has(tokens[0] ?? '')) {
        candidate = tokens[1];
      }
    } else if (tokens.length === 1) {
      candidate = tokens[0];
    }

    if (candidate === undefined) {
      total++;
      invalid++;
      continue;
    }

    if (candidate.startsWith('*.')) candidate = candidate.slice(2);
    if (LOCAL_ONLY_NAMES.has(candidate.toLowerCase())) continue;

    total++;
    const domain = normaliseDomain(candidate);
    if (domain === null) {
      invalid++;
    } else {
      seen.add(domain);
    }
  }

  return { domains: [...seen], invalid, total };
}
