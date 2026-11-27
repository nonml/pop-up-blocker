import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readLastGood, writeLastGood } from '../src/store.js';
import type { SourceMeta } from '../src/types.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'popblock-store-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const meta: SourceMeta = {
  id: 'hagezi-pro',
  sha256: 'abc',
  fetchedAt: '2026-10-08T00:00:00.000Z',
  count: 2,
  etag: '"v1"',
};

describe('last-good store', () => {
  it('returns null when nothing has been stored yet', async () => {
    expect(await readLastGood(dir, 'hagezi-pro')).toBeNull();
  });

  it('round-trips text and metadata', async () => {
    await writeLastGood(dir, 'hagezi-pro', 'a.example.test\nb.example.test\n', meta);
    const stored = await readLastGood(dir, 'hagezi-pro');
    expect(stored?.text).toBe('a.example.test\nb.example.test\n');
    expect(stored?.meta).toEqual(meta);
  });

  it('overwrites the previous copy and leaves no temp files behind', async () => {
    await writeLastGood(dir, 'hagezi-pro', 'old\n', meta);
    await writeLastGood(dir, 'hagezi-pro', 'new.example.test\n', { ...meta, count: 1 });
    expect((await readLastGood(dir, 'hagezi-pro'))?.text).toBe('new.example.test\n');
    const files = await readdir(dir);
    expect(files.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('rejects ids that could escape the data directory', async () => {
    await expect(readLastGood(dir, '../evil')).rejects.toThrow(/invalid source id/);
    await expect(writeLastGood(dir, 'Bad_ID', 'x', meta)).rejects.toThrow(/invalid source id/);
  });
});
