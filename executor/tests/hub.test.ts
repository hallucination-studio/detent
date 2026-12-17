import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { loadHubRepository, resolveRepoRevision, syncRepoMirror } from '../index.ts';
import { branch, gitPlan, inspectGit } from '../connectors/git.ts';
import { HttpObserver } from '../connectors/http.ts';
import { bounds } from '../connectors/types.ts';
import { scratch } from './delivery-fixture.ts';
import { policy, repository } from './hub-fixture.ts';

const source = { name: 'one', level: 'internal', paths: ['/v1'], baseUrl: 'https://read.example', allowedParams: ['window'],
  readTokenEnv: 'ONE_READ_TOKEN' };
const skill = '---\nname: one\ndescription: Inspect fresh samples\n---\nCompare two latest samples.\n';

it('reads committed HTTP and JumpServer grants, target references and clean skills, never dirty files', async () => {
  const { repo, commit } = repository();
  const revision = commit({
    'observe/one.yml': JSON.stringify(source),
    'observe/two.yaml': 'name: two\nbaseUrl: https://api.example\nlevel: public\npaths: [/api]\nreadTokenEnv: TWO_READ_TOKEN\n',
    'observe/three.json': JSON.stringify({ http: [{ ...source, name: 'three', readTokenEnv: undefined }],
      jumpserver: { allowedAssets: ['one', 'two', 'three'], blockedAssets: ['two'], commands: ['show'], level: 'public' } }),
    'targets/self.json': JSON.stringify({ origin: 'https://git.example', policy, gitlabProjectId: 1,
      readKey: 'HUB_READ_KEY', writeKey: 'HUB_WRITE_KEY' }),
    'skills/one/SKILL.md': skill,
  });
  writeFileSync(join(repo, 'observe/one.yml'), 'password: never-read');
  const host = { baseUrl: 'https://host.example', readToken: 'protected', level: 'internal' as const, readonlyAccount: 'ro',
    allowedAssets: ['one', 'two'], blockedAssets: ['one'], commands: ['show'] };
  const result = loadHubRepository(repo, revision, { jumpserver: host }, { ONE_READ_TOKEN: 'hidden' });
  expect(result.revision).toBe(revision);
  expect(result.extraSecrets).toEqual(['hidden']);
  expect(result.sources.http).toHaveLength(3);
  expect(result.sources.http![0]).toMatchObject({ ...source, readToken: 'hidden' });
  expect(result.sources.jumpserver).toEqual({ ...host, blockedAssets: ['one', 'two'] });
  expect(result.hubSkills).toEqual([{ name: 'one', markdown: skill }]);
  expect(result.targets[0]).toMatchObject({ policy, gitlabProjectId: 1 });
  const send = vi.spyOn(globalThis, 'fetch');
  const observer = new HttpObserver(result.sources.http!, bounds.parse({}));
  expect(await observer.read('two', '/api', 'internal')).toMatchObject({ status: 'unconfigured', missingLayers: ['TWO_READ_TOKEN'] });
  expect(send).not.toHaveBeenCalled();
});

it('rejects committed links, raw credentials, unsafe refs, aliases and oversized files', () => {
  const { repo, commit } = repository();
  for (const patch of [{ password: 'bad' }, { readToken: 'bad' }, { writeToken: 'bad' }, { secret: 'bad' },
    { apiKey: 'bad' }, { readTokenEnv: 'DETENT_CHANGE_KEY' }, { baseUrl: 'https://user:pw@host' }]) {
    const sha = commit({ 'observe/x.json': JSON.stringify({ ...source, ...patch }) });
    expect(() => loadHubRepository(repo, sha)).toThrow('INVALID_HUB_MANIFEST');
  }
  const alias = commit({ 'observe/x.json': JSON.stringify(source), 'observe/a.yml': 'http: [&a {}, *a]' });
  expect(() => loadHubRepository(repo, alias)).toThrow();
  const huge = commit({ 'observe/a.yml': 'a'.repeat(65537) });
  expect(() => loadHubRepository(repo, huge)).toThrow('UNSAFE_HUB_ENTRY');
  mkdirSync(join(repo, 'skills'));
  symlinkSync('../README.md', join(repo, 'skills', 'link'));
  const link = commit({ 'observe/a.yml': 'http: []' });
  expect(() => loadHubRepository(repo, link)).toThrow('UNSAFE_HUB_ENTRY');
});

it('rejects reserved or mismatched skill metadata and credential-bearing Markdown', () => {
  const { repo, commit } = repository();
  for (const body of [skill.replace('name: one', 'name: another'), skill + 'Bearer hidden', 'no frontmatter']) {
    const revision = commit({ 'skills/one/SKILL.md': body });
    expect(() => loadHubRepository(repo, revision)).toThrow();
  }
  const revision = commit({ 'skills/one/SKILL.md': skill, 'skills/patch-replay/SKILL.md': skill.replace('one', 'patch-replay') });
  expect(() => loadHubRepository(repo, revision)).toThrow();
});

it('fetches a file mirror by HEAD and named branch, preserving the full commit only in status data', () => {
  const { repo, sha, commit } = repository();
  const mirror = join(scratch(), 'mirror');
  const remoteUrl = pathToFileURL(repo).href;
  expect(syncRepoMirror(mirror, { remoteUrl })).toBe(sha);
  expect(resolveRepoRevision(mirror)).toBe(sha);
  const change = commit({ 'extra.txt': 'changed' });
  expect(syncRepoMirror(mirror, { remoteUrl, ref: 'main' })).toBe(change);
  const status = inspectGit(mirror, 'status', '', bounds.parse({}), 'main');
  expect(status.source).toBe(change.slice(0, 12));
  expect(String(status.data).split(' ')[0]).toBe(change);
  for (const value of ['ssh://host/path', 'https://user:key@host/', 'http://external.example/', 'file://host/x'])
    expect(() => syncRepoMirror(mirror, { remoteUrl: value })).toThrow('INVALID_MIRROR');
});

it('allows exact files and directory prefixes, rejecting lookalikes, hidden paths and traversal', () => {
  const rules = branch.parse({ base: 'main', paths: ['observe/', 'skills/**', 'config.json'] });
  const live = { version: 'a'.repeat(40), state: {}, stop: 'stop', stopVerified: true, contract: 'detent-cas-v1' } as const;
  const run = (file: string) => gitPlan(rules, { base: live.version, files: { [file]: 'contents' } }, live);
  for (const good of ['observe/test.yml', 'skills/example/SKILL.md', 'config.json']) expect(run(good).units).toBe(1);
  for (const bad of ['observed/x', 'skills2/x', 'observe//x', 'observe/x/', 'observe/.git/y', 'observe/.env',
    'observe/../x', 'skills/.gitlab-ci.yml', 'skills/a\\b', '/observe/x', 'config.json/a']) expect(() => run(bad)).toThrow();
  for (const rule of ['../', '/observe', 'skills//', 'observe/../test']) expect(() => branch.parse({ base: 'main', paths: [rule] })).toThrow();
});

it('reloads optional Hub operations inside the operator grant and refuses redirected write identities', async () => {
  const { localExecutionHost } = await import('../../channels/executor.ts');
  const { repo, commit } = repository();
  const pinned = { origin: 'https://git.example', policy, gitlabProjectId: 1, readKey: 'HUB_READ_KEY', writeKey: 'HUB_WRITE_KEY' };
  const narrow = { ...pinned, policy: { ...policy, operation: 'one', action: { kind: 'git', base: 'main', paths: ['observe/one.yml'] } } };
  for (const [key, value] of Object.entries({ DETENT_GIT_REPO: repo, DETENT_GIT_REMOTE: '', DETENT_GIT_REF: 'HEAD',
    DETENT_SOURCE_LEVEL: 'internal', DETENT_CHANGE_DIR: scratch(), DETENT_TARGETS: JSON.stringify([pinned]),
    DETENT_STORAGE_PROFILE: 'development', MYSQL_HOST: '127.0.0.1', MYSQL_DATABASE: 'detent_test', MYSQL_USER: 'test',
    MYSQL_PASSWORD: crypto.randomUUID(), HUB_READ_KEY: crypto.randomUUID(), HUB_WRITE_KEY: crypto.randomUUID(),
    DETENT_LEDGER_KEY: crypto.randomUUID(), DETENT_CHANGE_KEY: crypto.randomUUID(), DETENT_CARD_KEY: crypto.randomUUID() }))
    vi.stubEnv(key, value);
  const host = localExecutionHost(vi.fn())!;
  const available = () => host.executor.available({ channel: 'gitlab', permissionDomain: 'ops', projectId: 1, speakerId: '7',
    topic: 'issue/2', threadScope: 'timeline', internal: false, audience: 'internal' }).map(r => r.policy.operation);
  try {
    expect(available()).toEqual(['propose']);
    commit({ 'targets/one.yml': JSON.stringify(narrow) });
    expect(available()).toEqual(['propose', 'one']);
    for (const change of [{ origin: 'https://other.example' }, { writeKey: 'DETENT_LEDGER_KEY' },
      { policy: { ...narrow.policy, approvers: ['gitlab:9'] } },
      { policy: { ...narrow.policy, action: { ...narrow.policy.action, paths: ['other/'] } } }]) {
      commit({ 'targets/one.yml': JSON.stringify({ ...narrow, ...change }) });
      expect(() => available()).toThrow('UNAPPROVED_HUB_TARGET');
    }
  } finally { await host.close(); }
});
