import { describe, expect, it } from 'vitest';
import {
  AD_RESOURCE_TYPES,
  BudgetError,
  THREAT_REDIRECT_PATH,
  buildRulesets,
  type DnrRule,
} from '../src/dnr.js';

function domains(count: number, prefix = 'ads'): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}-${i}.example.test`);
}

describe('buildRulesets', () => {
  it('packs domains into rules of at most the chunk size with sequential ids', () => {
    const { rulesets } = buildRulesets({ ads: domains(5), threats: [] }, { chunkSize: 2 });
    expect(rulesets.ads.map((rule) => rule.id)).toEqual([1, 2, 3]);
    expect(rulesets.ads.map((rule) => rule.condition.requestDomains.length)).toEqual([2, 2, 1]);
  });

  it('blocks ads on every resource type except the top-level page', () => {
    const { rulesets } = buildRulesets({ ads: domains(1), threats: [] });
    const [rule] = rulesets.ads as [DnrRule];
    expect(rule.action).toEqual({ type: 'block' });
    expect(rule.condition.resourceTypes).toEqual([...AD_RESOURCE_TYPES]);
    expect(rule.condition.resourceTypes).not.toContain('main_frame');
  });

  it('redirects threat pages to the warning page and blocks other threat resources', () => {
    const { rulesets } = buildRulesets({ ads: [], threats: domains(1, 'bad') });
    const [redirect, block] = rulesets.threats as [DnrRule, DnrRule];
    expect(redirect.action).toEqual({ type: 'redirect', redirect: { extensionPath: THREAT_REDIRECT_PATH } });
    expect(redirect.condition.resourceTypes).toEqual(['main_frame', 'sub_frame']);
    expect(block.action).toEqual({ type: 'block' });
    expect(block.condition.resourceTypes).not.toContain('main_frame');
    expect(block.condition.resourceTypes).not.toContain('sub_frame');
    expect(block.id).toBe(redirect.id + 1);
  });

  it('reports byte sizes that match the serialised files exactly', () => {
    const result = buildRulesets({ ads: domains(4500), threats: domains(3000, 'bad') }, { chunkSize: 2000 });
    expect(result.bytes.ads).toBe(Buffer.byteLength(JSON.stringify(result.rulesets.ads), 'utf8'));
    expect(result.bytes.threats).toBe(Buffer.byteLength(JSON.stringify(result.rulesets.threats), 'utf8'));
    expect(result.threatDomainsKept).toBe(3000);
    expect(result.threatDomainsSkipped).toBe(0);
  });

  it('throws when the ads ruleset alone is over the byte budget', () => {
    expect(() => buildRulesets({ ads: domains(100) , threats: [] }, { maxBytes: 200 })).toThrow(BudgetError);
  });

  it('keeps whole threat chunks that fit and skips the rest, staying within the byte budget', () => {
    const ads = domains(10);
    const threats = domains(6000, 'bad');
    const probe = buildRulesets({ ads, threats }, { chunkSize: 2000 });
    const budget = probe.bytes.ads + Math.floor(probe.bytes.threats / 2);

    const result = buildRulesets({ ads, threats }, { chunkSize: 2000, maxBytes: budget });
    expect(result.threatDomainsKept).toBeGreaterThan(0);
    expect(result.threatDomainsKept).toBeLessThan(6000);
    expect(result.threatDomainsKept % 2000).toBe(0);
    expect(result.threatDomainsKept + result.threatDomainsSkipped).toBe(6000);
    expect(result.bytes.ads + result.bytes.threats).toBeLessThanOrEqual(budget);
  });

  it('stops adding threat chunks at the rule limit', () => {
    const result = buildRulesets({ ads: [], threats: domains(6000, 'bad') }, { chunkSize: 2000, maxRules: 3 });
    expect(result.rulesets.threats.length).toBeLessThanOrEqual(3);
    expect(result.threatDomainsSkipped).toBeGreaterThan(0);
  });
});
