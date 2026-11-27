import { describe, expect, it } from 'vitest';
import { LISTS_PACKAGE_VERSION } from '../src/index.js';

describe('lists package smoke', () => {
  it('exports a version string', () => {
    expect(LISTS_PACKAGE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
