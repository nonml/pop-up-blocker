import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export interface SinkholeConfig {
  /** IPv4 loopback address to bind for DNS. */
  listen4: string;
  /** IPv6 loopback address to bind for DNS. */
  listen6: string;
  /** DNS port on both listeners. 53 in production; tests use high ports. */
  dnsPort: number;
  upstream: {
    /** https URL of the DoH endpoint. Its hostname is the TLS server name. */
    url: string;
    /** Fixed IP addresses to connect to, so the service never resolves its own upstream. */
    bootstrapIps: string[];
    /** Extra trusted CA certificate PEM. Tests only. */
    ca?: string;
  };
  /** Original DHCP or static DNS servers, used for local names and pause mode. */
  localForwarders: string[];
  /** Maximum cached answers. */
  cacheMax: number;
  /** Local control API port on 127.0.0.1. */
  controlPort: number;
  /** Chrome extension ID allowed to call the control API, or null when not yet installed. */
  extensionId: string | null;
  /** Daily list update window, in local hours. The start is inclusive and the end is exclusive. */
  updateWindow: { startHour: number; endHour: number };
  /** Directory holding blocklist.txt and blocklist.meta.json. */
  dataDir: string;
  /** Directory with the repo defaults: sources.json, allow.txt, deny.txt, protected.txt. */
  configDir: string;
  /** Optional user lists directory (allow.txt and deny.txt), merged on top of the repo defaults. */
  listsDir?: string;
  /** Optional extension rules directory. When set, each update also writes the daily delta there. */
  extensionDir?: string;
  /** File holding the control API bearer token (32 random bytes, hex). */
  tokenFile: string;
  /** Directory for the rotated service log. */
  logDir: string;
}

export const DEFAULT_CONFIG: SinkholeConfig = {
  listen4: '127.0.0.1',
  listen6: '::1',
  dnsPort: 53,
  upstream: {
    url: 'https://dns.quad9.net/dns-query',
    bootstrapIps: ['9.9.9.9', '149.112.112.112'],
  },
  localForwarders: [],
  cacheMax: 50_000,
  controlPort: 5380,
  extensionId: null,
  updateWindow: { startHour: 3, endHour: 5 },
  dataDir: '.cache/data',
  configDir: 'config',
  tokenFile: 'control.token',
  logDir: 'logs',
};

const EXTENSION_ID_RE = /^[a-p]{32}$/;

function fail(message: string): never {
  throw new ConfigError(message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asInt(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    fail(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function asIp(value: unknown, name: string): string {
  if (typeof value !== 'string' || isIP(value) === 0) fail(`${name} must be an IP address`);
  return value;
}

function asIpList(value: unknown, name: string): string[] {
  if (!Array.isArray(value)) fail(`${name} must be an array of IP addresses`);
  return value.map((item, i) => asIp(item, `${name}[${i}]`));
}

/**
 * Validate a parsed config object and fill in defaults for missing keys.
 * Unknown keys are rejected, so typos fail loudly instead of being ignored.
 */
export function parseConfig(value: unknown): SinkholeConfig {
  if (!isObject(value)) fail('config must be a JSON object');

  const known = new Set(Object.keys(DEFAULT_CONFIG));
  for (const key of Object.keys(value)) {
    if (!known.has(key)) fail(`unknown config key: ${key}`);
  }

  const merged: Record<string, unknown> = { ...DEFAULT_CONFIG, ...value };

  const upstreamIn = merged.upstream;
  if (!isObject(upstreamIn)) fail('upstream must be an object');
  const upstreamUrl = upstreamIn.url ?? DEFAULT_CONFIG.upstream.url;
  if (typeof upstreamUrl !== 'string') fail('upstream.url must be a string');
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(upstreamUrl);
  } catch {
    fail(`upstream.url is not a valid URL: ${upstreamUrl}`);
  }
  if (parsedUrl.protocol !== 'https:') fail('upstream.url must be https');
  const bootstrapIps = asIpList(upstreamIn.bootstrapIps ?? DEFAULT_CONFIG.upstream.bootstrapIps, 'upstream.bootstrapIps');
  if (bootstrapIps.length === 0) fail('upstream.bootstrapIps must not be empty');
  if (upstreamIn.ca !== undefined && typeof upstreamIn.ca !== 'string') fail('upstream.ca must be a PEM string');

  const updateIn = merged.updateWindow;
  if (!isObject(updateIn)) fail('updateWindow must be an object');
  const startHour = asInt(updateIn.startHour, 'updateWindow.startHour', 0, 23);
  const endHour = asInt(updateIn.endHour, 'updateWindow.endHour', 0, 24);
  if (endHour <= startHour) fail('updateWindow.endHour must be after startHour');

  let extensionId: string | null = null;
  if (merged.extensionId !== null) {
    if (typeof merged.extensionId !== 'string' || !EXTENSION_ID_RE.test(merged.extensionId)) {
      fail('extensionId must be null or a 32-character Chrome extension ID');
    }
    extensionId = merged.extensionId;
  }

  for (const key of ['dataDir', 'configDir', 'tokenFile', 'logDir'] as const) {
    const value = merged[key];
    if (typeof value !== 'string' || value.length === 0) fail(`${key} must be a non-empty string`);
  }
  if (merged.extensionDir !== undefined && (typeof merged.extensionDir !== 'string' || merged.extensionDir.length === 0)) {
    fail('extensionDir must be a non-empty string when present');
  }
  if (merged.listsDir !== undefined && (typeof merged.listsDir !== 'string' || merged.listsDir.length === 0)) {
    fail('listsDir must be a non-empty string when present');
  }

  return {
    listen4: asIp(merged.listen4, 'listen4'),
    listen6: asIp(merged.listen6, 'listen6'),
    dnsPort: asInt(merged.dnsPort, 'dnsPort', 1, 65_535),
    upstream: {
      url: parsedUrl.href,
      bootstrapIps,
      ...(typeof upstreamIn.ca === "string" ? { ca: upstreamIn.ca } : {}),
    },
    localForwarders: asIpList(merged.localForwarders, 'localForwarders'),
    cacheMax: asInt(merged.cacheMax, 'cacheMax', 1, 1_000_000),
    controlPort: asInt(merged.controlPort, 'controlPort', 1, 65_535),
    extensionId,
    updateWindow: { startHour, endHour },
    dataDir: merged.dataDir as string,
    configDir: merged.configDir as string,
    ...(typeof merged.listsDir === 'string' ? { listsDir: merged.listsDir } : {}),
    ...(typeof merged.extensionDir === 'string' ? { extensionDir: merged.extensionDir } : {}),
    tokenFile: merged.tokenFile as string,
    logDir: merged.logDir as string,
  };
}

export async function loadConfig(file: string): Promise<SinkholeConfig> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    throw new ConfigError(`cannot read ${file}: ${(error as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${file} is not valid JSON: ${(error as Error).message}`);
  }
  return parseConfig(json);
}
