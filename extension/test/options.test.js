import { describe, expect, it } from 'vitest';
import { describeRule, linesToList, settingsPatch } from '../ui/options.js';
import { decisionLine } from '../ui/popup.js';

describe('options helpers', () => {
  it('splits textarea lines', () => {
    expect(linesToList(' a.test \r\n\r\nb.test\n')).toEqual(['a.test', 'b.test']);
  });

  it('builds a settings patch with numbers', () => {
    expect(settingsPatch({ enabled: true, askThreshold: '60', notificationsAutoDeny: true, fullscreenAutoExit: false, logRetentionDays: '7' })).toEqual({
      enabled: true,
      askThreshold: 60,
      notificationsAutoDeny: true,
      fullscreenAutoExit: false,
      logRetentionDays: 7,
    });
  });

  it('describes site rules and decisions', () => {
    expect(describeRule({ popups: 'block', pauseBlocking: true })).toBe('pop-ups blocked, blocking paused');
    expect(describeRule({})).toBe('no effect');
    expect(decisionLine({ category: 'ad', decision: 'ask-block', targetSite: 'x.test' })).toBe('ad: blocked (you chose) (x.test)');
  });
});
