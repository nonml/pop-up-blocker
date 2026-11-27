import { createSecureServer, type Http2SecureServer, type ServerHttp2Stream } from 'node:http2';
import type { IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import dnsPacket from 'dns-packet';
import selfsigned from 'selfsigned';

export interface FakeRecord {
  type: 'A' | 'AAAA' | 'CNAME';
  data: string;
  ttl?: number;
}

export type FakeMode = 'ok' | 'down' | 'slow';

export interface FakeDoh {
  /** https URL of the DoH endpoint, on 127.0.0.1 with a random port. */
  url: string;
  /** PEM of the self-signed certificate, to pass as `ca`. */
  ca: string;
  /** Records by lowercased name. Unknown names get NXDOMAIN with an SOA of minimum 60. */
  records: Map<string, FakeRecord[]>;
  /** Number of DNS queries answered (or attempted) so far. */
  queries: number;
  mode: FakeMode;
  /** Delay before answering in 'slow' mode. */
  slowMs: number;
  close: () => Promise<void>;
}

const NEGATIVE_SOA_MINIMUM = 60;

function answerFor(query: dnsPacket.Packet, records: Map<string, FakeRecord[]>): Buffer {
  const question = query.questions?.[0];
  const name = (question?.name ?? '').toLowerCase();
  const type = question?.type ?? 'A';
  const known = records.get(name);

  const matching = (known ?? []).filter((record) => record.type === type || record.type === 'CNAME');
  const answers: dnsPacket.Answer[] = matching.map((record) => ({
    type: record.type,
    name,
    ttl: record.ttl ?? 300,
    class: 'IN',
    flush: false,
    data: record.data,
  }));

  const authorities: dnsPacket.Answer[] =
    known === undefined
      ? [
          {
            type: 'SOA',
            name: 'test',
            ttl: 900,
            class: 'IN',
            flush: false,
            data: { mname: 'ns.test', rname: 'hostmaster.test', serial: 1, refresh: 1, retry: 1, expire: 1, minimum: NEGATIVE_SOA_MINIMUM },
          },
        ]
      : [];

  return dnsPacket.encode({
    type: 'response',
    id: query.id ?? 0,
    // RD and RA set. Response code 3 (NXDOMAIN) in the low bits for unknown names.
    flags: known === undefined ? 0x0183 : 0x0180,
    questions: query.questions ?? [],
    answers,
    authorities,
    additionals: [],
  });
}

function readBody(stream: ServerHttp2Stream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

/**
 * HTTP/2 TLS server that answers DNS-over-HTTPS queries from an in-memory table. The certificate
 * is self-signed and generated for each test run, with SAN localhost and 127.0.0.1.
 */
export async function startFakeDoh(): Promise<FakeDoh> {
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'localhost' }], {
    keySize: 2048,
    algorithm: 'sha256',
    extensions: [
      {
        name: 'subjectAltName',
        altNames: [
          { type: 2, value: 'localhost' },
          { type: 7, ip: '127.0.0.1' },
        ],
      },
    ],
  });

  const records = new Map<string, FakeRecord[]>();
  const state: { queries: number; mode: FakeMode; slowMs: number } = { queries: 0, mode: 'ok', slowMs: 0 };

  const server: Http2SecureServer = createSecureServer({ key: pems.private, cert: pems.cert });

  server.on('stream', (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => {
    void (async () => {
      state.queries++;
      if (state.mode === 'down') {
        stream.respond({ ':status': 500 });
        stream.end('upstream down');
        return;
      }
      if (headers[':method'] !== 'POST') {
        stream.respond({ ':status': 405 });
        stream.end();
        return;
      }

      const body = await readBody(stream);
      if (state.mode === 'slow') {
        await new Promise((resolve) => setTimeout(resolve, state.slowMs));
      }

      const query = dnsPacket.decode(body);
      stream.respond({ ':status': 200, 'content-type': 'application/dns-message' });
      stream.end(answerFor(query, records));
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `https://localhost:${port}/dns-query`,
    ca: pems.cert,
    records,
    get queries() {
      return state.queries;
    },
    get mode() {
      return state.mode;
    },
    set mode(value: FakeMode) {
      state.mode = value;
    },
    get slowMs() {
      return state.slowMs;
    },
    set slowMs(value: number) {
      state.slowMs = value;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
