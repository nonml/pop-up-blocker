/**
 * Builds the static declarativeNetRequest rulesets that the extension loads from `rules/`.
 *
 * Each rule carries up to CHUNK_SIZE domains in `requestDomains`, so a rule count stays small
 * and the JSON file size is the real limit. See spec section 3.5.
 */

/** Every resource type except the top-level page. Ads are blocked on all of these. */
export const AD_RESOURCE_TYPES = [
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'webtransport',
  'webbundle',
  'other',
] as const;

/** Threat pages are sent to the extension's own page, so the user sees why. */
export const THREAT_PAGE_TYPES = ['main_frame', 'sub_frame'] as const;

/** Threat sub-resources are blocked silently. */
export const THREAT_OTHER_TYPES = AD_RESOURCE_TYPES.filter((type) => type !== 'sub_frame');

export const THREAT_REDIRECT_PATH = '/ui/blocked.html?r=threat';

/** Domains per rule. Chromium accepts large arrays; this keeps each rule a reasonable size. */
export const CHUNK_SIZE = 2_000;

/** Chromium guarantees 30,000 static rules per extension across all enabled rulesets. */
export const MAX_RULES = 30_000;

/** Total generated rules JSON budget (spec 3.5). */
export const MAX_JSON_BYTES = 25 * 1024 * 1024;

export type DnrAction = { type: 'block' } | { type: 'redirect'; redirect: { extensionPath: string } };

export interface DnrRule {
  id: number;
  priority: number;
  action: DnrAction;
  condition: {
    requestDomains: string[];
    resourceTypes: string[];
  };
}

export interface DnrInput {
  /** Normalised domains that are blocked for every resource type except the top-level page. */
  ads: readonly string[];
  /** Normalised domains that go to the warning page for top-level and sub-frame loads. */
  threats: readonly string[];
}

export interface BuildOptions {
  maxBytes?: number;
  maxRules?: number;
  chunkSize?: number;
}

export interface Rulesets {
  ads: DnrRule[];
  threats: DnrRule[];
}

export interface BuildResult {
  rulesets: Rulesets;
  /** Serialised byte size of each file, as written by JSON.stringify. */
  bytes: { ads: number; threats: number };
  /** Threat domains that fit the budget and are in the extension. */
  threatDomainsKept: number;
  /** Threat domains that did not fit. The sinkhole still blocks them. */
  threatDomainsSkipped: number;
}

export class BudgetError extends Error {
  override name = 'BudgetError';
}

function chunk(domains: readonly string[], size: number): string[][] {
  const out: string[][] = [];
  for (let i = 0; i < domains.length; i += size) out.push(domains.slice(i, i + size));
  return out;
}

function adRule(id: number, domains: string[]): DnrRule {
  return {
    id,
    priority: 1,
    action: { type: 'block' },
    condition: { requestDomains: domains, resourceTypes: [...AD_RESOURCE_TYPES] },
  };
}

function threatPageRule(id: number, domains: string[]): DnrRule {
  return {
    id,
    priority: 1,
    action: { type: 'redirect', redirect: { extensionPath: THREAT_REDIRECT_PATH } },
    condition: { requestDomains: domains, resourceTypes: [...THREAT_PAGE_TYPES] },
  };
}

function threatBlockRule(id: number, domains: string[]): DnrRule {
  return {
    id,
    priority: 1,
    action: { type: 'block' },
    condition: { requestDomains: domains, resourceTypes: [...THREAT_OTHER_TYPES] },
  };
}

/** Bytes that JSON.stringify produces for an array of rules, including brackets and commas. */
function arrayBytes(rules: readonly DnrRule[]): number {
  if (rules.length === 0) return 2;
  let total = 2 + (rules.length - 1);
  for (const rule of rules) total += Buffer.byteLength(JSON.stringify(rule), 'utf8');
  return total;
}

/**
 * Pack the ad and threat domains into rulesets within the size and rule budgets.
 *
 * Ads must fit in full: if they do not, this throws BudgetError. Threat chunks are added in order
 * while they fit. Whatever does not fit is reported as skipped, and the sinkhole covers it.
 */
export function buildRulesets(input: DnrInput, options: BuildOptions = {}): BuildResult {
  const maxBytes = options.maxBytes ?? MAX_JSON_BYTES;
  const maxRules = options.maxRules ?? MAX_RULES;
  const size = options.chunkSize ?? CHUNK_SIZE;

  const ads: DnrRule[] = chunk(input.ads, size).map((domains, index) => adRule(index + 1, domains));
  const adsBytes = arrayBytes(ads);
  if (adsBytes > maxBytes) {
    throw new BudgetError(`ads ruleset is ${adsBytes} bytes, over the ${maxBytes} byte budget`);
  }
  if (ads.length > maxRules) {
    throw new BudgetError(`ads ruleset has ${ads.length} rules, over the ${maxRules} rule limit`);
  }

  // Track the threat file size incrementally: re-serialising the whole array per chunk is quadratic.
  const threats: DnrRule[] = [];
  let threatBytes = 2;
  let kept = 0;
  for (const domains of chunk(input.threats, size)) {
    const base = threats.length;
    const pair = [threatPageRule(base + 1, domains), threatBlockRule(base + 2, domains)];
    let nextBytes = threatBytes;
    for (const rule of pair) {
      nextBytes += Buffer.byteLength(JSON.stringify(rule), 'utf8') + (threats.length > 0 || nextBytes > 2 ? 1 : 0);
    }
    if (adsBytes + nextBytes > maxBytes || ads.length + threats.length + pair.length > maxRules) break;
    threats.push(...pair);
    threatBytes = nextBytes;
    kept += domains.length;
  }

  return {
    rulesets: { ads, threats },
    bytes: { ads: adsBytes, threats: threatBytes },
    threatDomainsKept: kept,
    threatDomainsSkipped: input.threats.length - kept,
  };
}
