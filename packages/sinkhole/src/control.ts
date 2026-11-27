import { timingSafeEqual } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { normaliseDomain } from '@popblock/lists';
import { HEALTH_NAME } from './packet.js';
import type { SinkholeState } from './state.js';
import { MAX_PAUSE_MINUTES } from './state.js';

export interface ControlOptions {
  port: number;
  token: string;
  /** Chrome extension ID allowed to call the API. Null means no extension is configured yet. */
  extensionId: string | null;
  state: SinkholeState;
  /** Directory for user allow.txt, or undefined when there is none. */
  listsDir?: string;
  /** Run the list pipeline now. */
  rebuild: () => Promise<unknown>;
  /** Reported in /status. */
  version: string;
  listCount: () => number;
  now?: () => number;
}

const MAX_BODY_BYTES = 4 * 1024;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Constant-time comparison of two strings. Different lengths return false without a timing leak on content. */
export function tokenMatches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function send(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(`${JSON.stringify(body)}\n`);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body too large');
    chunks.push(buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400, 'body is not valid JSON');
  }
}

/**
 * Local HTTP control API for the extension and the PowerShell helper. It listens on 127.0.0.1 only,
 * needs a bearer token, and rejects any request whose Origin is not the configured extension.
 */
export class ControlApi {
  private server: Server | null = null;
  private readonly startedAt: number;
  private readonly now: () => number;

  constructor(private readonly options: ControlOptions) {
    this.now = options.now ?? Date.now;
    this.startedAt = this.now();
  }

  /** Port the API is listening on. Valid after start(). */
  get port(): number {
    const address = this.server?.address();
    if (!address || typeof address === 'string') throw new Error('control API is not listening');
    return address.port;
  }

  start(): Promise<void> {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch((error: unknown) => {
        if (error instanceof HttpError) {
          send(res, error.status, { error: error.message });
        } else {
          send(res, 500, { error: 'internal error' });
        }
      });
    });
    return new Promise((resolve, reject) => {
      this.server?.once('error', reject);
      this.server?.listen(this.options.port, '127.0.0.1', () => resolve());
    });
  }

  stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return Promise.resolve();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = req.headers.origin;
    if (origin !== undefined) {
      const allowed = this.options.extensionId !== null && origin === `chrome-extension://${this.options.extensionId}`;
      if (!allowed) throw new HttpError(403, 'origin not allowed');
    }

    const auth = req.headers.authorization ?? '';
    const presented = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!tokenMatches(presented, this.options.token)) {
      throw new HttpError(401, 'missing or invalid token');
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const route = `${req.method ?? 'GET'} ${url.pathname}`;

    switch (route) {
      case 'GET /status':
        return send(res, 200, this.status());
      case 'GET /blocked/recent':
        return send(res, 200, { names: [...this.options.state.recentBlocked()] });
      case 'POST /pause':
        return this.pause(req, res);
      case 'POST /resume':
        this.options.state.resume();
        return send(res, 200, this.status());
      case 'POST /allow':
        return this.allow(req, res);
      case 'POST /update':
        void this.options.rebuild().catch(() => undefined);
        return send(res, 202, { accepted: true });
      default:
        throw new HttpError(404, 'not found');
    }
  }

  private status(): Record<string, unknown> {
    const { state } = this.options;
    const now = this.now();
    return {
      version: this.options.version,
      listCount: this.options.listCount(),
      listUpdatedAt: state.listUpdatedAt,
      paused: state.isPaused(now),
      pausedUntil: state.isPaused(now) ? new Date(state.pausedUntil).toISOString() : null,
      upstreamOk: state.upstreamOk,
      counters: { ...state.counters },
      uptimeS: Math.floor((now - this.startedAt) / 1000),
      healthName: HEALTH_NAME,
    };
  }

  private async pause(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const minutes = (body as { minutes?: unknown }).minutes;
    if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > MAX_PAUSE_MINUTES) {
      throw new HttpError(400, `minutes must be an integer from 1 to ${MAX_PAUSE_MINUTES}`);
    }
    this.options.state.pause(minutes, this.now());
    send(res, 200, this.status());
  }

  private async allow(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const raw = (body as { domain?: unknown }).domain;
    const domain = typeof raw === 'string' ? normaliseDomain(raw) : null;
    if (domain === null) throw new HttpError(400, 'domain is not a valid hostname');
    if (!this.options.listsDir) throw new HttpError(409, 'no user lists directory is configured');

    await mkdir(this.options.listsDir, { recursive: true });
    await appendFile(join(this.options.listsDir, 'allow.txt'), `${domain}\n`, 'utf8');
    // The rebuild takes around 12 s on the real feeds, so it runs in the background.
    void this.options.rebuild().catch(() => undefined);
    send(res, 202, { allowed: domain, takesEffectAfterUpdate: true });
  }
}
