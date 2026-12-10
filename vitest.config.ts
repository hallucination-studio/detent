import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: ['{bot,constitution,policy}/tests/**/*.test.ts'] },
});
