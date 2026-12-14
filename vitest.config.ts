import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 30_000,
    maxWorkers: 4,
    include: [
      '{clearinghouse,effects,verification,runtime,gitlab,storage,scripts}/tests/**/*.test.ts',
      'solutions/**/tests/**/*.test.ts',
    ],
  },
});
