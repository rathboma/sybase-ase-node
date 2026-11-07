import { defineConfig, type ViteUserConfig } from 'vitest/config';

const config: ViteUserConfig = defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['test/unit/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          exclude: ['test/integration/serial/**'],
          testTimeout: 30_000,
        },
      },
      {
        // jConnect against the driver over a corpus of queries (docs/TESTING.md
        // §4): opt-in, RUN_DIFFERENTIAL=1, never part of `npm test`.
        test: {
          name: 'differential',
          include: ['test/differential/**/*.test.ts'],
          testTimeout: 60_000,
        },
      },
      {
        // Tests that change server configuration (sp_configure): one file at
        // a time, after the integration project, so nothing else sees it.
        test: {
          name: 'integration-serial',
          include: ['test/integration/serial/**/*.test.ts'],
          fileParallelism: false,
          sequence: { groupOrder: 1 },
          testTimeout: 30_000,
        },
      },
    ],
  },
});

export default config;
