import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildDelta, DELTA_ID_BASE, readSnapshot, writeDelta } from '../src/delta.js';
import { SNAPSHOT_FILE } from '../src/extension-build.js';

describe('buildDelta', () => {
  const embedded = new Set(['old-ad.test', 'old-threat.test']);

  it('is empty when nothing is new', () => {
    expect(buildDelta({ ads: ['old-ad.test'], threats: ['old-threat.test'] }, embedded)).toEqual({ rules: [], dropped: 0, count: 0 });
  });

  it('packs new ad and threat domains with IDs from the delta base', () => {
    const delta = buildDelta({ ads: ['old-ad.test', 'new-ad.test'], threats: ['new-threat.test'] }, embedded);
    expect(delta.count).toBe(2);
    expect(delta.rules.map((r) => r.id)).toEqual([DELTA_ID_BASE, DELTA_ID_BASE + 1, DELTA_ID_BASE + 2]);
    expect(delta.rules[0]?.action).toEqual({ type: 'block' });
    expect(delta.rules[0]?.condition.resourceTypes).not.toContain('main_frame');
    expect(delta.rules[1]?.action.type).toBe('redirect');
    expect(delta.rules[2]?.action).toEqual({ type: 'block' });
  });

  it('skips domains already covered by an embedded parent', () => {
    expect(buildDelta({ ads: ['x.old-ad.test'], threats: [] }, embedded).count).toBe(0);
  });

  it('respects the rule and redirect caps and reports what it dropped', () => {
    const threats = ['a.test', 'b.test', 'c.test'];
    const delta = buildDelta({ ads: [], threats }, embedded, { chunkSize: 1, maxRedirectRules: 2 });
    expect(delta.count).toBe(2);
    expect(delta.dropped).toBe(1);
    const capped = buildDelta({ ads: ['a.test', 'b.test', 'c.test'], threats: [] }, embedded, { chunkSize: 1, maxRules: 2 });
    expect(capped.rules).toHaveLength(2);
    expect(capped.dropped).toBe(1);
  });
});

describe('writeDelta', () => {
  it('writes an empty delta when there is no snapshot', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'delta-'));
    expect(await readSnapshot(dir)).toBeNull();
    const result = await writeDelta({ configDir: dir, dataDir: dir, outDir: dir }, () => new Date('2026-10-08T00:00:00Z'));
    expect(result.rules).toEqual([]);
    expect(JSON.parse(await readFile(join(dir, 'delta-meta.json'), 'utf8'))).toEqual({ generatedAt: '2026-10-08T00:00:00.000Z', count: 0 });
    await writeFile(join(dir, SNAPSHOT_FILE), 'a.test\n');
    expect((await readSnapshot(dir))?.has('a.test')).toBe(true);
  });
});
