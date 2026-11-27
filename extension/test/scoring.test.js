import { describe, expect, it } from 'vitest';
import { ASK_THRESHOLD, classify, scoreSignals } from '../lib/scoring.js';
import { scamPoints } from '../lib/scam-text.js';

/**
 * Each row is one manual test-page scenario from spec 5.3 to 5.5: the signals it produces and the
 * category and decision it must reach.
 */
const scenarios = [
  {
    name: 'ad pop-up from a cross-site iframe with no click',
    keys: ['OPENER_CROSS_SITE_FRAME', 'TARGET_DIFFERENT_SITE', 'NO_USER_ACTIVATION'],
    expect: { category: 'ad', decision: 'ask-pending', score: 85 },
  },
  {
    name: 'the user clicked a link to the same destination',
    keys: ['CLICK_MATCHED_TARGET', 'TARGET_DIFFERENT_SITE'],
    expect: { category: 'none', decision: 'allow', score: 0 },
  },
  {
    name: 'click on a transparent overlay that opens a pop-up',
    keys: ['CLICK_ON_OVERLAY', 'CLICK_NOT_LINK', 'TARGET_DIFFERENT_SITE'],
    expect: { category: 'ad', decision: 'ask-pending', score: 90 },
  },
  {
    name: 'notification prompt',
    keys: ['NOTIFICATION_REQUEST'],
    expect: { category: 'notification', decision: 'auto-deny', score: 100 },
  },
  {
    name: 'fullscreen takeover with no video',
    keys: ['FULLSCREEN_NO_MEDIA'],
    expect: { category: 'fullscreen', decision: 'auto-exit', score: 50 },
  },
  {
    name: 'scam page that also locks the keyboard and blocks leaving (two scam hits)',
    keys: ['SCAM_TEXT', 'BEFOREUNLOAD_WITH_SCAM', 'KEYBOARD_LOCK_WITH_SCAM'],
    bonus: scamPoints(2) - 35,
    expect: { category: 'scam', decision: 'ask-pending', score: 130 },
  },
  {
    name: 'tab-under: the page moved away right after opening a window',
    keys: ['TAB_UNDER'],
    expect: { category: 'tabunder', decision: 'ask-pending', score: 60 },
  },
  {
    name: 'cookie consent banner alone',
    keys: ['CONSENT_OVERLAY'],
    expect: { category: 'none', decision: 'allow', score: 0 },
  },
];

describe('scoreSignals', () => {
  it.each(scenarios)('$name', ({ keys, bonus, expect: want }) => {
    const result = scoreSignals(keys, bonus ?? 0);
    const decision = classify({ result });
    expect(result.score).toBe(Math.min(200, Math.max(0, want.score)));
    expect(result.category).toBe(want.category);
    expect(decision.decision).toBe(want.decision);
  });

  it('clamps the score to 0..200', () => {
    expect(scoreSignals(['NOTIFICATION_REQUEST', 'FULLSCREEN_NO_MEDIA', 'TAB_UNDER', 'REDIRECT_CHAIN']).score).toBe(200);
    expect(scoreSignals(['CLICK_MATCHED_TARGET']).score).toBe(0);
  });

  it('counts a repeated signal once', () => {
    expect(scoreSignals(['PAGE_OVERLAY', 'PAGE_OVERLAY']).score).toBe(20);
  });

  it('picks the category of the strongest category-bearing signal', () => {
    expect(scoreSignals(['NO_USER_ACTIVATION', 'TAB_UNDER']).category).toBe('tabunder');
  });

  it('rejects an unknown signal key', () => {
    expect(() => scoreSignals(['NOT_A_SIGNAL'])).toThrow(TypeError);
  });

  it('reports a reason for every signal', () => {
    const { reasons } = scoreSignals(['TAB_UNDER', 'CONSENT_OVERLAY']);
    expect(reasons.map((reason) => reason.id).sort()).toEqual(['consent-overlay', 'tab-under']);
    expect(reasons.every((reason) => reason.text.length > 0)).toBe(true);
  });
});

describe('classify', () => {
  const ask = scoreSignals(['TAB_UNDER']);

  it('allows a legitimate sign-in or payment pop-up without asking', () => {
    expect(classify({ result: ask, legit: true })).toEqual({ decision: 'allow', category: 'legit' });
  });

  it('applies a remembered Block even below the threshold', () => {
    const low = scoreSignals(['CONSENT_OVERLAY']);
    expect(classify({ result: low, siteRule: { popups: 'block', source: 'prompt' } }).decision).toBe('remembered-block');
  });

  it('applies a remembered Allow even above the threshold', () => {
    expect(classify({ result: ask, siteRule: { popups: 'allow', source: 'prompt' } }).decision).toBe('remembered-allow');
  });

  it('asks at exactly the threshold and allows just below it', () => {
    expect(classify({ result: scoreSignals(['PAGE_OVERLAY', 'TARGET_DIFFERENT_SITE', 'POPUP_WINDOW_FEATURES']), askThreshold: 45 }).decision).toBe('ask-pending');
    expect(classify({ result: scoreSignals(['TARGET_DIFFERENT_SITE', 'POPUP_WINDOW_FEATURES']), askThreshold: ASK_THRESHOLD }).decision).toBe('allow');
  });

  it('auto-denies notifications even when a remembered rule exists', () => {
    const note = scoreSignals(['NOTIFICATION_REQUEST']);
    expect(classify({ result: note, siteRule: { popups: 'allow', source: 'prompt' } }).decision).toBe('auto-deny');
  });
});
