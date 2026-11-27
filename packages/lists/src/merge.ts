export interface MergeInput {
  /** Parsed domains from every source that has data. */
  sources: readonly (readonly string[])[];
  /** User and repo deny entries. Blocking a domain also blocks its subdomains. */
  deny: readonly string[];
  /** User and repo allow entries. Allowing a domain also allows its subdomains. */
  allow: readonly string[];
  /** Never-block entries that override every list. */
  protected: readonly string[];
}

export interface MergeResult {
  domains: string[];
  /**
   * Allow entries that sit under a blocked ancestor. The set model cannot remove the ancestor
   * without also unblocking its other subdomains, so these are reported rather than dropped.
   */
  blockedAncestorAllows: string[];
}

/** Yield each parent of a domain, nearest first: a.b.c → b.c, c. */
function* parents(domain: string): Generator<string> {
  let index = domain.indexOf('.');
  while (index !== -1) {
    yield domain.slice(index + 1);
    index = domain.indexOf('.', index + 1);
  }
}

/** True when the domain itself, or any parent, is in `suffixes`. */
export function isCovered(domain: string, suffixes: ReadonlySet<string>): boolean {
  if (suffixes.has(domain)) return true;
  for (const parent of parents(domain)) {
    if (suffixes.has(parent)) return true;
  }
  return false;
}

/**
 * Compute the final blocklist:
 * `(union(sources) ∪ deny) − allow − protected`, then suffix compression.
 * Allow and protected removal are suffix-aware. Output is sorted.
 */
export function merge(input: MergeInput): MergeResult {
  const combined = new Set<string>();
  for (const list of input.sources) {
    for (const domain of list) combined.add(domain);
  }
  for (const domain of input.deny) combined.add(domain);

  const allow = new Set(input.allow);
  const protectedSet = new Set(input.protected);

  const blockedAncestorAllows: string[] = [];
  for (const domain of allow) {
    if ([...parents(domain)].some((parent) => combined.has(parent))) {
      blockedAncestorAllows.push(domain);
    }
  }

  const kept: string[] = [];
  for (const domain of combined) {
    if (isCovered(domain, allow) || isCovered(domain, protectedSet)) continue;
    kept.push(domain);
  }

  // Suffix compression: drop any entry whose parent is already blocked.
  const keptSet = new Set(kept);
  const compressed = kept.filter((domain) => {
    for (const parent of parents(domain)) {
      if (keptSet.has(parent)) return false;
    }
    return true;
  });

  compressed.sort();
  blockedAncestorAllows.sort();
  return { domains: compressed, blockedAncestorAllows };
}
