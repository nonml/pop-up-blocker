import { defineConfig } from 'vitest/config';

// Root config runs all three workspaces. Each project has its own environment.
export default defineConfig({
  test: {
    projects: [
      {
        extends: false,
        test: {
          name: 'lists',
          root: 'packages/lists',
          include: ['test/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        extends: false,
        test: {
          name: 'sinkhole',
          root: 'packages/sinkhole',
          include: ['test/**/*.test.ts'],
          environment: 'node',
        },
      },
      'extension/vitest.config.js',
    ],
  },
});
