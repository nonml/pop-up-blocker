import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AD_RESOURCE_TYPES, CHUNK_SIZE, THREAT_OTHER_TYPES, THREAT_PAGE_TYPES, THREAT_REDIRECT_PATH, type DnrRule } from './dnr.js';
import { computeExtensionDomains, SNAPSHOT_FILE, type BuildExtensionOptions } from './extension-build.js';
import { isCovered } from './merge.js';
import { writeAtomic } from './store.js';

/** Dynamic rule IDs from here up belong to the delta. User rules use small IDs. */
export const DELTA_ID_BASE = 1_000_000;
export const DELTA_MAX_RULES = 25_000;
/** Redirect rules count as "unsafe" dynamic rules, which Chromium limits far below the total. */
export const DELTA_MAX_REDIRECT_RULES = 3_000;

export interface Delta {
  rules: DnrRule[];
  /** Domains that did not fit the caps and wait for the next full build. */
  dropped: number;
  count: number;
}

function chunk<T>(list: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Pure: rules for domains that are in the current lists but were not in the build snapshot.
 * Domains already covered by a parent in the snapshot are left out. Ads go first, since a missed
 * ad domain costs the user more than a missed threat domain the sinkhole already blocks.
 */
export function buildDelta(
  current: { ads: readonly string[]; threats: readonly string[] },
  embedded: ReadonlySet<string>,
  options: { maxRules?: number; maxRedirectRules?: number; chunkSize?: number } = {},
): Delta {
  const maxRules = options.maxRules ?? DELTA_MAX_RULES;
  const maxRedirect = options.maxRedirectRules ?? DELTA_MAX_REDIRECT_RULES;
  const size = options.chunkSize ?? CHUNK_SIZE;
  const fresh = (domains: readonly string[]): string[] => domains.filter((d) => !embedded.has(d) && !isCovered(d, embedded));

  const rules: DnrRule[] = [];
  let redirects = 0;
  let dropped = 0;
  let count = 0;
  const nextId = (): number => DELTA_ID_BASE + rules.length;

  for (const domains of chunk(fresh(current.ads), size)) {
    if (rules.length + 1 > maxRules) {
      dropped += domains.length;
      continue;
    }
    rules.push({ id: nextId(), priority: 1, action: { type: 'block' }, condition: { requestDomains: domains, resourceTypes: [...AD_RESOURCE_TYPES] } });
    count += domains.length;
  }
  for (const domains of chunk(fresh(current.threats), size)) {
    if (rules.length + 2 > maxRules || redirects + 1 > maxRedirect) {
      dropped += domains.length;
      continue;
    }
    rules.push({
      id: nextId(),
      priority: 1,
      action: { type: 'redirect', redirect: { extensionPath: THREAT_REDIRECT_PATH } },
      condition: { requestDomains: domains, resourceTypes: [...THREAT_PAGE_TYPES] },
    });
    rules.push({ id: nextId(), priority: 1, action: { type: 'block' }, condition: { requestDomains: domains, resourceTypes: [...THREAT_OTHER_TYPES] } });
    redirects += 1;
    count += domains.length;
  }
  return { rules, dropped, count };
}

/** Read the snapshot written by the last full build. Null when there is none. */
export async function readSnapshot(dataDir: string): Promise<Set<string> | null> {
  try {
    const text = await readFile(join(dataDir, SNAPSHOT_FILE), 'utf8');
    return new Set(text.split('\n').filter((line) => line !== ''));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export interface WriteDeltaResult extends Delta {
  generatedAt: string;
}

/**
 * Compute the delta against the last full build and write `delta.json` and `delta-meta.json`.
 * Without a snapshot there is nothing to compare with, so an empty delta is written.
 */
export async function writeDelta(options: BuildExtensionOptions, now: () => Date = () => new Date()): Promise<WriteDeltaResult> {
  const embedded = await readSnapshot(options.dataDir);
  let delta: Delta = { rules: [], dropped: 0, count: 0 };
  if (embedded !== null) {
    const current = await computeExtensionDomains(options);
    delta = buildDelta(current, embedded);
  }
  const generatedAt = now().toISOString();
  await writeAtomic(join(options.outDir, 'delta.json'), JSON.stringify(delta.rules));
  await writeAtomic(join(options.outDir, 'delta-meta.json'), `${JSON.stringify({ generatedAt, count: delta.rules.length })}\n`);
  return { ...delta, generatedAt };
}
