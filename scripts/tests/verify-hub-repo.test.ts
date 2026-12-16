import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { verifyHubRepo } from '../verify-hub-repo.js';

const ci = '.gitlab-ci.yml';
const template = readFileSync('templates/hub/.gitlab-ci.yml', 'utf8');
const owners = '.gitlab/CODEOWNERS';
const contract = 'trust/resource-owners/orders-release.yml';
const grants = 'trust/authorization/standing-grants.yml';
const skill = 'skills/release/SKILL.md';
const frozen = '/opt/detent-runner/dist/scripts/run-protected-job.js';
const verifier = 'node /opt/detent-runner/dist/scripts/verify-hub-repo.js';
let root: string;

function put(path: string, contents = readFileSync(path, 'utf8')) {
  mkdirSync(join(root, dirname(path)), { recursive: true });
  writeFileSync(join(root, path), contents);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'detent-hub-'));
  put(ci, template);
  put(owners, '/trust/ @owners\n/.gitlab-ci.yml @maintainers\n');
  put(contract);
  put(grants, 'standingGrants: []\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('accepts a minimal Hub with empty standing grants and no evolution files', () => {
  expect(verifyHubRepo(root)).toEqual([]);
});

it('rejects a regular file as the Hub directory', () => {
  expect(verifyHubRepo(join(root, ci))).toEqual(['Hub repository directory required']);
});

it('accepts T3-A standing grants and all four evolution tracks', () => {
  for (const file of [grants, skill, 'knowledge/constraints.yml', 'solutions/release/manifest.json',
    'evaluations/invariants/release-invariants.json']) put(file);
  mkdirSync(join(root, 'solutions/release/src'));
  expect(verifyHubRepo(root)).toEqual([]);
});

it.each(['clearinghouse', 'effects', 'verification', 'runtime', 'gitlab', 'storage', 'dsh', 'docker'])(
  'rejects the engine directory %s', dir => {
    mkdirSync(join(root, dir));
    expect(verifyHubRepo(root)).toEqual([dir + ' engine directory forbidden in hub repo']);
  });

it.each(['agents', 'workflows', 'bot', 'constitution', 'policy', 'sop'])('rejects retired %s', dir => {
  mkdirSync(join(root, dir));
  expect(verifyHubRepo(root)).toEqual([dir + ' retired directory']);
});

it.each([owners, ci])('requires a regular %s', path => {
  rmSync(join(root, path));
  expect(verifyHubRepo(root)).toContain(path + ' missing');
  symlinkSync(resolve(path), join(root, path));
  expect(verifyHubRepo(root)).toContain(path + ' missing');
});

it.each(['', '/trust/ @owners', '# /trust/ @owners\n/.gitlab-ci.yml @owners'])(
  'requires both CODEOWNERS patterns in %s', content => {
    put(owners, content);
    expect(verifyHubRepo(root)).toContain(owners + ' incomplete');
  });

it.each([
  [frozen, 'scripts/run-protected-job.ts', 'invalid script in independent-verify'],
  ['verify-hub:', 'other-job:', 'missing verify-hub'],
  [verifier, 'echo ' + verifier, 'invalid script in verify-hub'],
  ['verify-hub:', 'verify-hub:\n  id_tokens: {}', 'forbidden id_tokens in verify-hub'],
  ['verify-hub:', 'verify-hub:\n  extends: independent-verify', 'forbidden id_tokens in verify-hub'],
  ['verify-hub:', 'verify-hub:\n  before_script: [npm ci]', 'invalid script in verify-hub'],
  [verifier, 'npm ci, ' + verifier, 'invalid script in verify-hub'],
  [verifier, verifier + ', npm test', 'invalid script in verify-hub'],
  ['access: none', 'access: all', 'invalid artifacts.access in protected-execute'],
  ['tags: [detent-protected]', 'tags: []', 'invalid tags in scheduled-reconcile'],
  ['independent-verify:', 'independent-verify:\n  artifacts: false', 'invalid artifacts.access in independent-verify'],
  ['scheduled-evolution-audit:', 'scheduled-evolution-audit:\n  tags: []', 'invalid tags in scheduled-evolution-audit'],
  ['protected-evolution-gate:', 'protected-evolution-gate:\n  artifacts: {access: all}', 'invalid artifacts.access in protected-evolution-gate'],
  ['type: number', 'type: string', 'invalid input mr_iid'],
  ['id_tokens:', 'tokens:', 'missing id_tokens in independent-verify'],
  ['resource_group:', 'group:', 'invalid resource_group in protected-execute'],
])('rejects Hub CI drift from %s to %s', (before, after, reason) => {
  put(ci, template.replace(before, after));
  expect(verifyHubRepo(root)).toContain(ci + ' ' + reason);
});

it('also accepts direct tags and artifact protection', () => {
  put(ci, template.replaceAll('extends: .protected', 'tags: [detent-protected]\n  artifacts: {access: none}'));
  expect(verifyHubRepo(root)).toEqual([]);
});

it('requires at least one valid owner contract and unique resource scopes', () => {
  rmSync(join(root, 'trust/resource-owners'), { recursive: true });
  expect(verifyHubRepo(root)).toContain('trust/resource-owners missing contracts');
  put(contract, '{}');
  expect(verifyHubRepo(root)).toContain(contract + ' invalid resource owner contract');
  put(contract);
  put('trust/resource-owners/other.yaml', readFileSync(contract, 'utf8'));
  expect(verifyHubRepo(root).join()).toContain('duplicate resource scope');
});

it('rejects absent or malformed grants and grants without a T3-A owner', () => {
  rmSync(join(root, grants));
  expect(verifyHubRepo(root)).toContain(grants + ' invalid standing grant');
  put(grants, 'standingGrants: [{}]');
  expect(verifyHubRepo(root)).toContain(grants + ' invalid standing grant');
  put(grants);
  put(contract, readFileSync(contract, 'utf8').replace('T3-A', 'T3-B'));
  expect(verifyHubRepo(root)).toContain(grants + ' duplicate rule or ineligible scope');
});

it.each([['Step 1: run a command', 'SCRIPTED_SKILL'], ['Bearer <placeholder>', 'SENSITIVE_CONTENT']])(
  'rejects %s in skills', (body, reason) => {
    put(skill, readFileSync(skill, 'utf8') + '\n' + body);
    expect(verifyHubRepo(root)).toContain(skill + ' ' + reason);
  });

it('requires a manifest for solution sources even with no other evolution files', () => {
  mkdirSync(join(root, 'solutions/example/src'), { recursive: true });
  expect(verifyHubRepo(root)).toEqual(['solutions/example/manifest.json missing']);
});

it('runs the source CLI with an explicit Hub path and defaults to the current directory', () => {
  const cli = resolve('scripts/verify-hub-repo.ts');
  const valid = spawnSync(process.execPath, [cli, root], { encoding: 'utf8' });
  expect(valid.stderr).toBe('');
  expect(valid.status).toBe(0);
  expect(valid.stdout.trim()).toBe('Detent Hub repository checks passed');
  rmSync(join(root, owners));
  const linked = join(root, 'check.ts');
  symlinkSync(cli, linked);
  const invalid = spawnSync(process.execPath, [linked], { cwd: root, encoding: 'utf8' });
  expect(invalid.status).toBe(1);
  expect(invalid.stderr.trim()).toBe(owners + ' missing');
});
