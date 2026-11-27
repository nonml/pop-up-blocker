import { createSocket, type Socket } from 'node:dgram';
import { decode, encode, type Packet } from '../../src/packet.js';

export function makeQuery(name: string, type: 'A' | 'AAAA' | 'HTTPS' | 'TXT' = 'A', id = 0x1234, edns = false): Buffer {
  return encode({
    type: 'query',
    id,
    flags: 0x0100,
    questions: [{ name, type, class: 'IN' }],
    additionals: edns
      ? [{ type: 'OPT', name: '.', udpPayloadSize: 4096, extendedRcode: 0, ednsVersion: 0, flags: 0, flag_do: false, options: [] }]
      : [],
  });
}

/** A response with one A record for `name`, built the way a real upstream would send it. */
export function aResponse(query: Buffer, ip: string, ttl = 300): Buffer {
  const packet = decode(query);
  const question = packet.questions?.[0];
  return encode({
    type: 'response',
    id: packet.id ?? 0,
    flags: 0x0180,
    questions: packet.questions ?? [],
    answers: question
      ? [{ type: 'A', name: question.name, ttl, class: 'IN', flush: false, data: ip }]
      : [],
  });
}

export function firstAnswer(wire: Buffer): { type: string; data: unknown; ttl?: number } | undefined {
  const packet: Packet = decode(wire);
  const answer = packet.answers?.[0];
  if (!answer) return undefined;
  return { type: answer.type, data: answer.data, ...(answer.type !== 'OPT' && answer.ttl !== undefined ? { ttl: answer.ttl } : {}) };
}

/**
 * Plain UDP DNS server that answers A queries from a table and counts queries. Stands in for the
 * router that the PC used before install.
 */
export interface UdpForwarder {
  port: number;
  queries: number;
  table: Map<string, string>;
  close: () => Promise<void>;
}

export async function startUdpForwarder(table: Record<string, string>): Promise<UdpForwarder> {
  const socket: Socket = createSocket('udp4');
  const forwarder: UdpForwarder = {
    port: 0,
    queries: 0,
    table: new Map(Object.entries(table)),
    close: () => new Promise<void>((resolve) => socket.close(() => resolve())),
  };

  socket.on('message', (message, remote) => {
    forwarder.queries++;
    const packet = decode(message);
    const name = packet.questions?.[0]?.name ?? '';
    const ip = forwarder.table.get(name.toLowerCase());
    const reply = encode({
      type: 'response',
      id: packet.id ?? 0,
      // Response code 3 (NXDOMAIN) in the low bits when the name is unknown.
      flags: ip ? 0x0180 : 0x0183,
      questions: packet.questions ?? [],
      answers: ip ? [{ type: 'A', name, ttl: 60, class: 'IN', flush: false, data: ip }] : [],
    });
    socket.send(reply, remote.port, remote.address);
  });

  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', () => resolve()));
  forwarder.port = socket.address().port;
  return forwarder;
}
