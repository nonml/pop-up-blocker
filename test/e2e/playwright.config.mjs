import { defineConfig } from '@playwright/test';

// The tests launch the browser themselves (a persistent context with the unpacked extension), so
// there is no `use.browserName` here. One worker: each test owns a full browser window.
export default defineConfig({
  testDir: '.',
  testMatch: '**/*.spec.mjs',
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  webServer: {
    command: 'node test/pages/server.mjs',
    url: 'http://127.0.0.1:8080/index.html',
    reuseExistingServer: true,
    cwd: '../..',
  },
});
