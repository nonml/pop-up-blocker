import { OTHER, PAGES, callExtension, clickPopunder, expect, expectNoPrompt, logEntries, pendingPrompts, promptPages, test, waitForPrompt, webUrls } from './fixtures.mjs';

const LANDING = `${OTHER}/landing.html`;

test.describe('pop-ups that must ask', () => {
  test('pop-under on any click: held on the prompt, Block keeps the ad from loading', async ({ page, context, worker }) => {
    await page.goto(`${PAGES}/popunder-click-anywhere.html`);
    await clickPopunder(page);
    const prompt = await waitForPrompt(context);
    const [pending] = await pendingPrompts(worker);
    expect(pending.category).toBe('ad');
    expect(webUrls(context).some((url) => url.includes('landing.html'))).toBe(false);

    await prompt.getByRole('button', { name: /^Block/ }).click();
    await expect.poll(() => promptPages(context).length).toBe(0);
    expect(webUrls(context).some((url) => url.includes('landing.html'))).toBe(false);
    await expect.poll(async () => (await logEntries(worker)).at(-1)).toEqual(expect.objectContaining({ decision: 'ask-block', category: 'ad' }));
  });

  test('pop-under: Allow loads the ad once', async ({ page, context }) => {
    await page.goto(`${PAGES}/popunder-click-anywhere.html`);
    await clickPopunder(page);
    const prompt = await waitForPrompt(context);
    await prompt.getByRole('button', { name: /^Allow/ }).click();
    await expect.poll(() => webUrls(context).some((url) => url.includes('landing.html'))).toBe(true);
  });

  test('keyboard: B blocks and the prompt has a dialog role with focus on Block', async ({ page, context }) => {
    await page.goto(`${PAGES}/popunder-click-anywhere.html`);
    await clickPopunder(page);
    const prompt = await waitForPrompt(context);
    await expect(prompt.getByRole('dialog')).toBeVisible();
    await expect(prompt.getByRole('button', { name: /^Block/ })).toBeFocused();
    await prompt.keyboard.press('b');
    await expect.poll(() => promptPages(context).length).toBe(0);
  });

  test('transparent overlay click-jack', async ({ page, context, worker }) => {
    await page.goto(`${PAGES}/transparent-overlay-clickjack.html`);
    await page.getByRole('button', { name: 'Play video' }).click({ force: true });
    await waitForPrompt(context);
    expect((await pendingPrompts(worker))[0].category).toBe('ad');
  });

  test('tab-under offers to restore the original page', async ({ page, context, worker }) => {
    await page.goto(`${PAGES}/tabunder.html`);
    await page.getByRole('button', { name: 'Read more' }).click();
    const prompt = await waitForPrompt(context);
    expect((await pendingPrompts(worker))[0].category).toBe('tabunder');
    await expect(prompt.getByRole('button', { name: 'Restore original page' })).toBeVisible();
    await prompt.getByRole('button', { name: 'Restore original page' }).click();
    await expect.poll(() => page.url()).toContain('tabunder.html');
  });

  test('redirect chain', async ({ page, context, worker }) => {
    await page.goto(`${PAGES}/redirect-chain.html`);
    await waitForPrompt(context);
    expect((await pendingPrompts(worker))[0].category).toBe('redirect');
  });

  test('fake virus page: prompt in its own window, Block goes to the blocked page', async ({ page, context, worker }) => {
    await page.goto(`${PAGES}/fake-virus-scam.html`);
    const prompt = await waitForPrompt(context);
    const [pending] = await pendingPrompts(worker);
    expect(pending.category).toBe('scam');
    expect(pending.placement).toBe('window');
    await prompt.getByRole('button', { name: /^Block/ }).click();
    await expect.poll(() => page.url()).toContain('blocked.html?r=scam');
  });

  test('hidden cross-site iframe that opens a window', async ({ page, context, worker }) => {
    await page.goto(`${PAGES}/iframe-window-open.html`);
    await waitForPrompt(context);
    expect((await pendingPrompts(worker))[0].category).toBe('ad');
  });

  test('about:blank window written by the page: prompt in a separate window', async ({ page, context, worker }) => {
    await page.goto(`${PAGES}/about-blank-write-popup.html`);
    await waitForPrompt(context);
    const [pending] = await pendingPrompts(worker);
    expect(pending.placement).toBe('window');
    expect(pending.category).toBe('ad');
  });

  test('flood of ten pop-ups becomes one prompt and Block closes them all', async ({ page, context, worker }) => {
    await page.goto(`${PAGES}/popup-flood.html`);
    await page.getByRole('button', { name: /10 pop-ups/ }).click();
    const prompt = await waitForPrompt(context);
    await expect.poll(async () => (await pendingPrompts(worker))[0]?.count).toBe(10);
    expect(await pendingPrompts(worker)).toHaveLength(1);
    await prompt.getByRole('button', { name: /^Block/ }).click();
    await expect.poll(() => context.pages().length).toBe(1);
  });
});

test.describe('automatic handling', () => {
  test('notification request is denied without a browser permission prompt', async ({ page, context, worker }) => {
    await page.goto(`${PAGES}/notification-spam.html`);
    await page.getByRole('button', { name: 'Allow notifications' }).click();
    await expect(page.locator('#result')).toContainText('denied');
    expect((await logEntries(worker)).some((e) => e.category === 'notification' && e.decision === 'auto-deny')).toBe(true);
    expect(promptPages(context)).toHaveLength(0);
  });

  test('fullscreen takeover is exited', async ({ page, worker }) => {
    await page.goto(`${PAGES}/fullscreen-takeover.html`);
    await page.getByRole('button', { name: 'Start' }).click();
    await expect.poll(() => logEntries(worker).then((log) => log.some((e) => e.decision === 'auto-exit'))).toBe(true);
    await expect.poll(() => page.evaluate(() => document.fullscreenElement === null)).toBe(true);
  });
});

test.describe('things that must not ask', () => {
  test('known sign-in pop-up', async ({ page, context }) => {
    await context.route('https://github.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<h1>stub</h1>' }));
    await page.goto(`${PAGES}/legit-oauth-popup.html`);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect.poll(() => webUrls(context).some((url) => url.startsWith('https://github.com/login/oauth'))).toBe(true);
    await expectNoPrompt(context);
  });

  test('ordinary link that opens a new tab', async ({ page, context }) => {
    await page.goto(`${PAGES}/legit-target-blank-link.html`);
    await page.getByRole('link', { name: 'Open the other page' }).click();
    await expect.poll(() => webUrls(context).includes(LANDING)).toBe(true);
    await expectNoPrompt(context);
  });

  test('cookie consent banner', async ({ page, context, worker }) => {
    await page.goto(`${PAGES}/cookie-consent-banner.html`);
    await expectNoPrompt(context, 3000);
    expect((await logEntries(worker)).filter((e) => e.decision === 'ask-pending')).toHaveLength(0);
  });

  test('fullscreen on a video the user asked for', async ({ page, context, worker }) => {
    await page.goto(`${PAGES}/video-fullscreen.html`);
    await page.getByRole('button', { name: 'Fullscreen the video' }).click();
    await expect.poll(() => page.evaluate(() => document.fullscreenElement?.tagName)).toBe('VIDEO');
    await page.waitForTimeout(1500);
    expect(await page.evaluate(() => document.fullscreenElement?.tagName)).toBe('VIDEO');
    expect((await logEntries(worker)).some((e) => e.decision === 'auto-exit')).toBe(false);
    expect(promptPages(context)).toHaveLength(0);
  });
});

test.describe('remembered block', () => {
  test('window.open on a site set to Block creates no window at all', async ({ page, context, worker, extensionId }) => {
    await callExtension(context, extensionId, 'site-rule:set', { key: 'localhost', rule: { popups: 'block', source: 'prompt' } });
    await page.goto(`${PAGES}/popunder-click-anywhere.html`);
    const before = context.pages().length;
    await clickPopunder(page);
    await expect.poll(async () => (await logEntries(worker)).some((e) => e.decision === 'remembered-block')).toBe(true);
    expect(context.pages().length).toBe(before);
    expect(webUrls(context).some((url) => url.includes('landing.html'))).toBe(false);
  });
});

test.describe('remembered allow', () => {
  test('Allow on the prompt stops the same site asking again', async ({ page, context, worker, extensionId }) => {
    await page.goto(`${PAGES}/popup-flood.html`);
    await page.getByRole('button', { name: /10 pop-ups/ }).click();
    const prompt = await waitForPrompt(context);
    await prompt.getByRole('button', { name: /^Allow/ }).click();

    // The answer is remembered for the site.
    await expect
      .poll(async () => (await callExtension(context, extensionId, 'site-rules:get')).localhost?.popups)
      .toBe('allow');

    // The same site asks again: it must not, because the answer was remembered.
    await page.getByRole('button', { name: /10 pop-ups/ }).click();
    await expect.poll(() => logEntries(worker).then((log) => log.some((entry) => entry.decision === 'remembered-allow'))).toBe(true);
    await page.waitForTimeout(1500);
    expect(promptPages(context)).toHaveLength(0);
  });
});

test.describe('"This was wrong" feedback', () => {
  test('a blocked pop-up marked wrong allows that site next time', async ({ page, context, worker, extensionId }) => {
    await page.goto(`${PAGES}/popunder-click-anywhere.html`);
    await clickPopunder(page);
    const prompt = await waitForPrompt(context);
    await prompt.getByRole('button', { name: /^Block/ }).click();
    await expect.poll(() => logEntries(worker).then((l) => l.length)).toBeGreaterThan(0);
    const [entry] = (await logEntries(worker)).slice(-1);
    await callExtension(context, extensionId, 'log:feedback', { id: entry.id });
    const rules = await callExtension(context, extensionId, 'site-rules:get');
    expect(rules.localhost).toEqual(expect.objectContaining({ popups: 'allow', source: 'feedback' }));
  });
});
