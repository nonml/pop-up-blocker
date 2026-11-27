import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { SourceMeta } from './types.js';

export interface LastGood {
  text: string;
  meta: SourceMeta;
}

const ID_RE = /^[a-z0-9-]+$/;

function assertId(id: string): void {
  if (!ID_RE.test(id)) throw new Error(`invalid source id: ${id}`);
}

function paths(dir: string, id: string): { text: string; meta: string } {
  assertId(id);
  return { text: join(dir, `${id}.txt`), meta: join(dir, `${id}.meta.json`) };
}

/** Write `content` to a temp file beside `file`, then rename it into place. */
export async function writeAtomic(file: string, content: string): Promise<void> {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temp, content, 'utf8');
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/** Read the last good copy for a source. Returns null when there is none yet. */
export async function readLastGood(dir: string, id: string): Promise<LastGood | null> {
  const file = paths(dir, id);
  let text: string;
  let metaText: string;
  try {
    [text, metaText] = await Promise.all([readFile(file.text, 'utf8'), readFile(file.meta, 'utf8')]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return { text, meta: JSON.parse(metaText) as SourceMeta };
}

export async function writeLastGood(dir: string, id: string, text: string, meta: SourceMeta): Promise<void> {
  const file = paths(dir, id);
  await mkdir(dir, { recursive: true });
  // Data first, then metadata, so a crash between the two leaves stale metadata rather than a mismatch.
  await writeAtomic(file.text, text);
  await writeAtomic(file.meta, `${JSON.stringify(meta, null, 2)}\n`);
}
