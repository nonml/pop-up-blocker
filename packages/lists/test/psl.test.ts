import { describe, expect, it } from 'vitest';
import { emitPslModule, parsePsl, validatePsl } from '../src/psl.js';

const SAMPLE = `// ===BEGIN ICANN DOMAINS===
// comment line
com
co.uk
*.ck
!www.ck

公司.cn   // inline comment
// ===END ICANN DOMAINS===
`;

describe('parsePsl', () => {
  it('splits rules, wildcards and exceptions, skipping comments', () => {
    const data = parsePsl(SAMPLE);
    expect(data.rules).toEqual(['co.uk', 'com', 'xn--55qx5d.cn'].sort());
    expect(data.wildcards).toEqual(['ck']);
    expect(data.exceptions).toEqual(['www.ck']);
  });

  it('converts unicode rules to punycode', () => {
    expect(parsePsl(SAMPLE).rules).toContain('xn--55qx5d.cn');
  });
});

describe('validatePsl', () => {
  it('rejects a list that is too short', () => {
    expect(() => validatePsl(parsePsl(SAMPLE))).toThrow(/below the 5000 minimum/);
  });

  it('accepts a list with enough rules and the basics', () => {
    const rules = Array.from({ length: 5000 }, (_, i) => `t${i}`);
    expect(() => validatePsl({ rules: [...rules, 'com', 'uk'], wildcards: [], exceptions: [] })).not.toThrow();
  });
});

describe('emitPslModule', () => {
  it('emits an ES module with the rule arrays and shared hosts', () => {
    const text = emitPslModule({ rules: ['com'], wildcards: ['ck'], exceptions: ['www.ck'] }, ['github.io', 'github.io', 'blogspot.com']);
    expect(text).toContain('export const RULES = ["com"];');
    expect(text).toContain('export const WILDCARDS = ["ck"];');
    expect(text).toContain('export const EXCEPTIONS = ["www.ck"];');
    expect(text).toContain('export const SHARED_HOSTS = ["blogspot.com","github.io"];');
  });
});
