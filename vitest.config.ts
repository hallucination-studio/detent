import { defineConfig } from 'vitest/config';

const testFiles = '{clearinghouse,effects,runtime,gitlab,storage,scripts,colleague,executor,channels}/**/*.test.ts';
const integrationFiles = '{clearinghouse,effects,runtime,gitlab,storage,scripts,colleague,executor,channels}/**/*.integration.test.ts';

export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 30_000,
    maxWorkers: 4,
    unstubEnvs: true,
    restoreMocks: true,
    projects: [
      {
        extends: true,
        test: {
          name: 'unit',
          include: [testFiles],
          exclude: [integrationFiles],
        },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          maxWorkers: 7,
          maxConcurrency: 4,
          // Vitest requires distinct group orders for projects with different worker limits.
          sequence: { groupOrder: 1 },
          include: [integrationFiles],
          setupFiles: ['storage/tests/mysql-setup.ts'],
        },
      },
    ],
  },
});
