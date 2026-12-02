import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@detent/notify': fileURLToPath(new URL('./packages/notify/src/index.ts', import.meta.url)),
      '@detent/core': fileURLToPath(new URL('./packages/core/src/index.ts', import.meta.url)),
      '@detent/claude-code-bridge': fileURLToPath(new URL('./packages/claude-code-bridge/src/index.ts', import.meta.url)),
    },
  },
  test: { include: ['packages/*/tests/**/*.test.ts'] },
});
