import { connect as connectHttp2, type ClientHttp2Session } from 'node:http2';
import { connect as connectTls } from 'node:tls';

export class DohError extends Error {
  override name = 'DohError';
}

export interface DohOptions {
  /** https URL of the endpoint. Its hostname is the TLS server name and its port is used for the connection. */
  url: string;
  /** IP addresses to try, in order. The first is used first, and the rest are alternates. */
  bootstrapIps: string[];
  /** Extra trusted CA certificate PEM. Tests only. */
  ca?: string;
  /** Per-query timeout in ms. Default 3000. */
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 3_000;
const DNS_MESSAGE = 'application/dns-message';

/**
 * DNS-over-HTTPS client (RFC 8484, POST). Connects to a fixed IP with the endpoint's hostname as
 * SNI, so the service never resolves its own upstream through the system resolver.
 */
export class DohClient {
  private session: ClientHttp2Session | null = null;
  private ipIndex = 0;
  private readonly url: URL;
  private readonly timeoutMs: number;

  constructor(private readonly options: DohOptions) {
    if (options.bootstrapIps.length === 0) throw new DohError('no bootstrap IPs configured');
    this.url = new URL(options.url);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Send one wire-format DNS query and return the wire-format response.
   * Tries the current IP, then the alternate, and throws DohError if both fail.
   */
  async query(wire: Buffer): Promise<Buffer> {
    try {
      return await this.queryOnce(wire);
    } catch (firstError) {
      this.dropSession();
      this.ipIndex = (this.ipIndex + 1) % this.options.bootstrapIps.length;
      try {
        return await this.queryOnce(wire);
      } catch (secondError) {
        this.dropSession();
        throw new DohError(`upstream failed: ${(firstError as Error).message}; retry: ${(secondError as Error).message}`);
      }
    }
  }

  close(): void {
    this.dropSession();
  }

  private dropSession(): void {
    if (this.session && !this.session.closed) this.session.close();
    this.session = null;
  }

  private getSession(): ClientHttp2Session {
    if (this.session && !this.session.closed && !this.session.destroyed) return this.session;

    const ip = this.options.bootstrapIps[this.ipIndex] ?? this.options.bootstrapIps[0];
    const port = Number(this.url.port) || 443;
    const servername = this.url.hostname;
    const { ca } = this.options;

    const session = connectHttp2(`https://${servername}:${port}`, {
      createConnection: () =>
        connectTls({
          host: ip,
          port,
          servername,
          ALPNProtocols: ['h2'],
          ...(ca ? { ca } : {}),
        }),
    });

    session.on('error', () => {
      this.dropSession();
    });
    session.on('goaway', () => {
      this.dropSession();
    });
    this.session = session;
    return session;
  }

  private queryOnce(wire: Buffer): Promise<Buffer> {
    const session = this.getSession();

    return new Promise<Buffer>((resolve, reject) => {
      const request = session.request({
        ':method': 'POST',
        ':path': this.url.pathname + this.url.search,
        'content-type': DNS_MESSAGE,
        accept: DNS_MESSAGE,
        'content-length': wire.length,
      });

      const chunks: Buffer[] = [];
      let status = 0;
      let settled = false;

      const finish = (error: Error | null, value?: Buffer): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          request.close();
          reject(error);
        } else {
          resolve(value ?? Buffer.alloc(0));
        }
      };

      const timer = setTimeout(() => {
        finish(new DohError(`timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);

      request.on('response', (headers) => {
        status = Number(headers[':status'] ?? 0);
      });
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('error', (error) => finish(error));
      request.on('end', () => {
        if (status !== 200) {
          finish(new DohError(`HTTP ${status} from upstream`));
          return;
        }
        const body = Buffer.concat(chunks);
        if (body.length === 0) {
          finish(new DohError('empty response from upstream'));
          return;
        }
        finish(null, body);
      });

      request.end(wire);
    });
  }
}
