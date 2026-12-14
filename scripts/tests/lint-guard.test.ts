import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { checkArchitecture, inspectSource } from '../lint-guard.js';

const ledger = 'clearinghouse/src/nested/file.ts';
const effects = 'effects/src/families/file.ts';
const verification = 'verification/src/oracles.ts';

it.each(['order', 'notification', 'membership', 'email', 'opt_out', 'unsubscribe', 'reminder', 'container',
  'canary', 'image_digest', 'kube', 'jumpserver'])('checks comments and strings for %s', word => {
  expect(inspectSource(ledger, '// ' + word)).toContain(ledger + ':1 domain word');
  expect(inspectSource(ledger, 'const s = "' + word.toUpperCase() + '"')).toHaveLength(1);
});
it.each(['setTimeout(fn, 5)', 'globalThis.setInterval(fn)', 'globalThis["setImmediate"](fn)',
  "import { setTimeout as delay } from 'node:timers/promises'", 'type DagEdge = {};', 'const nextStep = 1'])
  ('rejects active machinery %s', code => {
    expect(inspectSource(ledger, code).join()).toContain('active scheduling');
  });

it.each([ledger, effects, verification])('inspects production declarations and catches in %s', path => {
  for (const text of ['class InMemoryStore {}','const myInMemoryAdapter = 1','type InMemoryDB = {}'])
    expect(inspectSource(path, text).join()).toContain('InMemory');
  for (const text of ['try {} catch {}','try {} catch (err) { /* skip */ }', 'p.catch(() => {})'])
    expect(inspectSource(path, text).join()).toContain('empty catch');
  expect(inspectSource(path, 'const = ;').join()).toContain('syntax');
  expect(inspectSource(path, 'try { db.run() } catch (err) { throw err }')).toEqual([]);
});

it.each([effects, verification])('blocks regex routing but accepts structural validation in %s', path => {
  for (const code of ['if (/发布|上线/.test(s)) run()', "new RegExp('deploy|restart')",
    'const pattern = /rollback/i', 'router.test(userIntent)', 'prompt.match(/foo/)'])
    expect(inspectSource(path, code).join()).toContain('intent routing');
  expect(inspectSource(path, 'const hash = /^[a-f0-9]{64}$/.test(value); // deploy')).toEqual([]);
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'guard-'));
  mkdirSync(join(root, 'docs'));
  for (const path of ['docs/CORE.md', 'design.md']) copyFileSync(path, join(root, path));
});
afterEach(() => rmSync(root, { recursive: true }));

it.each(['bot','constitution','policy','sop'])('rejects even an empty %s directory', dir => {
  mkdirSync(join(root, dir));
  expect(checkArchitecture(root)).toEqual([dir + ' retired directory']);
});
it.each(['docs/CORE.md', 'design.md'])('requires the core maxim in %s', path => {
  writeFileSync(join(root, path), 'DSH');
  expect(checkArchitecture(root)).toEqual([path + ' missing maxim']);
  rmSync(join(root, path));
  expect(checkArchitecture(root)).toEqual([path + ' missing maxim']);
});
it('finds nested production files and leaves later waves and test fixtures alone', () => {
  for (const path of ['skills/x.ts','experiments/x.ts','runtime/x.ts','effects/tests/x.ts','README.md',ledger]) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), 'class InMemoryStore {}');
  }
  expect(checkArchitecture(root)).toEqual([ledger + ':1 InMemory production binding']);
  writeFileSync(join(root, ledger), 'const budget = 3');
  expect(checkArchitecture(root)).toEqual([]);
});
