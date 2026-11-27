#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { DnsCache } from './cache.js';
import { ConfigError, loadConfig, type SinkholeConfig } from './config.js';
import { DohClient } from './doh.js';
import { createLogger, type Logger } from './log.js';
import { ControlApi } from './control.js';
import { Matcher } from './matcher.js';
import { PortInUseError, DnsServer } from './server.js';
import { loadList, MatcherHolder, Reloader } from './reload.js';
import { Resolver } from './resolver.js';
import { SinkholeState } from './state.js';

const execFileAsync = promisify(execFile);

/** Exit code when port 53 (or the configured DNS port) is already taken. */
export const EXIT_PORT_IN_USE = 10;
/** Exit code for a missing or invalid config or token. */
export const EXIT_CONFIG = 11;

const VERSION = '0.1.0';
const TOKEN_RE = /^[0-9a-f]{64}$/;

function argValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index === -1 ? undefined : argv[index + 1];
}

function defaultConfigPath(): string {
  const programData = process.env.ProgramData;
  return programData ? join(programData, 'PopBlock', 'config.json') : 'config.json';
}

/** Flush the Windows DNS client cache after a list swap. Other platforms are a no-op. */
async function flushDns(): Promise<void> {
  if (process.platform !== 'win32') return;
  await execFileAsync('ipconfig', ['/flushdns'], { windowsHide: true });
}

async function readToken(file: string): Promise<string> {
  const token = (await readFile(file, 'utf8')).trim();
  if (!TOKEN_RE.test(token)) throw new ConfigError(`${file} must hold 64 lowercase hex characters`);
  return token;
}

async function run(config: SinkholeConfig, logger: Logger): Promise<number> {
  const token = await readToken(config.tokenFile);

  const initial = await loadList(config.dataDir);
  const holder = new MatcherHolder(initial?.matcher ?? Matcher.fromDomains([]));
  const state = new SinkholeState();
  if (initial) {
    state.listCount = initial.count;
    state.listUpdatedAt = initial.generatedAt;
  } else {
    logger.info('no blocklist yet; the first update will create it');
  }

  const cache = new DnsCache(config.cacheMax);
  const upstream = new DohClient({
    url: config.upstream.url,
    bootstrapIps: config.upstream.bootstrapIps,
    ...(config.upstream.ca ? { ca: config.upstream.ca } : {}),
  });
  const resolver = new Resolver({
    matcher: () => holder.current,
    cache,
    upstream,
    localForwarders: config.localForwarders,
    state,
  });

  const server = new DnsServer({
    listen4: config.listen4,
    listen6: config.listen6,
    port: config.dnsPort,
    resolver,
    log: (message) => logger.info(message),
  });

  try {
    await server.start();
  } catch (error) {
    if (error instanceof PortInUseError) {
      logger.error(`${error.message}. Another program is holding this port.`);
      return EXIT_PORT_IN_USE;
    }
    throw error;
  }

  const reloader = new Reloader({
    config,
    holder,
    cache,
    state,
    flushDns,
    log: (message) => logger.info(message),
  });

  const control = new ControlApi({
    port: config.controlPort,
    token,
    extensionId: config.extensionId,
    state,
    ...(config.listsDir ? { listsDir: config.listsDir } : {}),
    rebuild: () => reloader.rebuild(),
    version: VERSION,
    listCount: () => state.listCount,
  });
  await control.start();
  await reloader.start();
  logger.info(`ready: DNS on ${config.listen4}:${config.dnsPort} and [${config.listen6}]:${config.dnsPort}, control on 127.0.0.1:${config.controlPort}`);

  await new Promise<void>((resolve) => {
    const stop = (signal: string): void => {
      logger.info(`received ${signal}, shutting down`);
      resolve();
    };
    process.once('SIGINT', () => stop('SIGINT'));
    process.once('SIGTERM', () => stop('SIGTERM'));
  });

  reloader.stop();
  await control.stop();
  await server.stop();
  upstream.close();
  await logger.flush();
  return 0;
}

async function main(argv: readonly string[]): Promise<number> {
  const configPath = argValue(argv, '--config') ?? defaultConfigPath();

  let config: SinkholeConfig;
  try {
    config = await loadConfig(configPath);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`invalid config: ${error.message}\n`);
      return EXIT_CONFIG;
    }
    throw error;
  }

  const logger = await createLogger(config.logDir);
  process.on('unhandledRejection', (reason) => {
    logger.error(`unhandled rejection: ${(reason as Error)?.stack ?? String(reason)}`);
  });

  logger.info(`starting popblock-sinkhole ${VERSION} with ${configPath}`);
  try {
    return await run(config, logger);
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error(`invalid configuration: ${error.message}`);
      return EXIT_CONFIG;
    }
    logger.error(`fatal: ${(error as Error).stack ?? String(error)}`);
    await logger.flush();
    return 1;
  }
}

// Only run when executed directly, so tests can import the module without starting a service.
const invokedDirectly = process.argv[1] !== undefined && /main\.(c|m)?js$|main\.ts$/.test(process.argv[1]);
if (invokedDirectly) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`unexpected error: ${(error as Error).stack ?? String(error)}\n`);
      process.exitCode = 1;
    },
  );
}

export { main };
