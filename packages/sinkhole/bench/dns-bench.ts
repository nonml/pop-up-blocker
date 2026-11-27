/**
 * DNS benchmark (spec 9). Runs the real resolver and UDP server in this process against the real
 * blocklist, with a fake upstream, and sends 10,000 queries one at a time over UDP:
 * 50% blocked, 30% cached, 20% forwarded upstream.
 *
 *   npx tsx packages/sinkhole/bench/dns-bench.ts [blocklist.txt] [--upstream-ms 20]
 *
 * "Added latency" is the forwarded-query round trip minus the time the fake upstream really took.
 */
import { createSocket } from 'node:dgram';
import { readFile } from 'node:fs/promises';
import { DnsCache } from '../src/cache.js';
import { Matcher } from '../src/matcher.js';
import { Resolver, type Upstream } from '../src/resolver.js';
import { DnsServer } from '../src/server.js';
import { SinkholeState } from '../src/state.js';
import { aResponse, makeQuery } from '../test/support/dns-helpers.js';

const TOTAL = 10_000;
const argv = process.argv.slice(2);
const upstreamMs = Number(argv[argv.indexOf('--upstream-ms') + 1] || 20) || 20;
const listFile = argv.find((arg, i) => !arg.startsWith('--') && argv[i - 1] !== '--upstream-ms') ?? '.cache/data/blocklist.txt';

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

function summarise(label: string, samples: number[]): void {
  const sorted = [...samples].sort((a, b) => a - b);
  const fmt = (n: number): string => n.toFixed(3).padStart(8);
  process.stdout.write(
    `${label.padEnd(10)} n=${String(sorted.length).padStart(5)}  p50=${fmt(percentile(sorted, 50))} ms  p95=${fmt(percentile(sorted, 95))} ms  p99=${fmt(percentile(sorted, 99))} ms\n`,
  );
}

function roundTrip(socket: ReturnType<typeof createSocket>, port: number, wire: Buffer): Promise<number> {
  return new Promise((resolve, reject) => {
    const start = process.hrtime.bigint();
    const timer = setTimeout(() => reject(new Error('timeout')), 3_000);
    socket.once('message', () => {
      clearTimeout(timer);
      resolve(Number(process.hrtime.bigint() - start) / 1e6);
    });
    socket.send(wire, port, '127.0.0.1');
  });
}

// Keep only a sample of names to query, so the full text is garbage once the matcher is built.
let sample: string[];
let matcher: Matcher;
{
  const text = await readFile(listFile, 'utf8');
  const lines = text.split('\n').filter((line) => line !== '' && !line.startsWith('#'));
  sample = Array.from({ length: TOTAL }, () => lines[Math.floor(Math.random() * lines.length)] as string);
  matcher = Matcher.fromLines(text);
}
global.gc?.();
const rssAfterLoad = process.memoryUsage().rss;
process.stdout.write(`list: ${matcher.size} domains from ${listFile}; RSS ${(rssAfterLoad / 1048576).toFixed(0)} MB (run with --expose-gc for a settled figure)\n`);

// Real time the fake upstream spent per query, so timer granularity is not counted as our latency.
const upstreamElapsed: number[] = [];
const upstream: Upstream = {
  query: (wire) =>
    new Promise((resolve) => {
      const started = process.hrtime.bigint();
      setTimeout(() => {
        upstreamElapsed.push(Number(process.hrtime.bigint() - started) / 1e6);
        resolve(aResponse(wire, '192.0.2.7'));
      }, upstreamMs);
    }),
};
const resolver = new Resolver({ matcher: () => matcher, cache: new DnsCache(50_000), upstream, localForwarders: [], state: new SinkholeState() });
const port = 40_000 + Math.floor(Math.random() * 9_000);
const server = new DnsServer({ listen4: '127.0.0.1', listen6: '::1', port, resolver });
await server.start();
const client = createSocket('udp4');

// Warm the cache entries that the "cached" class will hit.
const cachedNames = Array.from({ length: 50 }, (_, i) => `cached-${i}.bench.test`);
for (const name of cachedNames) await roundTrip(client, port, makeQuery(name));

upstreamElapsed.length = 0;
const blocked: number[] = [];
const cached: number[] = [];
const forwarded: number[] = [];
for (let i = 0; i < TOTAL; i++) {
  const slot = i % 10;
  if (slot < 5) {
    blocked.push(await roundTrip(client, port, makeQuery(sample[i] as string)));
  } else if (slot < 8) {
    cached.push(await roundTrip(client, port, makeQuery(cachedNames[i % cachedNames.length] as string)));
  } else {
    forwarded.push(await roundTrip(client, port, makeQuery(`unique-${i}-${Date.now()}.bench.test`)));
  }
}

summarise('blocked', blocked);
summarise('cached', cached);
summarise('forwarded', forwarded);
const overhead = forwarded.map((ms, i) => Math.max(0, ms - (upstreamElapsed[i] ?? upstreamMs))).sort((a, b) => a - b);
process.stdout.write(`added latency over the fake upstream's measured time: p50=${percentile(overhead, 50).toFixed(3)} ms  p95=${percentile(overhead, 95).toFixed(3)} ms\n`);
process.stdout.write(`final RSS ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB (budget: 200 MB at 1.5M domains)\n`);

client.close();
await server.stop();
