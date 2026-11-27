import { createSocket, type RemoteInfo, type Socket as UdpSocket } from 'node:dgram';
import { createServer, type Server as TcpServer, type Socket as TcpSocket } from 'node:net';
import { decode, encode, type Packet } from './packet.js';
import type { Resolver } from './resolver.js';

export class PortInUseError extends Error {
  override name = 'PortInUseError';
  constructor(
    readonly address: string,
    readonly port: number,
  ) {
    super(`${address}:${port} is already in use`);
  }
}

export interface DnsServerOptions {
  listen4: string;
  listen6: string;
  port: number;
  resolver: Resolver;
  /** Connections accepted at once on TCP. Extra connections are closed at once. Default 100. */
  maxTcpConnections?: number;
  /** Idle TCP connections are closed after this many ms. Default 10 s. */
  tcpIdleMs?: number;
  log?: (message: string) => void;
}

const LEGACY_UDP_LIMIT = 512;
const TC_FLAG = 0x0200;

/** Largest UDP reply the client will accept: the EDNS size from its OPT record, or 512 without EDNS. */
function udpLimit(wire: Buffer): number {
  try {
    const query = decode(wire);
    const opt = (query.additionals ?? []).find((record) => record.type === 'OPT');
    const size = opt && opt.type === 'OPT' ? opt.udpPayloadSize : undefined;
    return size && size > LEGACY_UDP_LIMIT ? size : LEGACY_UDP_LIMIT;
  } catch {
    return LEGACY_UDP_LIMIT;
  }
}

/**
 * Header with the TC bit set and no answers, so the client retries over TCP. The OPT record is
 * kept so the client still knows our EDNS support.
 */
function truncated(wire: Buffer): Buffer {
  const packet: Packet = decode(wire);
  const opt = (packet.additionals ?? []).filter((record) => record.type === 'OPT');
  return encode({
    ...packet,
    flags: (packet.flags ?? 0) | TC_FLAG,
    answers: [],
    authorities: [],
    additionals: opt,
  });
}

/** UDP and TCP listeners on loopback. A DNS query is answered by the resolver and nothing else. */
export class DnsServer {
  private readonly udp: UdpSocket[] = [];
  private readonly tcp: TcpServer[] = [];
  private readonly tcpConnections = new Set<TcpSocket>();
  private readonly maxTcp: number;
  private readonly idleMs: number;
  private readonly log: (message: string) => void;

  constructor(private readonly options: DnsServerOptions) {
    this.maxTcp = options.maxTcpConnections ?? 100;
    this.idleMs = options.tcpIdleMs ?? 10_000;
    this.log = options.log ?? (() => undefined);
  }

  /**
   * Bind UDP and TCP on the IPv4 and IPv6 loopback addresses. A port that is already in use throws
   * PortInUseError. An IPv6 address that cannot be bound is logged and skipped, because some PCs
   * have IPv6 switched off.
   */
  async start(): Promise<void> {
    const { listen4, listen6, port } = this.options;
    await this.bindUdp(listen4, port, 'udp4');
    await this.bindTcp(listen4, port);
    try {
      await this.bindUdp(listen6, port, 'udp6');
      await this.bindTcp(listen6, port);
    } catch (error) {
      if (error instanceof PortInUseError) throw error;
      this.log(`IPv6 listener skipped on [${listen6}]:${port}: ${(error as Error).message}`);
    }
  }

  async stop(): Promise<void> {
    for (const connection of this.tcpConnections) connection.destroy();
    this.tcpConnections.clear();
    await Promise.all([
      ...this.udp.map((socket) => new Promise<void>((resolve) => socket.close(() => resolve()))),
      ...this.tcp.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    ]);
    this.udp.length = 0;
    this.tcp.length = 0;
  }

  private bindUdp(address: string, port: number, family: 'udp4' | 'udp6'): Promise<void> {
    const socket = createSocket({ type: family, ipv6Only: family === 'udp6' });
    this.udp.push(socket);

    socket.on('message', (message, remote) => {
      void this.answerUdp(socket, message, remote);
    });

    return new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        socket.removeListener('listening', onListening);
        this.udp.splice(this.udp.indexOf(socket), 1);
        reject(error.code === 'EADDRINUSE' ? new PortInUseError(address, port) : error);
      };
      const onListening = (): void => {
        socket.removeListener('error', onError);
        this.log(`listening udp ${address}:${port}`);
        resolve();
      };
      socket.once('error', onError);
      socket.once('listening', onListening);
      socket.bind(port, address);
    });
  }

  private bindTcp(address: string, port: number): Promise<void> {
    const server = createServer((connection) => this.acceptTcp(connection));
    this.tcp.push(server);

    return new Promise<void>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        this.tcp.splice(this.tcp.indexOf(server), 1);
        reject(error.code === 'EADDRINUSE' ? new PortInUseError(address, port) : error);
      };
      server.once('error', onError);
      server.listen({ port, host: address }, () => {
        server.removeListener('error', onError);
        this.log(`listening tcp ${address}:${port}`);
        resolve();
      });
    });
  }

  private async answerUdp(socket: UdpSocket, message: Buffer, remote: RemoteInfo): Promise<void> {
    const response = await this.options.resolver.resolve(message);
    if (response === null) return;
    const out = response.length > udpLimit(message) ? truncated(response) : response;
    socket.send(out, remote.port, remote.address);
  }

  private acceptTcp(connection: TcpSocket): void {
    if (this.tcpConnections.size >= this.maxTcp) {
      connection.destroy();
      return;
    }
    this.tcpConnections.add(connection);
    connection.setTimeout(this.idleMs, () => connection.destroy());
    connection.on('close', () => this.tcpConnections.delete(connection));
    connection.on('error', () => connection.destroy());

    // DNS over TCP frames each message with a 2-byte big-endian length.
    let buffered = Buffer.alloc(0);
    connection.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 2) {
        const length = buffered.readUInt16BE(0);
        if (buffered.length < 2 + length) break;
        const message = buffered.subarray(2, 2 + length);
        buffered = buffered.subarray(2 + length);
        void this.answerTcp(connection, Buffer.from(message));
      }
    });
  }

  private async answerTcp(connection: TcpSocket, message: Buffer): Promise<void> {
    const response = await this.options.resolver.resolve(message);
    if (response === null || connection.destroyed) return;
    const framed = Buffer.alloc(2 + response.length);
    framed.writeUInt16BE(response.length, 0);
    response.copy(framed, 2);
    connection.write(framed);
  }
}
