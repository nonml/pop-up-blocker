#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildExtensionRules, type BuildExtensionSummary } from './extension-build.js';
import { writeDelta } from './delta.js';
import { emitPslModule, fetchPsl, parsePsl, validatePsl } from './psl.js';
import { readDomainFile, NoUsableSourceError, runUpdate } from './pipeline.js';
import { ConfigError } from './sources.js';

const USAGE = `Usage:
  popblock-lists update    [--data <dir>] [--config <dir>] [--lists <dir>] [--offline]
  popblock-lists build-dnr [--data <dir>] [--config <dir>] [--lists <dir>] [--out <dir>]
  popblock-lists build-delta [--data <dir>] [--config <dir>] [--lists <dir>] [--out <dir>]
  popblock-lists psl       [--config <dir>] [--out <file>]

  --data <dir>    last-good copies and blocklist.txt (default .cache/data)
  --config <dir>  repo defaults: sources.json, allow.txt, deny.txt, protected.txt (default: repo config/)
  --lists <dir>   user allow.txt and deny.txt, merged on top of the repo defaults (optional)
  --out <path>    build-dnr: rules directory (default extension/rules)
                  psl: module file (default extension/lib/psl-data.js)
  --offline       update only: use last-good copies, no network`;

/** Repo root, resolved from this file: packages/lists/{src,dist} → ../../.. */
const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const DEFAULT_CONFIG = join(REPO_ROOT, 'config');

interface Args {
  command: string;
  data: string;
  config: string;
  lists: string | undefined;
  out: string | undefined;
  offline: boolean;
}

function parseArgs(argv: string[]): Args {
  const [command = '', ...rest] = argv;
  const args: Args = {
    command,
    data: '.cache/data',
    config: DEFAULT_CONFIG,
    lists: undefined,
    out: undefined,
    offline: false,
  };

  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    const value = (): string => {
      const next = rest[++i];
      if (next === undefined || next.startsWith('--')) throw new Error(`${flag} needs a value`);
      return next;
    };
    switch (flag) {
      case '--data':
        args.data = resolve(value());
        break;
      case '--config':
        args.config = resolve(value());
        break;
      case '--lists':
        args.lists = resolve(value());
        break;
      case '--out':
        args.out = resolve(value());
        break;
      case '--offline':
        args.offline = true;
        break;
      default:
        throw new Error(`unknown argument: ${flag ?? ''}`);
    }
  }
  return args;
}

function log(message: string): void {
  process.stderr.write(`${message}\n`);
}

async function runUpdateCommand(args: Args): Promise<number> {
  const listsDir = args.lists && existsSync(args.lists) ? args.lists : undefined;
  if (args.lists && !listsDir) {
    log(`warning: lists directory ${args.lists} does not exist; using repo defaults only`);
  }

  const result = await runUpdate({
    configDir: args.config,
    dataDir: args.data,
    ...(listsDir ? { listsDir } : {}),
    offline: args.offline,
    log,
  });
  for (const source of result.sources) {
    const reason = source.reason ? ` (${source.reason})` : '';
    process.stdout.write(`${source.id}\t${source.status}\t${source.count}${reason}\n`);
  }
  process.stdout.write(`total\t${result.count}\t${result.blocklistPath}\n`);
  return 0;
}

function describeBuild(summary: BuildExtensionSummary): string {
  const lines = [
    `ads\t${summary.rulesets.ads.length} rules\t${summary.adsDomains} domains\t${summary.bytes.ads} bytes`,
    `threats\t${summary.rulesets.threats.length} rules\t${summary.threatDomainsKept} of ${summary.threatDomainsTotal} domains\t${summary.bytes.threats} bytes`,
  ];
  if (summary.threatDomainsSkipped > 0) {
    lines.push(`note: ${summary.threatDomainsSkipped} threat domains exceed the extension budget and are left to the sinkhole`);
  }
  if (summary.missingSources.length > 0) {
    lines.push(`warning: no last-good copy for ${summary.missingSources.join(', ')}; run update first`);
  }
  return lines.join('\n');
}

async function runBuildDnrCommand(args: Args): Promise<number> {
  const outDir = args.out ?? join(REPO_ROOT, 'extension', 'rules');
  const listsDir = args.lists && existsSync(args.lists) ? args.lists : undefined;
  await mkdir(outDir, { recursive: true });
  const summary = await buildExtensionRules({ configDir: args.config, dataDir: args.data, ...(listsDir ? { listsDir } : {}), outDir });
  process.stdout.write(`${describeBuild(summary)}\n`);
  return 0;
}

async function runBuildDeltaCommand(args: Args): Promise<number> {
  const outDir = args.out ?? join(REPO_ROOT, 'extension', 'rules');
  const listsDir = args.lists && existsSync(args.lists) ? args.lists : undefined;
  await mkdir(outDir, { recursive: true });
  const delta = await writeDelta({ configDir: args.config, dataDir: args.data, ...(listsDir ? { listsDir } : {}), outDir });
  process.stdout.write(`delta: ${delta.count} domains, ${delta.rules.length} rules, ${delta.dropped} dropped\n`);
  return 0;
}

async function runPslCommand(args: Args): Promise<number> {
  const outFile = args.out ?? join(REPO_ROOT, 'extension', 'lib', 'psl-data.js');
  const data = parsePsl(await fetchPsl());
  validatePsl(data);
  // Protected-list domains are the shared hosts. Their pages are keyed by host plus first path segment.
  const sharedHosts = await readDomainFile(join(args.config, 'protected.txt'));
  await mkdir(dirname(outFile), { recursive: true });
  await writeFile(outFile, emitPslModule(data, sharedHosts), 'utf8');
  process.stdout.write(`psl\t${data.rules.length} rules\t${data.wildcards.length} wildcards\t${data.exceptions.length} exceptions\t${outFile}\n`);
  return 0;
}

async function main(argv: string[]): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${USAGE}\n`);
    return 2;
  }

  try {
    switch (args.command) {
      case 'update':
        return await runUpdateCommand(args);
      case 'build-dnr':
        return await runBuildDnrCommand(args);
      case 'build-delta':
        return await runBuildDeltaCommand(args);
      case 'psl':
        return await runPslCommand(args);
      case '':
      case '--help':
        process.stdout.write(`${USAGE}\n`);
        return 0;
      default:
        process.stderr.write(`${USAGE}\n`);
        return 2;
    }
  } catch (error) {
    if (error instanceof ConfigError || error instanceof NoUsableSourceError) {
      process.stderr.write(`error: ${error.message}\n`);
      return 1;
    }
    if (error instanceof Error && error.name === 'BudgetError') {
      process.stderr.write(`error: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`unexpected error: ${(error as Error).stack ?? String(error)}\n`);
    process.exitCode = 1;
  },
);
