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
const storage = 'storage/src/mysql.ts';
const release = 'solutions/release/src/nested/adapter.ts';
const review = '.opencodereview/rule.json';
const orders = 'trust/resource-owners/orders-release.yml';
const checkout = 'trust/resource-owners/checkout-confirmations.yml';
const standing = 'trust/authorization/standing-grants.yml';
const skill = 'skills/release/SKILL.md';
const manifest = 'solutions/release/manifest.json';
const evaluation = 'evaluations/invariants/release-invariants.json';
const knowledge = 'knowledge/constraints.yml';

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

it.each([ledger, effects, verification, runtime, gitlab, storage, release])('inspects production declarations and catches in %s', path => {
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
  for (const path of ['.gitlab-ci.yml', 'docs/CORE.md', 'design.md', 'dsh/lab.patch.yml',
    'dsh/hot-chat.patch.yml', 'dsh/LAB_AGENTS.md', review, orders, checkout, standing, skill, manifest,
    evaluation, knowledge]) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    copyFileSync(path, join(root, path));
  }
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

it('checks every CREATE TABLE in GitLab migrations and reports its original line', () => {
  const file = 'gitlab/migrations/001_init.sql';
  const path = join(root, file);
  mkdirSync(dirname(path), { recursive: true });
  const allowed = [
    '-- CREATE TABLE ignored', '/* multiline', 'CREATE TABLE ignored */',
    'CREATE TABLE IF NOT EXISTS `inbox` (id INT);',
    'CREATE TABLE approval_proposals (id INT);',
    'CREATE TABLE approval_votes (id INT);',
  ].join('\n');
  writeFileSync(path, allowed);
  expect(checkArchitecture(root)).toEqual([]);
  writeFileSync(path, [allowed, 'CREATE /* x */ TABLE jobs (id INT);',
    'create temporary table `db`.`steps` (id INT);', 'CREATE TABLE `approval votes` (id INT);'].join('\n'));
  expect(checkArchitecture(root)).toEqual([7, 8, 9].map(line => file + ':' + line + ' forbidden GitLab table'));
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
it('finds nested production files and leaves test fixtures alone', () => {
  for (const path of ['skills/x.ts','experiments/x.ts','runtime/x.ts','effects/tests/x.ts','README.md',ledger,
    'solutions/release/tests/example.ts']) {
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), 'class InMemoryStore {}');
  }
  expect(checkArchitecture(root)).toEqual([ledger + ':1 InMemory production binding']);
  writeFileSync(join(root, ledger), 'const budget = 3');
  expect(checkArchitecture(root)).toEqual([]);
});

it('includes nested solution production code and requires a manifest', () => {
  mkdirSync(join(root, dirname(release)), { recursive: true });
  writeFileSync(join(root, release), 'class InMemoryStore {}\ntry {} catch {}');
  const failures = checkArchitecture(root);
  expect(failures).toContain(release + ':1 InMemory production binding');
  expect(failures).toContain(release + ':2 empty catch');
  rmSync(join(root, manifest));
  expect(checkArchitecture(root)).toContain(manifest + ' missing');
});

it.each([
  [checkout, 'maxTotalInvocations: 100', 'maxTotalInvocations: -1', 'invalid resource owner contract'],
  [orders, 'maxStepPercent: 5', 'maxStepPercent: 101', 'invalid resource owner contract'],
  [standing, 'deltaAuthority: false', 'deltaAuthority: true', 'invalid standing grant'],
  [standing, '2027-01-13', '2027-01-14', 'invalid standing grant'],
  [standing, 'maxPerDay: 6', 'maxPerDay: 0', 'invalid standing grant'],
  [standing, 'orders/prod', 'checkout/confirmations', 'ineligible scope'],
  [skill, 'description:', 'unknown:', 'INVALID_FRONTMATTER'],
  [skill, '1. ', 'Step 1: call ', 'SCRIPTED_SKILL'],
  [skill, '1. ', 'glpat-unsafe ', 'SENSITIVE_CONTENT'],
  [manifest, '"grantsProductionAuthority": false', '"grantsProductionAuthority": true', 'MATURITY_AUTHORITY_VIOLATION'],
  [manifest, '"grantsProductionAuthority": false,', '', 'MATURITY_AUTHORITY_VIOLATION'],
  [evaluation, '"id":', 'id:', 'INVALID_EVALUATION'],
  [knowledge, 'status: confirmed', 'status: automated', 'INVALID_KNOWLEDGE'],
  [review, 'storage/**', 'unknown/**', 'missing storage/**'],
  [review, 'solutions/**', 'unknown/**', 'missing solutions/**'],
])('detects governance drift in %s for %s', (file, before, after, message) => {
  writeFileSync(join(root, file), readFileSync(file, 'utf8').replace(before, after));
  expect(checkArchitecture(root).join()).toContain(message);
});

it.each(['bot', 'constitution', 'policy', 'sop'])('rejects retired review references to %s', name => {
  const data = JSON.parse(readFileSync(review, 'utf8'));
  data.rules.push({ path: '/' + name + '/**', rule: 'stale' });
  writeFileSync(join(root, review), JSON.stringify(data));
  expect(checkArchitecture(root)).toContain(review + ' retired path');
});

it('uses byte size for review rules and fails closed on malformed JSON and missing evaluations', () => {
  const data = JSON.parse(readFileSync(review, 'utf8'));
  data.rules[0].rule = '文'.repeat(8192);
  writeFileSync(join(root, review), JSON.stringify(data));
  expect(checkArchitecture(root)).toContain(review + ' exceeds 24 KiB');
  writeFileSync(join(root, review), '{');
  rmSync(join(root, evaluation));
  expect(checkArchitecture(root)).toEqual(expect.arrayContaining([
    review + ' invalid configuration', evaluation + ' MISSING_FILE',
  ]));
});

it('checks nested runtime code for scenario coupling', () => {
  mkdirSync(join(root, dirname(runtime)), { recursive: true });
  writeFileSync(join(root, runtime), 'const subject = "membership";');
  expect(checkArchitecture(root)).toEqual([runtime + ':1 scenario word']);
});

it.each(['tool-bash', 'tool-fs', 'tool-fs-search', 'time-context', 'tool-todo', 'tool-subagent',
  'tool-subagent-control', 'tool-subagent-fork'])(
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
    ...['deliverable-file-references', 'file-reference-local'].map(id =>
      [id + '\n  disabled: true', id + '\n  disabled: false', id + ' must be disabled']),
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

it('pins the exact foreground-only bash configuration in lab', () => {
  const file = 'dsh/lab.patch.yml';
  for (const change of ['enableRunInBackground: true', 'other: false', 'enableRunInBackground: false\n    extra: 1']) {
    writeFileSync(join(root, file), readFileSync(file, 'utf8').replace('enableRunInBackground: false', change));
    expect(checkArchitecture(root)).toContain(file + ' tool-bash configuration drift');
  }
});

it('rejects verbose and scenario-specific engineering contracts', () => {
  const file = 'dsh/LAB_AGENTS.md';
  for (const text of ['order', 'notification', 'membership', 'email', 'opt-out', 'deduplication',
    '订单', '退订', '1. Inspect the workspace', 'Step 1', 'boundary\n'.repeat(40)]) {
    writeFileSync(join(root, file), text);
    expect(checkArchitecture(root).join()).toContain(file);
  }
});
