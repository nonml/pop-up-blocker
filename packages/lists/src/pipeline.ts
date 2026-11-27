import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fetchSource, type FetchOptions } from './fetch.js';
import { parseList } from './parse.js';
import { merge } from './merge.js';
import { readLastGood, writeAtomic, writeLastGood } from './store.js';
import { loadSources } from './sources.js';
import type { PipelineResult, SourceConfig, SourceMeta, SourceReport, SourcesFile } from './types.js';
import { validateSource } from './validate.js';

export interface PipelineOptions {
  /** Directory holding sources.json, allow.txt, deny.txt and protected.txt (repo defaults). */
  configDir: string;
  /** Directory for last-good copies and the output blocklist. */
  dataDir: string;
  /** Optional user lists directory with allow.txt and deny.txt, merged on top of the repo defaults. */
  listsDir?: string;
  /** Skip the network and use last-good copies only. */
  offline?: boolean;
  /** Replace the sources file. Tests use this to point at a local fixture server. */
  sources?: SourcesFile;
  fetchOptions?: FetchOptions;
  now?: () => Date;
  log?: (message: string) => void;
}

export class NoUsableSourceError extends Error {
  override name = 'NoUsableSourceError';
}

export async function readDomainFile(file: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return parseList(text, 'domains').domains;
}

async function readUserAndRepoList(configDir: string, listsDir: string | undefined, name: string): Promise<string[]> {
  const repo = await readDomainFile(join(configDir, name));
  const user = listsDir ? await readDomainFile(join(listsDir, name)) : [];
  return [...repo, ...user];
}

export interface Policy {
  allow: string[];
  deny: string[];
  protected: string[];
}

/** Repo defaults merged with the optional user lists, the same way runUpdate reads them. */
export async function readPolicy(configDir: string, listsDir?: string): Promise<Policy> {
  return {
    allow: await readUserAndRepoList(configDir, listsDir, "allow.txt"),
    deny: await readUserAndRepoList(configDir, listsDir, "deny.txt"),
    protected: await readDomainFile(join(configDir, "protected.txt")),
  };
}

interface SourceOutcome {
  domains: string[];
  report: SourceReport;
}

function reportOnly(id: string, status: SourceReport['status'], reason?: string): SourceOutcome {
  return { domains: [], report: { id, status, count: 0, ...(reason ? { reason } : {}) } };
}

async function resolveSource(
  cfg: SourceConfig,
  dataDir: string,
  options: PipelineOptions,
  now: Date,
  log: (message: string) => void,
): Promise<SourceOutcome> {
  const last = await readLastGood(dataDir, cfg.id);
  const fallback = (status: 'kept-last-good' | 'offline', reason: string): SourceOutcome => {
    if (!last) return reportOnly(cfg.id, 'failed', `${reason}; no last good copy`);
    const parsed = parseList(last.text, cfg.format);
    log(`${cfg.id}: ${reason}; keeping last good copy (${parsed.domains.length} entries)`);
    return {
      domains: parsed.domains,
      report: { id: cfg.id, status, count: parsed.domains.length, reason },
    };
  };

  if (options.offline) {
    return fallback('offline', 'offline mode');
  }

  try {
    const outcome = await fetchSource(cfg, last?.meta, options.fetchOptions);

    if (outcome.status === 'not-modified') {
      if (!last) return reportOnly(cfg.id, 'failed', 'server says not modified but no local copy exists');
      const parsed = parseList(last.text, cfg.format);
      return {
        domains: parsed.domains,
        report: { id: cfg.id, status: 'not-modified', count: parsed.domains.length },
      };
    }

    const parsed = parseList(outcome.text, cfg.format);
    const verdict = validateSource(parsed, cfg, last?.meta.count);
    if (!verdict.ok) {
      return fallback('kept-last-good', `rejected new copy: ${verdict.reason}`);
    }

    const meta: SourceMeta = {
      id: cfg.id,
      sha256: outcome.sha256,
      fetchedAt: now.toISOString(),
      count: parsed.domains.length,
      url: outcome.url,
      ...(outcome.etag ? { etag: outcome.etag } : {}),
      ...(outcome.lastModified ? { lastModified: outcome.lastModified } : {}),
    };
    await writeLastGood(dataDir, cfg.id, outcome.text, meta);
    log(`${cfg.id}: updated, ${parsed.domains.length} entries (${parsed.invalid} invalid lines)`);

    return {
      domains: parsed.domains,
      report: { id: cfg.id, status: 'updated', count: parsed.domains.length },
    };
  } catch (error) {
    return fallback('kept-last-good', `download failed (${(error as Error).message})`);
  }
}

/**
 * Run the full pipeline: fetch or reuse each source, validate, merge with the allow, deny and
 * protected lists, then write `blocklist.txt` and `blocklist.meta.json` atomically.
 * Throws NoUsableSourceError when no source has any data at all.
 */
export async function runUpdate(options: PipelineOptions): Promise<PipelineResult> {
  const log = options.log ?? (() => undefined);
  const now = options.now ?? (() => new Date());
  const startedAt = now();

  const sourcesFile = options.sources ?? (await loadSources(join(options.configDir, 'sources.json')));
  const deny = await readUserAndRepoList(options.configDir, options.listsDir, 'deny.txt');
  const allow = await readUserAndRepoList(options.configDir, options.listsDir, 'allow.txt');
  const protectedList = await readDomainFile(join(options.configDir, 'protected.txt'));

  const outcomes: SourceOutcome[] = [];
  for (const cfg of sourcesFile.sources) {
    const outcome = await resolveSource(cfg, options.dataDir, options, startedAt, log);
    if (outcome.report.status === 'failed') {
      log(`${cfg.id}: failed (${outcome.report.reason ?? 'unknown reason'})`);
    }
    outcomes.push(outcome);
  }

  const usable = outcomes.filter((outcome) => outcome.domains.length > 0);
  if (usable.length === 0) {
    throw new NoUsableSourceError('no source produced any domains; nothing to write');
  }

  const { domains, blockedAncestorAllows } = merge({
    sources: outcomes.map((outcome) => outcome.domains),
    deny,
    allow,
    protected: protectedList,
  });

  if (blockedAncestorAllows.length > 0) {
    log(`${blockedAncestorAllows.length} allow entries sit under a blocked ancestor and need the matcher's allow-first check`);
  }

  const blocklistPath = join(options.dataDir, 'blocklist.txt');
  await writeAtomic(blocklistPath, domains.length > 0 ? `${domains.join('\n')}\n` : '');
  await writeAtomic(
    join(options.dataDir, 'blocklist.meta.json'),
    `${JSON.stringify(
      {
        generatedAt: startedAt.toISOString(),
        count: domains.length,
        sources: outcomes.map((outcome) => outcome.report),
        blockedAncestorAllows,
      },
      null,
      2,
    )}\n`,
  );

  log(`wrote ${domains.length} domains to ${blocklistPath}`);
  return {
    blocklistPath,
    count: domains.length,
    sources: outcomes.map((outcome) => outcome.report),
    blockedAncestorAllows,
  };
}
