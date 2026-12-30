import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EMPTY_REPO_REVISION, hubGovernanceSchema } from '../contracts.ts';
import { git, syncRepoMirrorAsync, syncRepoRefsAsync } from '../connectors/git.ts';
import { HubRevisionManager, loadHubSnapshotAsync,
  materializeHubSnapshotAsync, verifyHubEvolution } from '../hub/index.ts';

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

it('serializes mirror aliases, recovers from a failed fetch and pins advertised refs without blocking timers', async () => {
  const sha = commit({ README: 'approved', 'governance.yaml': 'rootOwners: [alice]' });
  const options = { remoteUrl: pathToFileURL(repo).href };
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
    expect(git(mirror, refs)).toBe('refs/remotes/origin/main ' + sha + '\n');
    expect(git(mirror, ['for-each-ref', 'refs/detent-fetch'])).toBe('');
    const snapshot = await loadHubSnapshotAsync(mirror, sha, owners);
    expect(snapshot).toMatchObject({ revision: sha, fileCount: 2, rootOwners: ['alice'] });
    const target = join(root, 'checkout');
    await materializeHubSnapshotAsync(mirror, sha, target);
    expect(readFileSync(join(target, 'README'), 'utf8')).toBe('approved');
    expect(ticks).toBeGreaterThan(0);
  } finally { clearInterval(timer); }
});

it('boots from the sentinel without a Git checkout or even a mirror, and from an empty commit', async () => {
  const path = join(root, 'uncreated');
  const snapshot = await loadHubSnapshotAsync(path, EMPTY_REPO_REVISION, owners);
  expect(snapshot).toEqual({ revision: EMPTY_REPO_REVISION, isBootstrap: true, rootOwners: owners,
    governance: hubGovernanceSchema.parse({}), repoPath: path, fileCount: 0 });
  expect(snapshot.rootOwners).not.toBe(owners);
  const dest = join(root, 'hub');
  await materializeHubSnapshotAsync(path, EMPTY_REPO_REVISION, dest);
  expect(readdirSync(dest)).toEqual([]);
  expect(await loadHubSnapshotAsync(repo, commit({}), owners)).toMatchObject({ isBootstrap: true, fileCount: 0 });
  await expect(loadHubSnapshotAsync(repo, 'HEAD', owners)).rejects.toThrow('INVALID_HUB_REVISION');
  await expect(loadHubSnapshotAsync(repo, 'a'.repeat(40), owners)).rejects.toThrow();
});

it('accepts arbitrary team files and reads only the pinned tree, including skill metadata and helper scripts', async () => {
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
  expect(await loadHubSnapshotAsync(repo, sha, owners)).toMatchObject({ isBootstrap: true, rootOwners: owners, fileCount: Object.keys(files).length });
  const dest = join(root, 'hub');
  await materializeHubSnapshotAsync(repo, sha, dest);
  expect(readFileSync(join(dest, 'AGENTS.md'), 'utf8')).toBe('Team notes');
  expect(readFileSync(join(dest, 'skills/inspect/SKILL.md'), 'utf8')).toBe(markdown);
  expect(readFileSync(join(dest, 'skills/inspect/scripts/check.py'), 'utf8')).toBe('print(1)');
});

it.each(['cordis.patch.yml', 'hidden/Cordis.Patch.Yml'])('rejects the runtime patch %s', async name => {
  const sha = commit({ [name]: '[]' });
  await expect(loadHubSnapshotAsync(repo, sha, owners)).rejects.toThrow('UNSAFE_HUB_PATH');
});

it('rejects symbolic links and gitlinks', async () => {
  const base = commit({ README: 'ok' });
  git(repo, ['update-index', '--add', '--cacheinfo', '160000,' + base + ',vendor']);
  git(repo, ['-c', 'user.email=unit@example.test', '-c', 'user.name=Unit', 'commit', '-qm', 'gitlink']);
  await expect(loadHubSnapshotAsync(repo, git(repo, ['rev-parse', 'HEAD']).trim(), owners)).rejects.toThrow('UNSAFE_HUB_ENTRY');
  symlinkSync('README', join(repo, 'link'));
  const sha = commit({});
  await expect(loadHubSnapshotAsync(repo, sha, owners)).rejects.toThrow('UNSAFE_HUB_ENTRY');
});

it.each(['-----BEGIN OPENSSH PRIVATE KEY-----', 'glpat-fixture12345', 'sk-example-12345', 'host-only-secret'])(
  'refuses a credential without reflecting it (#%#)', async secret => {
    const sha = commit({ 'misc.txt': 'sample ' + secret });
    await expect(loadHubSnapshotAsync(repo, sha, owners, ['host-only-secret'])).rejects.toThrow(/^HUB_SECRET_MATERIAL_FORBIDDEN$/);
  });

it('tolerates harmless docs containing JWT-like strings, URLs with userinfo and Bearer examples', async () => {
  const sha = commit({
    'docs/auth.md': 'Example JWT eyJhbGci.e30.signature\nURL https://user@example.test\nHeader: Bearer literalToken',
  });
  expect((await loadHubSnapshotAsync(repo, sha, owners)).fileCount).toBe(1);
});

it('skips large blobs without cat-file sniffing and bounds governance separately', async () => {
  const sha = commit({ asset: Buffer.alloc((10 << 20) + 1) });
  expect((await loadHubSnapshotAsync(repo, sha, owners)).fileCount).toBe(1);
  const text = commit({ asset: ' '.repeat(10 << 20) + 'glpat-fixture' });
  expect((await loadHubSnapshotAsync(repo, text, owners)).fileCount).toBe(1);
  const config = commit({ asset: '', 'governance.yaml': '{}\n' + ' '.repeat(256 << 10) });
  await expect(loadHubSnapshotAsync(repo, config, owners)).rejects.toThrow('INVALID_HUB_GOVERNANCE');
});

it.each(['yaml', 'yml', 'json'])('parses governance.%s and accepts normal keys as project names', async extension => {
  const file = 'governance.' + extension;
  const projects = Object.fromEntries(['rules', 'steps', 'variables'].map(key => [key, { owners: ['dev'], repos: [42] }]));
  const sha = commit({ [file]: JSON.stringify({ projects }) });
  expect(await loadHubSnapshotAsync(repo, sha, owners)).toMatchObject({ isBootstrap: false, rootOwners: owners,
    governance: { version: 1, projects, wakeups: [], autoApprove: [] } });
  const next = commit({ [file]: JSON.stringify({ rootOwners: ['new'] }) });
  expect((await loadHubSnapshotAsync(repo, next, owners)).rootOwners).toEqual(['new']);
});

it('tolerates harmless YAML tags and metadata on disk without treating metadata as policy', async () => {
  const sha = commit({
    'governance.yaml': 'rootOwners: [!!str bob]\nmetadata:\n  rules: []\n  steps: [hello]\n  variables: { env: dev }',
  });
  const snapshot = await loadHubSnapshotAsync(repo, sha, owners);
  expect(snapshot.isBootstrap).toBe(false);
  expect(snapshot.governance).toEqual(hubGovernanceSchema.parse({ rootOwners: ['bob'] }));
});

it('tolerates non-object harmless metadata while still validating authority', async () => {
  const sha = commit({ 'governance.yaml': 'rootOwners: [bob]\nmetadata: "notes"' });
  const snapshot = await loadHubSnapshotAsync(repo, sha, owners);
  expect(snapshot.governance).toEqual(hubGovernanceSchema.parse({ rootOwners: ['bob'] }));
});

it.each(['version: 2', 'rootOwners: []',
  'version: 1\nversion: 1', 'rootOwners: [&id alice, *id]', 'projects: {svc: {owners: []}}', 'unknown: true'])(
  'fails closed on invalid governance (#%#)', async raw => {
    const sha = commit({ 'governance.yaml': raw });
    await expect(loadHubSnapshotAsync(repo, sha, owners)).rejects.toThrow('INVALID_HUB_GOVERNANCE');
  });

it('requires previous owners, keeps failed compilations atomic, and rolls back one approved revision', async () => {
  const first = await loadHubSnapshotAsync(repo, EMPTY_REPO_REVISION, owners);
  const next = await loadHubSnapshotAsync(repo, commit({ 'governance.yaml': 'rootOwners: [new]' }), owners);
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
  const docs = await loadHubSnapshotAsync(repo, commit({ README: 'notes' }), owners);
  expect(manager.activate(docs, approval, compile).ok).toBe(false);
  expect(manager.activate(docs, { ...approval, approverIds: ['new'] }, () => { throw Error('failed'); }).ok).toBe(false);
  expect(manager.active?.revision).toBe(next.revision);
  expect(manager.rollback()?.hub).toEqual(first);
  expect(manager.active?.compiled).toBe(first.revision);
  expect(manager.rollbackTarget).toBeUndefined();
});
