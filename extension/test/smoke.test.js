import { describe, expect, it } from 'vitest';

describe('extension test harness smoke', () => {
  it('runs under happy-dom', () => {
    expect(typeof document).toBe('object');
  });
});
