import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['{clearinghouse,effects,verification,scripts}/tests/**/*.test.ts'] },
});
