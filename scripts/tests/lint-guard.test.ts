import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { checkArchitecture, inspectSource } from '../lint-guard.js';

const ledger = 'clearinghouse/src/nested/file.ts';
const runtime = 'runtime/src/a/b.ts';
const effects = 'effects/src/families/file.ts';
const verification = 'verification/src/oracles.ts';
const gitlab = 'gitlab/src/control/entry.ts';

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

it.each([ledger, effects, verification, runtime, gitlab])('inspects production declarations and catches in %s', path => {
  for (const text of ['class InMemoryStore {}','const myInMemoryAdapter = 1','type InMemoryDB = {}'])
    expect(inspectSource(path, text).join()).toContain('InMemory');
  for (const text of ['try {} catch {}','try {} catch (err) { /* skip */ }', 'p.catch(() => {})'])
    expect(inspectSource(path, text).join()).toContain('empty catch');
  expect(inspectSource(path, 'const = ;').join()).toContain('syntax');
  expect(inspectSource(path, 'try { db.run() } catch (err) { throw err }')).toEqual([]);
});

it.each([effects, verification, runtime, gitlab])('blocks regex routing but accepts structural validation in %s', path => {
  for (const code of ['if (/发布|上线/.test(s)) run()', "new RegExp('deploy|restart')",
    'const pattern = /rollback/i', 'router.test(userIntent)', 'prompt.match(/foo/)'])
    expect(inspectSource(path, code).join()).toContain('intent routing');
  expect(inspectSource(path, 'const hash = /^[a-f0-9]{64}$/.test(value); // deploy')).toEqual([]);
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'guard-'));
  mkdirSync(join(root, 'docs'));
  mkdirSync(join(root, 'dsh'));
  copyFileSync('.gitlab-ci.yml', join(root, '.gitlab-ci.yml'));
  for (const path of ['docs/CORE.md', 'design.md', 'dsh/lab.patch.yml', 'dsh/hot-chat.patch.yml', 'dsh/LAB_AGENTS.md']) copyFileSync(path, join(root, path));
});
afterEach(() => rmSync(root, { recursive: true }));

it('allows only transport and approval storage under gitlab/src', () => {
  for (const name of ['inbox','approval_proposals','approval_votes'])
    expect(inspectSource(gitlab, 'db.exec("CREATE TABLE IF NOT EXISTS ' + name + ' (id TEXT) STRICT")')).toEqual([]);
  for (const text of ['CREATE TABLE jobs', 'create TEMP table if not exists "business"', 'CREATE TABLE main.steps',
    'CREATE TABLE "inbox-extra"', 'CREATE TABLE ${name}', 'CREATE TABLE inbox (id TEXT); CREATE TABLE IF NOT EXISTS runs']) {
    expect(inspectSource(gitlab, 'db.exec(`' + text + '`)').join()).toContain('forbidden GitLab table');
  }
  mkdirSync(join(root, dirname(gitlab)), { recursive: true });
  writeFileSync(join(root, gitlab), "db.exec('create table workflow')");
  expect(checkArchitecture(root).join()).toContain('forbidden GitLab table');
  expect(inspectSource('gitlab/src/approvals.ts', 'const match = /approve|deploy/').join()).toContain('intent routing');
});

it('pins the five ordered coarse labels', () => {
  const labels = ['bot::working','bot::waiting-approval','bot::deploying','bot::done','bot::blocked'];
  expect(inspectSource(gitlab, 'const states = ' + JSON.stringify(labels))).toEqual([]);
  for (const changed of [labels.slice(0,4), labels.toReversed(), [...labels, 'bot::other']])
    expect(inspectSource(gitlab, 'const states = ' + JSON.stringify(changed)).join()).toContain('invalid coarse labels');
});

it.each([
  ['mr_iid: {type: number', 'mr_iid: {type: string', 'input mr_iid'],
  ['[a-z0-9_/-]', '[A-Z]', 'input resource_scope'],
  ['[a-f0-9]{64}', '[a-f0-9]{8}', 'input change_digest'],
  ['service: {type:', 'service: {options: [only], type:', 'input service'],
  ['[a-z0-9_-]', '[0-9]', 'input service'],
  ['id_tokens:', 'tokens:', 'missing id_tokens'],
  ['resource_group:', 'resource:', 'invalid resource_group'],
])('rejects CI drift in %s', (before, after, reason) => {
  const path = join(root, '.gitlab-ci.yml');
  writeFileSync(path, readFileSync(path, 'utf8').replace(before, after));
  expect(checkArchitecture(root).join()).toContain(reason);
});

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

it('checks nested runtime code for scenario coupling', () => {
  mkdirSync(join(root, dirname(runtime)), { recursive: true });
  writeFileSync(join(root, runtime), 'const subject = "membership";');
  expect(checkArchitecture(root)).toEqual([runtime + ':1 scenario word']);
});

it.each(['tool-bash', 'tool-fs', 'tool-fs-search', 'tool-todo', 'tool-subagent'])(
  'keeps %s enabled in the lab', plugin => {
    const file = 'dsh/lab.patch.yml';
    const path = join(root, file);
    writeFileSync(path, readFileSync(path, 'utf8') + '\n- id: ' + plugin + '\n  disabled: true\n');
    expect(checkArchitecture(root)).toContain(file + ' ' + plugin + ' must stay enabled');
  });

it.each(['lab', 'hot-chat'])('locks %s plugin, instruction, skills and MCP boundaries', mode => {
  const file = 'dsh/' + mode + '.patch.yml';
  const path = join(root, file);
  const original = readFileSync(path, 'utf8');
  for (const [before, after, rule] of [
    ['tool-web\n  disabled: true', 'tool-web\n  disabled: false', 'tool-web must be disabled'],
    ['projectRootMarkers: []', 'projectRootMarkers: [".git"]', 'agent-instructions configuration drift'],
    ['["AGENTS.md"]', '["CLAUDE.md"]', 'agent-instructions configuration drift'],
    ['includeDefaultRoots: false', 'includeDefaultRoots: true', 'skill-filesystem configuration drift'],
    ['BOT_TURN_TOKEN', 'UNTRUSTED', 'mcp-manager configuration drift'],
  ]) {
    writeFileSync(path, original.replace(before, after));
    expect(checkArchitecture(root)).toContain(file + ' ' + rule);
  }
  writeFileSync(path, original + '\n- id: tool-todo\n  disabled: true\n');
  expect(checkArchitecture(root)).toContain(file + ' tool-todo must stay enabled');
  writeFileSync(path, original + '\n- id: tool-web\n  disabled: false\n');
  expect(checkArchitecture(root)).toContain(file + ' duplicate plugin');
  rmSync(path);
  expect(checkArchitecture(root)).toContain(file + ' missing');
});

it.each(['tool-bash', 'tool-fs', 'tool-fs-search'])('keeps %s out of fast chat', plugin => {
  const file = 'dsh/hot-chat.patch.yml';
  const path = join(root, file);
  writeFileSync(path, readFileSync(path, 'utf8').replace(plugin + '\n  disabled: true', plugin + '\n  disabled: false'));
  expect(checkArchitecture(root)).toContain(file + ' ' + plugin + ' must be disabled');
});

it('rejects verbose and scenario-specific engineering contracts', () => {
  const file = 'dsh/LAB_AGENTS.md';
  for (const text of ['order', 'notification', 'membership', 'email', 'opt-out', 'deduplication',
    '订单', '退订', '1. Inspect the workspace', 'Step 1', 'boundary\n'.repeat(40)]) {
    writeFileSync(join(root, file), text);
    expect(checkArchitecture(root).join()).toContain(file);
  }
});
