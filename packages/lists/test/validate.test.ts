import { describe, expect, it } from 'vitest';
import { validateSource } from '../src/validate.js';
import type { ParseResult } from '../src/types.js';

function parsed(valid: number, invalid = 0): ParseResult {
  const domains = Array.from({ length: valid }, (_, i) => `d${i}.example.test`);
  return { domains, invalid, total: valid + invalid };
}

const cfg = { minEntries: 10 };

describe('validateSource', () => {
  it('accepts a healthy source', () => {
    expect(validateSource(parsed(20), cfg)).toEqual({ ok: true });
  });

  it('rejects a source with no entries', () => {
    const result = validateSource({ domains: [], invalid: 0, total: 0 }, cfg);
    expect(result).toEqual({ ok: false, reason: 'no entries found' });
  });

  it('rejects when invalid lines exceed 5%', () => {
    const result = validateSource(parsed(18, 2), cfg);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/10\.0% of lines are invalid/);
  });

  it('accepts when invalid lines are exactly 5%', () => {
    expect(validateSource(parsed(19, 1), cfg)).toEqual({ ok: true });
  });

  it('rejects below minEntries', () => {
    const result = validateSource(parsed(9), cfg);
    expect(result).toEqual({ ok: false, reason: 'only 9 entries (minimum 10)' });
  });

  it('rejects a drop of more than 50% against the last good count', () => {
    const result = validateSource(parsed(12), cfg, 30);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toMatch(/count fell from 30 to 12/);
  });

  it('accepts a drop of exactly 50%', () => {
    expect(validateSource(parsed(15), cfg, 30)).toEqual({ ok: true });
  });

  it('skips the drop check when there is no previous count', () => {
    expect(validateSource(parsed(10), cfg, undefined)).toEqual({ ok: true });
  });
});
