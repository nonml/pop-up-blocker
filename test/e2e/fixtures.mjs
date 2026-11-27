import { expect, test as base, chromium } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXTENSION_DIR = fileURLToPath(new URL('../../extension', import.meta.url));
export const PAGES = 'http://localhost:8080';
export const OTHER = 'http://127.0.0.1:8081';
export { expect };

/** Dismiss alert/confirm/beforeunload dialogs so scam pages cannot block the test. */
function autoDismiss(page) {
  page.on('dialog', (dialog) => void dialog.dismiss().catch(() => undefined));
}

// The browser under test. The default is Playwright's bundled Chromium: it is the Chrome engine,
// runs on Windows and macOS, and still allows --load-extension from the command line. Set
// POPBLOCK_BROWSER=edge to run against an installed Microsoft Edge instead.
const channel = process.env.POPBLOCK_BROWSER === 'edge' ? 'msedge' : 'chromium';

export const test = base.extend({
  // Chromium with the unpacked extension. Playwright's own `page` and `context` fixtures are replaced.
  context: async ({}, use) => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'popblock-e2e-'));
    const context = await chromium.launchPersistentContext(userDataDir, {
      channel,
      // Headless needs the new headless mode, which is the only one that loads extensions.
      headless: process.env.POPBLOCK_HEADLESS === '1',
      args: [`--disable-extensions-except=${EXTENSION_DIR}`, `--load-extension=${EXTENSION_DIR}`],
    });
    context.on('page', autoDismiss);
    await use(context);
    await context.close().catch(() => undefined);
    rmSync(userDataDir, { recursive: true, force: true });
  },

  // The extension's service worker, once its start-up work (alarms, rules) has finished.
  worker: async ({ context }, use) => {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    await worker.evaluate(async () => {
      while (!(await chrome.alarms.get('prune-log'))) await new Promise((resolve) => setTimeout(resolve, 100));
    });
    await use(worker);
  },

  extensionId: async ({ worker }, use) => {
    await use(new URL(worker.url()).host);
  },

  page: async ({ context, worker }, use) => {
    void worker;
    const page = context.pages()[0] ?? (await context.newPage());
    autoDismiss(page);
    await use(page);
  },
});

/** Click the popunder test page's body text. A locator click waits for actionability and focuses the page. */
export async function clickPopunder(page) {
  await page.getByText('Click anywhere on this page').click();
}

/** Pages that are showing the PopBlock prompt. */
export function promptPages(context) {
  return context.pages().filter((page) => page.url().includes('/ui/prompt.html'));
}

/** Wait for a prompt page and return it. */
export async function waitForPrompt(context) {
  await expect.poll(() => promptPages(context).length, { message: 'a PopBlock prompt should appear' }).toBeGreaterThan(0);
  return promptPages(context)[0];
}

export async function expectNoPrompt(context, waitMs = 2500) {
  await context.pages()[0].waitForTimeout(waitMs);
  expect(promptPages(context)).toHaveLength(0);
}

export async function pendingPrompts(worker) {
  const { pending = {} } = await worker.evaluate(() => chrome.storage.session.get('pending'));
  return Object.values(pending);
}

export async function logEntries(worker) {
  const { log = [] } = await worker.evaluate(() => chrome.storage.local.get('log'));
  return log;
}

/** Page URLs other than extension pages, for "did the ad load" checks. */
export function webUrls(context) {
  return context.pages().map((page) => page.url()).filter((url) => url.startsWith('http'));
}

/** Send a message to the service worker from an extension page, like the options page does. */
export async function callExtension(context, extensionId, type, payload) {
  const worker = context.serviceWorkers()[0];
  if (!worker) throw new Error('the extension service worker is not running');
  const url = `chrome-extension://${extensionId}/ui/options.html`;
  const pagePromise = context.waitForEvent('page');
  // context.newPage() would give the tab an opener, and PopBlock would treat a blank opened tab as
  // a pop-up. chrome.tabs.create() matches how the browser opens an extension page: no opener.
  await worker.evaluate((target) => chrome.tabs.create({ url: target }), url);
  const page = await pagePromise;
  await page.waitForLoadState('domcontentloaded');
  const reply = await page.evaluate(([t, p]) => chrome.runtime.sendMessage({ type: t, payload: p }), [type, payload]);
  await page.close();
  if (!reply.ok) throw new Error(reply.error);
  return reply.result;
}
