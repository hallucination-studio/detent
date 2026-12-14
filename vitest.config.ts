import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: { include: [
    '{clearinghouse,effects,verification,runtime,gitlab,scripts}/tests/**/*.test.ts',
    'solutions/**/tests/**/*.test.ts',
  ] },
});
