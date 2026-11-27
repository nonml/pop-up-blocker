import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NoUsableSourceError, runUpdate, type PipelineOptions } from '../src/pipeline.js';
import type { SourcesFile } from '../src/types.js';
import { startFixtureServer, type FixtureServer } from './support/fixture-server.js';

let server: FixtureServer;
let root: string;
let configDir: string;
let listsDir: string;
let dataDir: string;
let logs: string[];

const ADS = Array.from({ length: 20 }, (_, i) => `ads${i}.pipeline.test`);
const GOOD_BODY = [...ADS, 'dns.quad9.net', 'allowed.pipeline.test', 'shared.github.com'].join('\n') + '\n';

function sources(maxBytes = 4096): SourcesFile {
  return {
    schemaVersion: 1,
    sources: [
      {
        id: 'main',
        urls: [server.url('/main.txt')],
        format: 'domains',
        maxBytes,
        minEntries: 5,
        category: 'ads',
        license: 'test',
      },
    ],
  };
}

function options(extra: Partial<PipelineOptions> = {}): PipelineOptions {
  return {
    configDir,
    dataDir,
    listsDir,
    sources: sources(),
    fetchOptions: { allowPlainHttp: true, timeoutMs: 5_000 },
    log: (message) => logs.push(message),
    ...extra,
  };
}

async function blocklist(): Promise<string[]> {
  return (await readFile(join(dataDir, 'blocklist.txt'), 'utf8')).split('\n').filter(Boolean);
}

beforeAll(async () => {
  server = await startFixtureServer();
  root = await mkdtemp(join(tmpdir(), 'popblock-pipeline-'));
  configDir = join(root, 'config');
  listsDir = join(root, 'lists');
  await mkdir(configDir, { recursive: true });
  await mkdir(listsDir, { recursive: true });
  await writeFile(join(configDir, 'protected.txt'), 'dns.quad9.net\ngithub.com\n');
  await writeFile(join(configDir, 'deny.txt'), 'repo-deny.test\n');
  await writeFile(join(configDir, 'allow.txt'), '# no repo allows\n');
  await writeFile(join(listsDir, 'deny.txt'), 'manual.deny.test\n');
  await writeFile(join(listsDir, 'allow.txt'), 'allowed.pipeline.test\n');
});

afterAll(async () => {
  await server.close();
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  logs = [];
  dataDir = await mkdtemp(join(root, 'data-'));
});

describe('runUpdate', () => {
  it('fetches a good list and writes the merged blocklist with metadata', async () => {
    server.routes.set('/main.txt', { kind: 'body', body: GOOD_BODY, etag: '"g1"' });

    const result = await runUpdate(options());

    expect(result.sources).toEqual([expect.objectContaining({ id: 'main', status: 'updated', count: 23 })]);
    const lines = await blocklist();
    expect(lines).toEqual([...ADS, 'manual.deny.test', 'repo-deny.test'].sort());
    expect(lines).not.toContain('dns.quad9.net');
    expect(lines).not.toContain('shared.github.com');
    expect(lines).not.toContain('allowed.pipeline.test');

    const meta = JSON.parse(await readFile(join(dataDir, 'blocklist.meta.json'), 'utf8')) as {
      count: number;
      sources: { id: string; status: string }[];
    };
    expect(meta.count).toBe(lines.length);
    expect(meta.sources).toEqual([expect.objectContaining({ id: 'main', status: 'updated' })]);
    expect(logs.some((line) => line.includes('main: updated'))).toBe(true);
  });

  it('reports not-modified and reuses the last good copy when the server returns 304', async () => {
    server.routes.set('/main.txt', { kind: 'body', body: GOOD_BODY, etag: '"g1"' });
    await runUpdate(options());
    const first = await blocklist();

    const dataDirFirst = dataDir;
    const second = await runUpdate(options({ dataDir: dataDirFirst }));

    expect(second.sources[0]?.status).toBe('not-modified');
    expect(await blocklist()).toEqual(first);
    expect(server.requests.at(-1)?.ifNoneMatch).toBe('"g1"');
  });

  it('rejects a garbage copy and keeps the last good copy', async () => {
    server.routes.set('/main.txt', { kind: 'body', body: GOOD_BODY, etag: '"g1"' });
    await runUpdate(options());
    const before = await blocklist();

    server.routes.set('/main.txt', { kind: 'body', body: 'nope!!\n%%%\n-x-\n1.2.3.4\nbad_under.test\nsingle\nbad..double.test\n', etag: '"bad"' });
    const result = await runUpdate(options());

    expect(result.sources[0]).toEqual(expect.objectContaining({ status: 'kept-last-good', count: 20 + 3 }));
    expect(result.sources[0]?.reason).toMatch(/rejected new copy: .*invalid/);
    expect(await blocklist()).toEqual(before);
    expect(logs.some((line) => line.includes('keeping last good copy'))).toBe(true);
  });

  it('rejects a halved copy and keeps the last good copy', async () => {
    server.routes.set('/main.txt', { kind: 'body', body: GOOD_BODY, etag: '"g1"' });
    await runUpdate(options());
    const before = await blocklist();

    const halved = ADS.slice(0, 9).join('\n') + '\n';
    server.routes.set('/main.txt', { kind: 'body', body: halved, etag: '"halved"' });
    const result = await runUpdate(options());

    expect(result.sources[0]?.status).toBe('kept-last-good');
    expect(result.sources[0]?.reason).toMatch(/count fell from 23 to 9/);
    expect(await blocklist()).toEqual(before);
  });

  it('keeps the last good copy when a download is oversized', async () => {
    server.routes.set('/main.txt', { kind: 'body', body: GOOD_BODY, etag: '"g1"' });
    await runUpdate(options());
    const before = await blocklist();

    server.routes.set('/main.txt', { kind: 'body', body: 'x.example.test\n'.repeat(1000), etag: '"huge"' });
    const result = await runUpdate(options({ sources: sources(200) }));

    expect(result.sources[0]?.status).toBe('kept-last-good');
    expect(result.sources[0]?.reason).toMatch(/download failed.*exceeds 200 bytes/);
    expect(await blocklist()).toEqual(before);
  });

  it('uses only last-good copies in offline mode', async () => {
    server.routes.set('/main.txt', { kind: 'body', body: GOOD_BODY, etag: '"g1"' });
    await runUpdate(options());
    const before = await blocklist();
    const requestsBefore = server.requests.length;

    const result = await runUpdate(options({ offline: true }));

    expect(result.sources[0]?.status).toBe('offline');
    expect(server.requests.length).toBe(requestsBefore);
    expect(await blocklist()).toEqual(before);
  });

  it('fails when no source has any data, and writes nothing', async () => {
    server.routes.set('/main.txt', { kind: 'error' });
    const emptyData = await mkdtemp(join(root, 'empty-'));

    await expect(runUpdate(options({ dataDir: emptyData }))).rejects.toBeInstanceOf(NoUsableSourceError);
    await expect(readFile(join(emptyData, 'blocklist.txt'), 'utf8')).rejects.toThrow();
  });
});
