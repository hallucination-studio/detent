import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { checkArchitecture, inspectSource } from '../lint-guard.js';

it('detects real token and private key literals with exact line numbers', () => {
  const samples = [
    ['gitlab token literal', 'const t = "glpat-' + 'A1b2C3d4E5f6G7h8I9j0K1";'],
    ['github token literal', 'const t = "ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1";'],
    ['api key literal', 'const t = "sk-' + 'A1b2C3d4E5f6G7h8I9j0K1";'],
    ['aws access key literal', 'const t = "AKIA' + '1234567890ABCDEF";'],
    ['slack token literal', 'const t = "xoxb-' + '1234567890-abcdef123456";'],
    ['private key literal', 'const k = "-----BEGIN ' + 'OPENSSH PRIVATE KEY-----";'],
  ] as const;
  for (const [label, code] of samples) {
    expect(inspectSource('src/config.ts', '// header\n' + code)).toEqual(['src/config.ts:2 ' + label]);
  }
});

it('does not flag short test tokens, vendors, phrases, prompts or parser patterns', () => {
  const code = [
    'const sample = "glpat-example";',
    'class JumpServerClient { provider = "gitlab"; }',
    'const workflow = { rules: [], steps: ["deploy", "order_api", "helm", "ansible"] };',
    'const token = /[a-z]+/iy;',
    'const words = query.split(/[^\\p{L}\\p{N}]+/gu);',
    'if (e.message.includes("not found")) recover();',
    'try { run() } catch {}',
    'const note = "TODO: refine later";',
    'const prompt = "Use numeric repo IDs";',
  ].join('\n');
  expect(inspectSource('executor/gateway/classifier.ts', code)).toEqual([]);
  expect(inspectSource('clearinghouse/src/ledger.ts', code)).toEqual([]);
  expect(inspectSource('colleague/engineering/context.ts', code)).toEqual([]);
});

it('scans JS and TS files under root and skips excluded directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'guard-'));
  function put(path: string, content: string) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  try {
    put('src/ok.ts', 'export const ok = true;\n');
    put('node_modules/pkg/index.js', 'const t = "ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1";\n');
    put('dist/bundle.mjs', 'const t = "AKIA' + '1234567890ABCDEF";\n');
    expect(checkArchitecture(root)).toEqual([]);
    put('executor/leak.ts', 'const k = "-----BEGIN ' + 'PRIVATE KEY-----";\n');
    expect(checkArchitecture(root)).toEqual(['executor/leak.ts:1 private key literal']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
