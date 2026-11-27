import dnsPacket from 'dns-packet';

/**
 * A DNS message. The decoder also sets `rcode` and `flag_*` fields that the typings omit. The
 * encoder ignores `rcode`, so responses must put the response code in the low bits of `flags`.
 */
export type Packet = dnsPacket.Packet & { rcode?: string };
export type Answer = dnsPacket.Answer;

/** Header flag bits: recursion desired and recursion available. */
const FLAG_RD = 0x0100;
const FLAG_RA = 0x0080;
/** Response codes used by the sinkhole, as the low four bits of the header flags. */
const RCODE = { NOERROR: 0, SERVFAIL: 2, NXDOMAIN: 3 } as const;

/** TTL on sinkhole answers. Short, so a removed entry takes effect quickly. */
export const BLOCK_TTL = 300;
/** Local name the watchdog probes to check that the sinkhole answers. */
export const HEALTH_NAME = 'health.popblock.invalid';
export const HEALTH_ADDRESS = '127.0.0.53';

const ZERO_ADDRESS = '0.0.0.0';
const UNSPECIFIED_V6 = '::';

/** Decode a DNS message. Throws on malformed input. */
export function decode(buffer: Buffer): Packet {
  return dnsPacket.decode(buffer);
}

export function encode(packet: Packet): Buffer {
  return dnsPacket.encode(packet);
}

/** Copy of `query` as a response: same ID, question and EDNS OPT record, RD and RA set. */
function responseShell(query: Packet, rcode: keyof typeof RCODE, answers: Answer[]): Packet {
  const opt = (query.additionals ?? []).filter((record) => record.type === 'OPT');
  return {
    type: 'response',
    id: query.id ?? 0,
    flags: FLAG_RD | FLAG_RA | RCODE[rcode],
    questions: query.questions ?? [],
    answers,
    authorities: [],
    additionals: opt,
  };
}

/**
 * Sinkhole answer for a blocked name: A gets 0.0.0.0, AAAA gets ::, and every other type gets an
 * empty NOERROR (NODATA). The NODATA reply stops HTTPS/SVCB records leaking address hints.
 */
export function blockedResponse(query: Packet): Buffer {
  const question = query.questions?.[0];
  if (!question) return servfail(query);

  let answers: Answer[] = [];
  if (question.type === 'A') {
    answers = [{ type: 'A', name: question.name, ttl: BLOCK_TTL, class: 'IN', flush: false, data: ZERO_ADDRESS }];
  } else if (question.type === 'AAAA') {
    answers = [{ type: 'AAAA', name: question.name, ttl: BLOCK_TTL, class: 'IN', flush: false, data: UNSPECIFIED_V6 }];
  }
  return encode(responseShell(query, 'NOERROR', answers));
}

/** SERVFAIL for a query the resolver could not answer. */
export function servfail(query: Packet): Buffer {
  return encode(responseShell(query, 'SERVFAIL', []));
}

/** Answer for the health probe name. Only the A question gets an address. */
export function healthResponse(query: Packet): Buffer {
  const question = query.questions?.[0];
  if (!question) return servfail(query);
  const answers: Answer[] =
    question.type === 'A' && question.name.toLowerCase() === HEALTH_NAME
      ? [{ type: 'A', name: question.name, ttl: BLOCK_TTL, class: 'IN', flush: false, data: HEALTH_ADDRESS }]
      : [];
  return encode(responseShell(query, 'NOERROR', answers));
}

/** Copy of a record list with each TTL reduced by `elapsed` seconds, floored at 0. OPT is left alone. */
export function ageRecords(records: readonly Answer[], elapsed: number): Answer[] {
  return records.map((record) =>
    record.type === 'OPT' ? record : { ...record, ttl: Math.max(0, (record.ttl ?? 0) - elapsed) },
  );
}

/** Answer for `localhost`: A is 127.0.0.1, AAAA is ::1, and other types are NODATA. */
export function localhostResponse(query: Packet): Buffer {
  const question = query.questions?.[0];
  if (!question) return servfail(query);
  let answers: Answer[] = [];
  if (question.type === 'A') {
    answers = [{ type: 'A', name: question.name, ttl: BLOCK_TTL, class: 'IN', flush: false, data: '127.0.0.1' }];
  } else if (question.type === 'AAAA') {
    answers = [{ type: 'AAAA', name: question.name, ttl: BLOCK_TTL, class: 'IN', flush: false, data: '::1' }];
  }
  return encode(responseShell(query, 'NOERROR', answers));
}

/** Overwrite the 16-bit message ID in a copy of `buffer`. */
export function withId(buffer: Buffer, id: number): Buffer {
  const copy = Buffer.from(buffer);
  copy.writeUInt16BE(id & 0xffff, 0);
  return copy;
}

/**
 * Smallest TTL that matters for caching. For answers this is the lowest record TTL.
 * For negative answers (no records), it is the SOA minimum, which is what RFC 2308 uses.
 */
export function minTtl(response: Packet): number {
  let lowest: number | undefined;
  for (const record of response.answers ?? []) {
    if (record.type === 'OPT') continue;
    const ttl = record.ttl ?? 0;
    lowest = lowest === undefined ? ttl : Math.min(lowest, ttl);
  }
  if (lowest !== undefined) return lowest;

  const soa = (response.authorities ?? []).find((record) => record.type === 'SOA');
  if (soa && soa.type === 'SOA') {
    const data = soa.data as { minimum?: number };
    return data.minimum ?? soa.ttl ?? 0;
  }
  return 0;
}

/** Targets of every CNAME in the answer section, lowercased and without the trailing dot. */
export function cnameTargets(response: Packet): string[] {
  const targets: string[] = [];
  for (const record of response.answers ?? []) {
    if (record.type === 'CNAME' && typeof record.data === 'string') {
      targets.push(record.data.toLowerCase().replace(/\.$/, ''));
    }
  }
  return targets;
}
