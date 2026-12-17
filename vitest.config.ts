import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    testTimeout: 120_000,
    hookTimeout: 30_000,
    maxWorkers: 4,
    unstubEnvs: true,
    restoreMocks: true,
    setupFiles: ['storage/tests/mysql-setup.ts'],
    include: ['{clearinghouse,effects,runtime,gitlab,storage,scripts,colleague,executor,channels}/**/*.test.ts'],
  },
});
