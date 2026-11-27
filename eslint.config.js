// @ts-check
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// Chromium extension APIs are not in the `globals` package, so declare the ones we use.
const webextensionGlobals = {
  chrome: 'readonly',
  browser: 'readonly',
};

export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', 'extension/rules/**', 'extension/lib/psl-data.js'],
  },
  js.configs.recommended,
  {
    files: ['packages/**/*.ts'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      globals: globals.node,
      parserOptions: {
        // One lint project per package, covering both src and test.
        project: ['packages/lists/tsconfig.eslint.json', 'packages/sinkhole/tsconfig.eslint.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['extension/**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.browser, ...webextensionGlobals },
    },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
  {
    // Content scripts are classic scripts: they share one global scope and define globals on purpose.
    files: ['extension/content/**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'script',
      globals: { ...globals.browser, ...webextensionGlobals },
    },
    rules: {
      'no-unused-vars': ['error', { vars: 'local', argsIgnorePattern: '^_' }],
    },
  },
  {
    files: ['**/*.config.js', '**/*.config.ts', 'eslint.config.js', 'scripts/**/*.mjs'],
    languageOptions: { globals: globals.node },
  },
  {
    // E2E specs run in Node, but pass functions to page.evaluate / worker.evaluate that run in the browser.
    files: ['test/e2e/**/*.mjs', 'test/pages/server.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser, chrome: 'readonly' } },
    rules: { 'no-empty-pattern': 'off' },
  },
);
