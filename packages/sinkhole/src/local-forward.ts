import { createSocket, type Socket } from 'node:dgram';
import { isIPv6 } from 'node:net';

export class ForwardError extends Error {
  override name = 'ForwardError';
}

const DEFAULT_TIMEOUT_MS = 2_000;

export interface ForwardOptions {
  /** DNS port on the forwarder. 53 in production; tests use a fixture port. */
  port?: number;
  /** Per-server timeout. Default 2 s. */
  timeoutMs?: number;
}

/**
 * Send one query over plain UDP DNS to a single server and wait for the reply with the same ID.
 * Used for local names and for pause pass-through, where DoH is not wanted.
 */
export function forwardOnce(wire: Buffer, server: string, options: ForwardOptions = {}): Promise<Buffer> {
  const port = options.port ?? 53;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const socket: Socket = createSocket(isIPv6(server) ? 'udp6' : 'udp4');
  const id = wire.readUInt16BE(0);

  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, value?: Buffer): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      if (error) reject(error);
      else resolve(value ?? Buffer.alloc(0));
    };

    const timer = setTimeout(() => {
      finish(new ForwardError(`no reply from ${server}:${port} within ${timeoutMs} ms`));
    }, timeoutMs);

    socket.on('error', (error) => finish(error));
    socket.on('message', (message, remote) => {
      // Only accept a reply from the server we asked, with our query ID.
      if (remote.address !== server) return;
      if (message.length < 2 || message.readUInt16BE(0) !== id) return;
      finish(null, message);
    });

    socket.send(wire, port, server, (error) => {
      if (error) finish(error);
    });
  });
}

/** Try each forwarder in turn. Returns the first reply, or throws if all of them fail. */
export async function forwardAny(wire: Buffer, servers: readonly string[], options: ForwardOptions = {}): Promise<Buffer> {
  if (servers.length === 0) throw new ForwardError('no local forwarders configured');
  const errors: string[] = [];
  for (const server of servers) {
    try {
      return await forwardOnce(wire, server, options);
    } catch (error) {
      errors.push(`${server}: ${(error as Error).message}`);
    }
  }
  throw new ForwardError(errors.join('; '));
}
