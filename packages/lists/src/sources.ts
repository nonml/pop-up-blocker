import { readFile } from 'node:fs/promises';
import type { SourceCategory, SourceConfig, SourceFormat, SourcesFile } from './types.js';

export class ConfigError extends Error {
  override name = 'ConfigError';
}

const ID_RE = /^[a-z0-9-]+$/;
const FORMATS: readonly SourceFormat[] = ['domains', 'hosts'];
const CATEGORIES: readonly SourceCategory[] = ['ads', 'threat'];
const MAX_BYTES_LIMIT = 256 * 1024 * 1024;

function fail(where: string, message: string): never {
  throw new ConfigError(`${where}: ${message}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateSource(value: unknown, index: number): SourceConfig {
  const where = `sources[${index}]`;
  if (!isObject(value)) fail(where, 'must be an object');

  const { id, urls, format, maxBytes, minEntries, category, license, notes } = value;

  if (typeof id !== 'string' || !ID_RE.test(id)) fail(where, 'id must be lowercase letters, digits or hyphens');
  const at = `${where} (${id})`;

  if (!Array.isArray(urls) || urls.length === 0) fail(at, 'urls must be a non-empty array');
  for (const url of urls) {
    if (typeof url !== 'string') fail(at, 'every url must be a string');
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      fail(at, `url is not a valid URL: ${url}`);
    }
    if (parsed.protocol !== 'https:') fail(at, `url must be https: ${url}`);
  }

  if (typeof format !== 'string' || !FORMATS.includes(format as SourceFormat)) {
    fail(at, `format must be one of ${FORMATS.join(', ')}`);
  }
  if (typeof category !== 'string' || !CATEGORIES.includes(category as SourceCategory)) {
    fail(at, `category must be one of ${CATEGORIES.join(', ')}`);
  }
  if (typeof maxBytes !== 'number' || !Number.isInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_BYTES_LIMIT) {
    fail(at, `maxBytes must be an integer between 1 and ${MAX_BYTES_LIMIT}`);
  }
  if (typeof minEntries !== 'number' || !Number.isInteger(minEntries) || minEntries < 0) {
    fail(at, 'minEntries must be a non-negative integer');
  }
  if (typeof license !== 'string' || license.length === 0) fail(at, 'license must be a non-empty string');
  if (notes !== undefined && typeof notes !== 'string') fail(at, 'notes must be a string when present');

  return {
    id,
    urls: urls as string[],
    format: format as SourceFormat,
    maxBytes,
    minEntries,
    category: category as SourceCategory,
    license,
    ...(notes !== undefined ? { notes } : {}),
  };
}

/** Validate an already-parsed JSON value against the sources schema. Throws ConfigError. */
export function parseSourcesFile(value: unknown): SourcesFile {
  if (!isObject(value)) fail('sources.json', 'must be an object');
  if (value.schemaVersion !== 1) fail('sources.json', 'schemaVersion must be 1');
  if (!Array.isArray(value.sources) || value.sources.length === 0) {
    fail('sources.json', 'sources must be a non-empty array');
  }

  const sources = value.sources.map((entry, index) => validateSource(entry, index));
  const ids = new Set<string>();
  for (const source of sources) {
    if (ids.has(source.id)) fail('sources.json', `duplicate source id ${source.id}`);
    ids.add(source.id);
  }
  return { schemaVersion: 1, sources };
}

export async function loadSources(file: string): Promise<SourcesFile> {
  const text = await readFile(file, 'utf8');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`${file}: invalid JSON (${(error as Error).message})`);
  }
  return parseSourcesFile(json);
}
