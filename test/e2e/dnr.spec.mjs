import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXTENSION_DIR, OTHER, callExtension, expect, test } from './fixtures.mjs';

const RULES = join(EXTENSION_DIR, 'rules');
const AD_HOST = 'adnxs.com';

/** A domain the static threat ruleset blocks. It is only ever requested through a stubbed route. */
function aThreatDomain() {
  const rules = JSON.parse(readFileSync(join(RULES, 'threats.json'), 'utf8'));
  return rules[0].condition.requestDomains[0];
}

/** True when the page's request to `url` was blocked by the browser. */
async function isBlocked(page, url) {
  return page.evaluate(async (target) => {
    try {
      await fetch(target, { mode: 'no-cors', cache: 'no-store' });
      return false;
    } catch {
      return true;
    }
  }, url);
}

test.describe('network rules', () => {
  test('a known ad domain is blocked and an ordinary one is not', async ({ page, context }) => {
    // If the rule failed, the request would reach this stub instead of the real network.
    await context.route(`https://${AD_HOST}/**`, (route) => route.fulfill({ body: 'not blocked' }));
    await page.goto(`${OTHER}/landing.html`);
    expect(await isBlocked(page, `https://${AD_HOST}/ut/v3`)).toBe(true);
    expect(await isBlocked(page, `${OTHER}/landing.html`)).toBe(false);
  });

  test('a threat-list site goes to the blocked page before it loads', async ({ page, context }) => {
    const domain = aThreatDomain();
    await context.route(`**://${domain}/**`, (route) => route.fulfill({ contentType: 'text/html', body: '<h1>NOT BLOCKED (test stub)</h1>' }));
    await page.goto(`http://${domain}/`).catch(() => undefined);
    await expect.poll(() => page.url()).toContain('/ui/blocked.html?r=threat');
    await expect(page.getByText('malware or phishing list')).toBeVisible();
  });

  test('"Allow this site" needs a second step and can be cancelled', async ({ page, context }) => {
    const domain = aThreatDomain();
    await context.route(`**://${domain}/**`, (route) => route.fulfill({ contentType: 'text/html', body: '<h1>stub</h1>' }));
    await page.goto(`http://${domain}/`).catch(() => undefined);
    await expect.poll(() => page.url()).toContain('blocked.html');
    await expect(page.locator('#confirm')).toBeHidden();
    await page.getByRole('button', { name: /Allow this site/ }).click();
    await expect(page.locator('#confirm')).toBeVisible();
    await expect(page.locator('#confirm-text')).toContainText('malware or phishing');
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('#confirm')).toBeHidden();
  });

  test('a site on the user deny list goes to the blocked page', async ({ page, context, extensionId }) => {
    await context.route('**://denied-by-user.test/**', (route) => route.fulfill({ body: 'NOT BLOCKED' }));
    await callExtension(context, extensionId, 'domain-rules:set', { allow: [], deny: ['denied-by-user.test'] });
    await page.goto('http://denied-by-user.test/').catch(() => undefined);
    await expect.poll(() => page.url()).toContain('/ui/blocked.html?r=user');
  });

  test('pausing blocking on a site lets its own requests through', async ({ page, context, extensionId }) => {
    await context.route(`https://${AD_HOST}/**`, (route) => route.fulfill({ body: 'stub' }));
    await page.goto(`${OTHER}/landing.html`);
    expect(await isBlocked(page, `https://${AD_HOST}/ut/v3`)).toBe(true);

    await callExtension(context, extensionId, 'site-rule:set', { key: '127.0.0.1', rule: { pauseBlocking: true, source: 'options' } });
    await page.goto(`${OTHER}/landing.html`);
    expect(await isBlocked(page, `https://${AD_HOST}/ut/v3`)).toBe(false);

    await callExtension(context, extensionId, 'site-rule:set', { key: '127.0.0.1', rule: null });
    await page.goto(`${OTHER}/landing.html`);
    expect(await isBlocked(page, `https://${AD_HOST}/ut/v3`)).toBe(true);
  });
});

test.describe('daily list delta', () => {
  const originalMeta = readFileSync(join(RULES, 'delta-meta.json'), 'utf8');
  const originalDelta = readFileSync(join(RULES, 'delta.json'), 'utf8');
  test.afterAll(() => {
    writeFileSync(join(RULES, 'delta-meta.json'), originalMeta);
    writeFileSync(join(RULES, 'delta.json'), originalDelta);
  });

  // This settles the open assumption in spec 5.2: does the browser serve a file of an unpacked
  // extension that changed on disk after the extension loaded, without a reload?
  test('a domain that exists only in the delta is blocked after "Check now", without a reload', async ({ page, context, extensionId }) => {
    const domain = 'delta-only-ad.test';
    await context.route(`https://${domain}/**`, (route) => route.fulfill({ body: 'stub' }));
    await page.goto(`${OTHER}/landing.html`);
    expect(await isBlocked(page, `https://${domain}/x.js`)).toBe(false);

    writeFileSync(
      join(RULES, 'delta.json'),
      JSON.stringify([{ id: 1_000_000, priority: 1, action: { type: 'block' }, condition: { requestDomains: [domain], resourceTypes: ['script', 'xmlhttprequest', 'image', 'other'] } }]),
    );
    writeFileSync(join(RULES, 'delta-meta.json'), JSON.stringify({ generatedAt: new Date().toISOString(), count: 1 }));

    const result = await callExtension(context, extensionId, 'lists:check');
    expect(result.status, `lists:check said ${result.status}; if "unreadable", the browser did not serve the changed file and the reload fallback is needed`).toBe('applied');
    expect(await isBlocked(page, `https://${domain}/x.js`)).toBe(true);
  });
});
