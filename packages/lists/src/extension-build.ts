import { join } from 'node:path';
import { buildRulesets, type BuildResult } from './dnr.js';
import { merge, isCovered } from './merge.js';
import { parseList } from './parse.js';
import { readPolicy } from './pipeline.js';
import { readLastGood, writeAtomic } from './store.js';
import { loadSources } from './sources.js';
import type { SourceConfig } from './types.js';

export const SNAPSHOT_FILE = 'embedded-domains.txt';

export interface BuildExtensionOptions {
  /** Repo config directory: sources.json, allow.txt, deny.txt, protected.txt. */
  configDir: string;
  /** Directory with the last-good copies written by `update`. */
  dataDir: string;
  /** Optional user lists directory, merged on top of the repo defaults. */
  listsDir?: string;
  /** Output directory, usually extension/rules. */
  outDir: string;
  maxBytes?: number;
}

export interface BuildExtensionSummary extends BuildResult {
  /** Domains blocked for ads, after merge. */
  adsDomains: number;
  /** Threat domains after merge and after removing those already covered by an ads rule. */
  threatDomainsTotal: number;
  /** Source ids that had no last-good copy and so were left out. */
  missingSources: string[];
}

async function loadCategory(
  sources: readonly SourceConfig[],
  dataDir: string,
  missing: string[],
): Promise<string[][]> {
  const lists: string[][] = [];
  for (const cfg of sources) {
    const last = await readLastGood(dataDir, cfg.id);
    if (!last) {
      missing.push(cfg.id);
      continue;
    }
    lists.push(parseList(last.text, cfg.format).domains);
  }
  return lists;
}

export interface ExtensionDomains {
  ads: string[];
  threats: string[];
  missingSources: string[];
}

/** The merged ad and threat domain lists, as they go into the extension. */
export async function computeExtensionDomains(options: BuildExtensionOptions): Promise<ExtensionDomains> {
  const sourcesFile = await loadSources(join(options.configDir, 'sources.json'));
  const policy = await readPolicy(options.configDir, options.listsDir);
  const missing: string[] = [];

  const adsSources = sourcesFile.sources.filter((cfg) => cfg.category === 'ads');
  const threatSources = sourcesFile.sources.filter((cfg) => cfg.category === 'threat');

  const adsLists = await loadCategory(adsSources, options.dataDir, missing);
  const adsMerged = merge({ sources: adsLists, deny: policy.deny, allow: policy.allow, protected: policy.protected });
  const adsSet = new Set(adsMerged.domains);

  const threatLists = await loadCategory(threatSources, options.dataDir, missing);
  const threatMerged = merge({ sources: threatLists, deny: [], allow: policy.allow, protected: policy.protected });
  const threats = threatMerged.domains.filter((domain) => !isCovered(domain, adsSet));
  return { ads: adsMerged.domains, threats, missingSources: missing };
}

/**
 * Build `ads.json` and `threats.json` for the extension from the last-good source copies.
 *
 * Ads are the `ads` category plus the user deny list. Threats are the `threat` category minus any
 * domain that an ads rule already covers. Both use the same allow and protected lists as the
 * sinkhole, so the two blockers agree. A snapshot of every domain considered is saved next to the
 * data, so the daily delta can tell what is new since this build.
 */
export async function buildExtensionRules(options: BuildExtensionOptions): Promise<BuildExtensionSummary> {
  const { ads, threats, missingSources } = await computeExtensionDomains(options);
  const result = buildRulesets({ ads, threats }, options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes });

  await writeAtomic(join(options.outDir, 'ads.json'), JSON.stringify(result.rulesets.ads));
  await writeAtomic(join(options.outDir, 'threats.json'), JSON.stringify(result.rulesets.threats));
  await writeAtomic(join(options.dataDir, SNAPSHOT_FILE), `${[...ads, ...threats].join('\n')}\n`);
  await writeAtomic(join(options.outDir, 'delta.json'), '[]');
  await writeAtomic(join(options.outDir, 'delta-meta.json'), `${JSON.stringify({ generatedAt: new Date().toISOString(), count: 0 })}\n`);

  return { ...result, adsDomains: ads.length, threatDomainsTotal: threats.length, missingSources };
}
