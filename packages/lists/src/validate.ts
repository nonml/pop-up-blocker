import type { ParseResult, SourceConfig } from './types.js';

/** More than this share of invalid lines rejects the whole source. */
export const MAX_INVALID_RATIO = 0.05;
/** A copy that keeps less than this share of the last good count is rejected. */
export const MIN_RETAINED_RATIO = 0.5;

export type ValidationResult = { ok: true } | { ok: false; reason: string };

/**
 * Decide whether a freshly parsed source can replace the last good copy.
 * `previousCount` is the entry count of the last good copy, if there is one.
 */
export function validateSource(
  parsed: ParseResult,
  cfg: Pick<SourceConfig, 'minEntries'>,
  previousCount?: number,
): ValidationResult {
  if (parsed.total === 0) {
    return { ok: false, reason: 'no entries found' };
  }

  const invalidRatio = parsed.invalid / parsed.total;
  if (invalidRatio > MAX_INVALID_RATIO) {
    return {
      ok: false,
      reason: `${(invalidRatio * 100).toFixed(1)}% of lines are invalid (limit ${MAX_INVALID_RATIO * 100}%)`,
    };
  }

  const count = parsed.domains.length;
  if (count < cfg.minEntries) {
    return { ok: false, reason: `only ${count} entries (minimum ${cfg.minEntries})` };
  }

  if (previousCount !== undefined && previousCount > 0 && count < previousCount * MIN_RETAINED_RATIO) {
    return {
      ok: false,
      reason: `count fell from ${previousCount} to ${count} (more than ${(1 - MIN_RETAINED_RATIO) * 100}% drop)`,
    };
  }

  return { ok: true };
}
