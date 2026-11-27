import { describe, expect, it } from 'vitest';
import {
  blockedResponse,
  cnameTargets,
  decode,
  encode,
  healthResponse,
  HEALTH_NAME,
  minTtl,
  servfail,
  withId,
} from '../src/packet.js';

function query(name: string, type: string, id = 0x1234, withOpt = false): Buffer {
  return encode({
    type: 'query',
    id,
    flags: 0x0100,
    questions: [{ name, type: type as 'A', class: 'IN' }],
    additionals: withOpt ? [{ type: 'OPT', name: '.', udpPayloadSize: 1232, extendedRcode: 0, ednsVersion: 0, flags: 0, flag_do: false, options: [] }] : [],
  });
}

describe('blockedResponse', () => {
  it('answers A with 0.0.0.0 and TTL 300', () => {
    const response = decode(blockedResponse(decode(query('ads.example.test', 'A'))));
    expect(response.rcode).toBe('NOERROR');
    expect(response.answers).toEqual([
      expect.objectContaining({ type: 'A', name: 'ads.example.test', ttl: 300, data: '0.0.0.0' }),
    ]);
  });

  it('answers AAAA with :: rather than an IPv4 address', () => {
    const response = decode(blockedResponse(decode(query('ads.example.test', 'AAAA'))));
    expect(response.answers).toEqual([expect.objectContaining({ type: 'AAAA', data: '::', ttl: 300 })]);
  });

  it.each(['HTTPS', 'SVCB', 'TXT', 'MX', 'CNAME'])('returns NODATA for %s', (type) => {
    const response = decode(blockedResponse(decode(query('ads.example.test', type))));
    expect(response.rcode).toBe('NOERROR');
    expect(response.answers).toEqual([]);
  });

  it('keeps the query ID and question, and sets the response bit', () => {
    const response = decode(blockedResponse(decode(query('ads.example.test', 'A', 0xbeef))));
    expect(response.id).toBe(0xbeef);
    expect(response.type).toBe('response');
    expect(response.questions).toEqual([expect.objectContaining({ name: 'ads.example.test', type: 'A' })]);
  });

  it('copies the EDNS OPT record from the query', () => {
    const response = decode(blockedResponse(decode(query('ads.example.test', 'A', 1, true))));
    expect(response.additionals).toEqual([expect.objectContaining({ type: 'OPT', udpPayloadSize: 1232 })]);
  });
});

describe('servfail and healthResponse', () => {
  it('servfail sets rcode SERVFAIL and no answers', () => {
    const response = decode(servfail(decode(query('example.test', 'A'))));
    expect(response.rcode).toBe('SERVFAIL');
    expect(response.answers).toEqual([]);
  });

  it('answers the health name with 127.0.0.53', () => {
    const response = decode(healthResponse(decode(query(HEALTH_NAME, 'A'))));
    expect(response.answers).toEqual([expect.objectContaining({ data: '127.0.0.53' })]);
  });

  it('returns NODATA for the health name over AAAA, and for other names', () => {
    expect(decode(healthResponse(decode(query(HEALTH_NAME, 'AAAA')))).answers).toEqual([]);
    expect(decode(healthResponse(decode(query('example.test', 'A')))).answers).toEqual([]);
  });
});

describe('withId', () => {
  it('overwrites only the first two bytes', () => {
    const original = query('example.test', 'A', 0x0001);
    const changed = withId(original, 0xabcd);
    expect(changed.readUInt16BE(0)).toBe(0xabcd);
    expect(original.readUInt16BE(0)).toBe(0x0001);
    expect(changed.subarray(2)).toEqual(original.subarray(2));
  });
});

describe('minTtl', () => {
  it('returns the lowest answer TTL', () => {
    const response = decode(
      encode({
        type: 'response',
        id: 1,
        flags: 0x8180,
        questions: [{ name: 'a.test', type: 'A', class: 'IN' }],
        answers: [
          { type: 'CNAME', name: 'a.test', ttl: 600, class: 'IN', data: 'b.test' },
          { type: 'A', name: 'b.test', ttl: 45, class: 'IN', data: '192.0.2.1' },
        ],
      }),
    );
    expect(minTtl(response)).toBe(45);
  });

  it('uses the SOA minimum for negative answers', () => {
    const response = decode(
      encode({
        type: 'response',
        id: 1,
        flags: 0x8183,
        rcode: 'NXDOMAIN',
        questions: [{ name: 'x.test', type: 'A', class: 'IN' }],
        authorities: [
          {
            type: 'SOA',
            name: 'test',
            ttl: 900,
            class: 'IN',
            data: { mname: 'ns.test', rname: 'h.test', serial: 1, refresh: 1, retry: 1, expire: 1, minimum: 120 },
          },
        ],
      }),
    );
    expect(minTtl(response)).toBe(120);
  });
});

describe('cnameTargets', () => {
  it('returns CNAME targets without the trailing dot, lowercased', () => {
    const response = decode(
      encode({
        type: 'response',
        id: 1,
        flags: 0x8180,
        questions: [{ name: 'a.test', type: 'A', class: 'IN' }],
        answers: [
          { type: 'CNAME', name: 'a.test', ttl: 60, class: 'IN', data: 'Tracker.Example.TEST.' },
          { type: 'A', name: 'tracker.example.test', ttl: 60, class: 'IN', data: '192.0.2.9' },
        ],
      }),
    );
    expect(cnameTargets(response)).toEqual(['tracker.example.test']);
  });

  it('is empty when there are no CNAMEs', () => {
    expect(cnameTargets(decode(query('a.test', 'A')))).toEqual([]);
  });
});

