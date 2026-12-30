import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EMPTY_REPO_REVISION, hubGovernanceSchema } from '../contracts.ts';
import { git, syncRepoMirrorAsync, syncRepoRefs, syncRepoRefsAsync } from '../connectors/git.ts';
import { discoverHubSkills, HubRevisionManager, loadHubSnapshot, loadHubSnapshotAsync,
  materializeHubSnapshot, materializeHubSnapshotAsync, verifyHubEvolution } from '../hub/index.ts';

let root: string, repo: string;
const owners = ['alice', 'author', 'bot'];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'hub-test-')));
  repo = join(root, 'source');
  mkdirSync(repo);
  git(repo, ['init', '-q', '--initial-branch=main', '--template=']);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function commit(files: Record<string, string | Buffer>) {
  for (const [name, content] of Object.entries(files)) {
    const path = join(repo, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  git(repo, ['add', '-f', '.']);
  git(repo, ['-c', 'user.email=unit@example.test', '-c', 'user.name=Unit', 'commit', '-q', '--allow-empty', '-m', 'test']);
  return git(repo, ['rev-parse', 'HEAD']).trim();
}

it('serializes mirror aliases, recovers from a failed fetch and matches synchronous refs without blocking timers', async () => {
  const sha = commit({ README: 'approved', 'governance.yaml': 'rootOwners: [alice]' });
  const options = { remoteUrl: pathToFileURL(repo).href };
  const control = join(root, 'control');
  syncRepoRefs(control, options);
  const mirror = join(root, 'mirror'), alias = join(root, 'alias');
  mkdirSync(mirror);
  symlinkSync(mirror, alias);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  try {
    const [actual] = await Promise.all([
      syncRepoMirrorAsync(mirror, { ...options, includeRefs: true }),
      syncRepoRefsAsync(alias, options),
      expect(syncRepoMirrorAsync(alias, { ...options, ref: 'missing' })).rejects.toThrow('MIRROR_SYNC_FAILED'),
    ]);
    expect(actual).toBe(sha);
    expect(await syncRepoMirrorAsync(mirror, { ...options, ref: 'main' })).toBe(sha);
    const refs = ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/remotes', 'refs/tags'];
    expect(git(mirror, refs)).toBe(git(control, refs));
    expect(git(mirror, ['for-each-ref', 'refs/detent-fetch'])).toBe('');
    const snapshot = await loadHubSnapshotAsync(mirror, sha, owners);
    expect(snapshot).toEqual(loadHubSnapshot(mirror, sha, owners));
    const target = join(root, 'checkout');
    await materializeHubSnapshotAsync(mirror, sha, target);
    expect(readFileSync(join(target, 'README'), 'utf8')).toBe('approved');
    expect(ticks).toBeGreaterThan(0);
  } finally { clearInterval(timer); }
});

it('boots from the sentinel without a Git checkout or even a mirror, and from an empty commit', () => {
  const path = join(root, 'uncreated');
  const snapshot = loadHubSnapshot(path, EMPTY_REPO_REVISION, owners);
  expect(snapshot).toEqual({ revision: EMPTY_REPO_REVISION, isBootstrap: true, rootOwners: owners,
    governance: hubGovernanceSchema.parse({}), repoPath: path, fileCount: 0 });
  expect(snapshot.rootOwners).not.toBe(owners);
  const dest = join(root, 'hub');
  materializeHubSnapshot(path, EMPTY_REPO_REVISION, dest);
  expect(readdirSync(dest)).toEqual([]);
  expect(loadHubSnapshot(repo, commit({}), owners)).toMatchObject({ isBootstrap: true, fileCount: 0 });
  expect(() => loadHubSnapshot(repo, 'HEAD', owners)).toThrow('INVALID_HUB_REVISION');
  expect(() => loadHubSnapshot(repo, 'a'.repeat(40), owners)).toThrow();
});

it('accepts arbitrary team files and reads only the pinned tree, including skill metadata and helper scripts', () => {
  const markdown = '---\nname: inspect\ndescription: Inspect data\nmetadata: { rules: [], steps: [], variables: {} }\n---\nBody';
  const files = {
    'tools/jms.py': 'print("ok")', 'scripts/run.sh': '#!/bin/sh\ntrue', 'AGENTS.md': 'Team notes',
    '.gitlab-ci.yml': 'rules: []\nvariables: {}\nsteps: []', '.team/notes': 'read me',
    'projects/a/metadata.yml': 'rules: []\nvariables: {}\nsteps: []',
    'skills/inspect/SKILL.md': markdown, 'skills/inspect/scripts/check.py': 'print(1)',
    'skills/invalid/SKILL.md': '---\nname: wrong\n---', 'docs/space here.txt': 'ok',
  };
  const sha = commit(files);
  writeFileSync(join(repo, 'AGENTS.md'), 'changed');
  expect(loadHubSnapshot(repo, sha, owners)).toMatchObject({ isBootstrap: true, rootOwners: owners, fileCount: Object.keys(files).length });
  const dest = join(root, 'hub');
  materializeHubSnapshot(repo, sha, dest);
  expect(readFileSync(join(dest, 'AGENTS.md'), 'utf8')).toBe('Team notes');
  expect(discoverHubSkills(dest)).toEqual([{ name: 'inspect', markdown, files: { 'scripts/check.py': 'print(1)' } }]);
  symlinkSync(repo, join(dest, 'skills/inspect/escape'));
  expect(discoverHubSkills(dest)).toEqual([]);
  symlinkSync(dest, join(root, 'alias'));
  expect(discoverHubSkills(join(root, 'alias'))).toEqual([]);
});

it.each(['cordis.patch.yml', 'hidden/Cordis.Patch.Yml'])('rejects the runtime patch %s', name => {
  const sha = commit({ [name]: '[]' });
  expect(() => loadHubSnapshot(repo, sha, owners)).toThrow('UNSAFE_HUB_PATH');
});

it('rejects symbolic links and gitlinks', () => {
  const base = commit({ README: 'ok' });
  git(repo, ['update-index', '--add', '--cacheinfo', '160000,' + base + ',vendor']);
  git(repo, ['-c', 'user.email=unit@example.test', '-c', 'user.name=Unit', 'commit', '-qm', 'gitlink']);
  expect(() => loadHubSnapshot(repo, git(repo, ['rev-parse', 'HEAD']).trim(), owners)).toThrow('UNSAFE_HUB_ENTRY');
  symlinkSync('README', join(repo, 'link'));
  const sha = commit({});
  expect(() => loadHubSnapshot(repo, sha, owners)).toThrow('UNSAFE_HUB_ENTRY');
});

it.each(['-----BEGIN OPENSSH PRIVATE KEY-----', 'glpat-fixture12345', 'sk-example-12345', 'host-only-secret'])(
  'refuses a credential without reflecting it (#%#)', secret => {
    const sha = commit({ 'misc.txt': 'sample ' + secret });
    expect(() => loadHubSnapshot(repo, sha, owners, ['host-only-secret'])).toThrow(/^HUB_SECRET_MATERIAL_FORBIDDEN$/);
  });

it('tolerates harmless docs containing JWT-like strings, URLs with userinfo and Bearer examples', () => {
  const sha = commit({
    'docs/auth.md': 'Example JWT eyJhbGci.e30.signature\nURL https://user@example.test\nHeader: Bearer literalToken',
  });
  expect(loadHubSnapshot(repo, sha, owners).fileCount).toBe(1);
});

it('skips large blobs without cat-file sniffing and bounds governance separately', async () => {
  const sha = commit({ asset: Buffer.alloc((10 << 20) + 1) });
  expect(loadHubSnapshot(repo, sha, owners).fileCount).toBe(1);
  expect((await loadHubSnapshotAsync(repo, sha, owners)).fileCount).toBe(1);
  const text = commit({ asset: ' '.repeat(10 << 20) + 'glpat-fixture' });
  expect(loadHubSnapshot(repo, text, owners).fileCount).toBe(1);
  expect((await loadHubSnapshotAsync(repo, text, owners)).fileCount).toBe(1);
  const config = commit({ asset: '', 'governance.yaml': '{}\n' + ' '.repeat(256 << 10) });
  expect(() => loadHubSnapshot(repo, config, owners)).toThrow('INVALID_HUB_GOVERNANCE');
  await expect(loadHubSnapshotAsync(repo, config, owners)).rejects.toThrow('INVALID_HUB_GOVERNANCE');
});

it.each(['yaml', 'yml', 'json'])('parses governance.%s and accepts normal keys as project names', extension => {
  const file = 'governance.' + extension;
  const projects = Object.fromEntries(['rules', 'steps', 'variables'].map(key => [key, { owners: ['dev'], repos: [42] }]));
  const sha = commit({ [file]: JSON.stringify({ projects }) });
  expect(loadHubSnapshot(repo, sha, owners)).toMatchObject({ isBootstrap: false, rootOwners: owners,
    governance: { version: 1, projects, wakeups: [], autoApprove: [] } });
  const next = commit({ [file]: JSON.stringify({ rootOwners: ['new'] }) });
  expect(loadHubSnapshot(repo, next, owners).rootOwners).toEqual(['new']);
});

it('tolerates harmless YAML tags and metadata on disk without treating metadata as policy', () => {
  const sha = commit({
    'governance.yaml': 'rootOwners: [!!str bob]\nmetadata:\n  rules: []\n  steps: [hello]\n  variables: { env: dev }',
  });
  const snapshot = loadHubSnapshot(repo, sha, owners);
  expect(snapshot.isBootstrap).toBe(false);
  expect(snapshot.governance).toEqual(hubGovernanceSchema.parse({ rootOwners: ['bob'] }));
});

it('tolerates non-object harmless metadata while still validating authority', () => {
  const sha = commit({ 'governance.yaml': 'rootOwners: [bob]\nmetadata: "notes"' });
  const snapshot = loadHubSnapshot(repo, sha, owners);
  expect(snapshot.governance).toEqual(hubGovernanceSchema.parse({ rootOwners: ['bob'] }));
});

it.each(['version: 2', 'rootOwners: []',
  'version: 1\nversion: 1', 'rootOwners: [&id alice, *id]', 'projects: {svc: {owners: []}}', 'unknown: true'])(
  'fails closed on invalid governance (#%#)', raw => {
    const sha = commit({ 'governance.yaml': raw });
    expect(() => loadHubSnapshot(repo, sha, owners)).toThrow('INVALID_HUB_GOVERNANCE');
  });

it('requires previous owners, keeps failed compilations atomic, and rolls back one approved revision', () => {
  const first = loadHubSnapshot(repo, EMPTY_REPO_REVISION, owners);
  const next = loadHubSnapshot(repo, commit({ 'governance.yaml': 'rootOwners: [new]' }), owners);
  const approval = { authorId: 'author', botId: 'bot', approverIds: ['alice'] };
  const manager = new HubRevisionManager<string>(owners);
  const compile = vi.fn((hub: typeof first) => hub.revision);
  const initial = { allowUnverifiedInitial: true };
  expect(manager.activate(next, undefined, compile, initial).ok).toBe(false);
  expect(manager.activate(first, undefined, compile, initial).ok).toBe(true);
  for (const approverIds of [[], ['author', 'bot', 'new']]) {
    const bad = { ...approval, approverIds };
    expect(verifyHubEvolution({ prior: first, next, bootstrapOwners: owners, ...bad })).toBe(false);
    expect(manager.activate(next, bad, compile, initial).ok).toBe(false);
  }
  expect(compile).toHaveBeenCalledOnce();
  expect(manager.activate(next, approval, compile).ok).toBe(true);
  expect(manager.active?.compiled).toBe(next.revision);
  expect(manager.rollbackTarget?.revision).toBe(first.revision);
  const docs = loadHubSnapshot(repo, commit({ README: 'notes' }), owners);
  expect(manager.activate(docs, approval, compile).ok).toBe(false);
  expect(manager.activate(docs, { ...approval, approverIds: ['new'] }, () => { throw Error('failed'); }).ok).toBe(false);
  expect(manager.active?.revision).toBe(next.revision);
  expect(manager.rollback()?.hub).toEqual(first);
  expect(manager.active?.compiled).toBe(first.revision);
  expect(manager.rollbackTarget).toBeUndefined();
});
