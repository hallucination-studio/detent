import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ['gitlab token literal', /\bglpat-[A-Za-z0-9_-]{20,}\b/],
  ['github token literal', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ['api key literal', /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/],
  ['aws access key literal', /\bAKIA[0-9A-Z]{16}\b/],
  ['slack token literal', /\bxox[baprs]-[A-Za-z0-9-]{20,}\b/],
  ['private key literal', /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/],
];

const SOURCE_GLOBS = ['**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}'];
const EXCLUDE_GLOBS = ['**/node_modules/**', 'dist/**', 'coverage/**', 'tmp/**', '**/tests/**', '**/__tests__/**', '**/*.test.*', '**/*.spec.*'];

export function inspectSource(file: string, source: string): string[] {
  const failures: string[] = [];
  const lines = source.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const [label, pattern] of SECRET_PATTERNS) {
      if (pattern.test(line)) {
        failures.push(`${file}:${i + 1} ${label}`);
      }
    }
  }
  return failures;
}

export function checkArchitecture(root: string): string[] {
  const failures: string[] = [];
  for (const file of globSync(SOURCE_GLOBS, { cwd: root, exclude: EXCLUDE_GLOBS })) {
    failures.push(...inspectSource(file, readFileSync(join(root, file), 'utf8')));
  }
  return failures;
}

if (import.meta.main) {
  const failures = checkArchitecture(process.cwd());
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  }
}
