import { createHash } from 'node:crypto';
import type { SourceConfig, SourceMeta } from './types.js';

export class FetchError extends Error {
  override name = 'FetchError';
}

export interface FetchOptions {
  /** Total time for one URL, including the body. Default 30 s. */
  timeoutMs?: number;
  /** Redirect hops allowed per URL. Default 5. */
  maxRedirects?: number;
  /**
   * Accept http:// URLs. Only tests set this, to reach a local fixture server.
   * The pipeline never sets it, and the config loader rejects http:// URLs anyway.
   */
  allowPlainHttp?: boolean;
  /** Replace global fetch in tests. */
  fetchImpl?: typeof fetch;
}

export type FetchOutcome =
  | { status: 'not-modified'; url: string }
  | {
      status: 'ok';
      url: string;
      text: string;
      sha256: string;
      bytes: number;
      etag?: string;
      lastModified?: string;
    };

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;
const USER_AGENT = 'popblock-lists/0.1';

/**
 * Fetch one source, trying the primary URL first and then each mirror.
 * Redirects are followed by hand so that every hop can be checked against the source's host list.
 */
export async function fetchSource(
  cfg: Pick<SourceConfig, 'urls' | 'maxBytes'>,
  previous: Pick<SourceMeta, 'etag' | 'lastModified'> | undefined,
  options: FetchOptions = {},
): Promise<FetchOutcome> {
  const allowedHosts = new Set(cfg.urls.map((url) => new URL(url).hostname));
  const errors: string[] = [];

  for (const url of cfg.urls) {
    try {
      return await fetchOne(new URL(url), cfg.maxBytes, allowedHosts, previous, options);
    } catch (error) {
      errors.push(`${new URL(url).host}: ${(error as Error).message}`);
    }
  }

  throw new FetchError(`all URLs failed (${errors.join('; ')})`);
}

async function fetchOne(
  start: URL,
  maxBytes: number,
  allowedHosts: Set<string>,
  previous: Pick<SourceMeta, 'etag' | 'lastModified'> | undefined,
  options: FetchOptions,
): Promise<FetchOutcome> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const doFetch = options.fetchImpl ?? fetch;

  let current = start;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    assertAllowed(current, allowedHosts, options.allowPlainHttp === true);

    const headers: Record<string, string> = { 'user-agent': USER_AGENT };
    if (hop === 0 && previous?.etag) headers['if-none-match'] = previous.etag;
    if (hop === 0 && previous?.lastModified) headers['if-modified-since'] = previous.lastModified;

    const response = await doFetch(current, {
      redirect: 'manual',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status === 304) {
      await response.body?.cancel();
      return { status: 'not-modified', url: current.href };
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location) throw new FetchError(`redirect ${response.status} without a Location header`);
      current = new URL(location, current);
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel();
      throw new FetchError(`HTTP ${response.status}`);
    }

    return await readCapped(response, maxBytes, current);
  }

  throw new FetchError(`more than ${maxRedirects} redirects`);
}

function assertAllowed(url: URL, allowedHosts: Set<string>, allowPlainHttp: boolean): void {
  if (url.protocol !== 'https:' && !(allowPlainHttp && url.protocol === 'http:')) {
    throw new FetchError(`refusing non-https URL ${url.protocol}//${url.host}`);
  }
  if (!allowedHosts.has(url.hostname)) {
    throw new FetchError(`redirect to ${url.hostname} is not an allowed host`);
  }
}

async function readCapped(response: Response, maxBytes: number, url: URL): Promise<FetchOutcome> {
  if (!response.body) throw new FetchError('empty response body');

  const reader: ReadableStreamDefaultReader<Uint8Array> = response.body.getReader();
  const chunks: Uint8Array[] = [];
  const hash = createHash('sha256');
  let size = 0;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new FetchError(`response exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
    hash.update(value);
  }

  const bytes = Buffer.concat(chunks);
  const text = new TextDecoder('utf-8').decode(bytes);

  return {
    status: 'ok',
    url: url.href,
    text,
    sha256: hash.digest('hex'),
    bytes: size,
    etag: response.headers.get('etag') ?? undefined,
    lastModified: response.headers.get('last-modified') ?? undefined,
  };
}
