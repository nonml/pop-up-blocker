import { describe, expect, it } from 'vitest';
import { SINKHOLE_PACKAGE_VERSION } from '../src/index.js';

describe('sinkhole package smoke', () => {
  it('exports a version string', () => {
    expect(SINKHOLE_PACKAGE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
