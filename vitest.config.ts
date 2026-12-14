import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['{clearinghouse,effects,verification,runtime,scripts}/tests/**/*.test.ts'] },
});
