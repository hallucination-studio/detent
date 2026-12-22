import { moduleSource } from './adapter-fixture.ts';
import { ExchangeSession } from '../exchange/session.ts';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { loadHubRepository, resolveConnection, resolveRepoRevision, syncRepoMirror, syncRepoRefs, synthesizeHubReadAdapters,
  synthesizeHubRegistrations, EphemeralSecretStore, verifyHubEvolution } from '../index.ts';
import { branch, gitPlan, inspectGit, materializeReadOnlySnapshot } from '../connectors/git.ts';
import { HttpObserver } from '../connectors/http.ts';
import { bounds } from '../connectors/types.ts';
import { digest } from '../seal.ts';
import { scratch } from './delivery-fixture.ts';
import { policy, repository } from './hub-fixture.ts';

const source = { name: 'one', level: 'internal', paths: ['/v1'], baseUrl: 'https://read.example', allowedParams: ['window'],
  readTokenEnv: 'ONE_READ_TOKEN' };
const skill = '---\nname: one\ndescription: Inspect fresh samples\n---\nCompare two latest samples.\n';

const resource = { binding: 'api', type: 'node', identity: { id: 4 }, allowedOperations: ['get', 'set', 'verify'] };
const project = { id: 'one', owners: { project: [7, 'sso:alice'] }, repositories: { app: { projectId: 1 },
  infra: { projectId: 'team/repo', allowedPaths: ['src/'], allowedBranchPrefixes: ['topic/'] } } };
const base = { version: 1, resourceType: 'node', carrier: 'http', binding: 'api' };
const reads = "export const reads = () => [{ id: 'sample', operation: 'get', path: '/nodes/{resource.id}' }];";
const files = {
  'adapters/system/nodes/get.mjs': moduleSource({ ...base, id: 'get', effect: 'read' },
    reads + "export { read as transform } from './data.mjs'"),
  'adapters/system/nodes/data.mjs': 'export const read = ({data}) => data',
  'adapters/system/set.mjs': moduleSource({ ...base, id: 'set', effect: 'write', units: 2 },
    reads + "export const render = () => [{method:'PATCH',path:'/nodes/{resource.id}'}]"),
  'adapters/system/verify.mjs': moduleSource({ ...base, id: 'verify', effect: 'probe' },
    reads + 'export const verify = () => ({passed: true})'),
};
function connection() {
  const pathTemplate = '/nodes/{resource.id}';
  return resolveConnection({ carrier: 'http', binding: 'api', origin: 'https://api.example', level: 'confidential',
    operations: [{ id: 'get', method: 'GET', effect: 'read', resourceType: 'node', pathTemplate },
      { id: 'set', method: 'PATCH', effect: 'write', resourceType: 'node', pathTemplate }] }, {});
}

it('reads only committed five-directory resources and links modules by exact directory and content', async () => {
  const { repo, commit } = repository();
  const revision = commit({ ...files,
    'projects/one.yml': JSON.stringify({ ...project, resources: { node: resource },
      httpSources: [source, { ...source, name: 'two', readTokenEnv: 'TWO_READ_TOKEN' }] }),
    'policies/team/checks/freeze.mjs': "export default () => ({verdict:'pass'})",
    'policies/team/nested/quorum.mjs': "export default () => ({verdict:'require',minDistinctApprovers:2})",
    'audiences/team.yml': 'id: team\nlevel: confidential',
    'skills/one/SKILL.md': skill,
  });
  writeFileSync(join(repo, 'projects/one.yml'), 'password: never-read');
  const result = loadHubRepository(repo, revision, {}, { ONE_READ_TOKEN: 'hidden' });
  expect(result.revision).toBe(revision);
  expect(result.extraSecrets).toEqual(['hidden']);
  expect(result.sources.http).toHaveLength(2);
  expect(result.sources.http![0]).toMatchObject({ ...source, readToken: 'hidden' });
  expect(result.hubSkills).toEqual([{ name: 'one', markdown: skill }]);
  expect(result.hubChecks[1]).toMatchObject({ scope: 'team', name: 'quorum' });
  expect(result.hubChecks[0]).toMatchObject({ scope: 'team', name: 'freeze' });
  expect(result.hubAudiences[0].level).toBe('confidential');
  const adapter = result.hubAdapters.find(a => a.meta.id === 'get')!;
  expect(adapter.digest).toBe(digest([adapter.meta,
    [['data.mjs', result.hubAdapterModules[0].source], ['get.mjs', adapter.moduleSource]]]));
  expect(result.hubProjects[0].owners.project).toEqual(['7', 'sso:alice']);
  const send = vi.spyOn(globalThis, 'fetch');
  const observer = new HttpObserver(result.sources.http!, bounds.parse({}));
  expect(await observer.read('two', '/v1', 'internal')).toMatchObject({ status: 'unconfigured', missingLayers: ['TWO_READ_TOKEN'] });
  expect(send).not.toHaveBeenCalled();
  expect(() => loadHubRepository(repo, revision, { http: [{ ...source, level: 'internal', maxStalenessSeconds: 60 }] }))
    .toThrow('DUPLICATE_SOURCE');
});

it('rejects an absent or adjacent module and disallows project claims without prior global approval', () => {
  const { repo, commit } = repository();
  const revision = commit({ 'adapters/system/nodes/get.mjs': files['adapters/system/nodes/get.mjs'],
    'adapters/system/data.mjs': 'export const read = () => ({})' });
  expect(() => loadHubRepository(repo, revision)).toThrow(/^IMPORT_DENIED$/);
  const priorHub = { ...loadHubRepository(repo, commit({ ...files, 'projects/one.yml': JSON.stringify(project) })), rootOwners: ['root'] };
  const nextHub = { ...loadHubRepository(repo, commit({ 'projects/one.yml': JSON.stringify({ ...project,
    resources: { one: resource } }) })), rootOwners: ['root'] };
  const args = { priorHub, nextHub, bootstrapOwners: ['boot'], authorId: 'other' };
  expect(verifyHubEvolution({ ...args, approverIds: ['7'] }).ok).toBe(false);
  expect(verifyHubEvolution({ ...args, approverIds: ['7', 'root'] }).ok).toBe(true);
});

it.each([undefined, 'shared-name'])('requires every claimant to opt into sharing for canonicalId %s', canonicalId => {
  const { repo, commit } = repository();
  const claim = (id: string, shared: boolean) => {
    const r = { ...resource, shared, canonicalId };
    return JSON.stringify({ id, owners: project.owners, ...(id === 'one' ? { resources: { a: r } }
      : { environments: { dev: { resources: { b: r } } } }) });
  };
  for (const [a, b] of [[false, false], [true, false], [false, true], [true, true]]) {
    const sha = commit({ 'projects/one.json': claim('one', a), 'projects/two.json': claim('two', b) });
    if (a && b) expect(loadHubRepository(repo, sha).hubProjects).toHaveLength(2);
    else expect(() => loadHubRepository(repo, sha)).toThrow('DUPLICATE_RESOURCE_OWNERSHIP');
  }
});

it('intersects host and resource grants and never accepts an override from another project', async () => {
  const { repo, commit } = repository();
  const load = (patch = {}) => loadHubRepository(repo, commit({ ...files, 'projects/one.yml': JSON.stringify({ ...project,
    owners: { ...project.owners, environments: { test: { owners: [8, 'okta:ops'], minApprovers: 2 } } },
    environments: { test: { resources: { pool: { ...resource, ...patch } } } } }) }));
  const hub = load();
  const host = { domain: 'ops', callerProjects: ['9'], connections: new Map<string, ReturnType<typeof connection>>(),
    stateDir: scratch(), signingKey: crypto.randomUUID(), secrets: new EphemeralSecretStore() };
  expect(synthesizeHubRegistrations(hub, host)).toEqual({ registrations: [], readAdapters: [], unconfigured: ['api'] });
  expect(() => synthesizeHubRegistrations(hub, { ...host, strictConnections: true })).toThrow('MISSING_CONNECTION');
  host.connections.set('api', connection());
  const result = synthesizeHubRegistrations(hub, host);
  expect(result.readAdapters.map(a => a.adapterId)).toEqual(['get', 'verify']);
  expect(synthesizeHubReadAdapters(hub, host.connections, { callerProjects: ['9'] })).toEqual(result.readAdapters);
  expect(result.registrations.map(r => r.policy.operation)).toEqual(['one.test.pool.set', 'one.test.pool.verify']);
  const [reg] = result.registrations;
  expect(reg.policy).toMatchObject({ level: 'confidential', resourceScope: 'one:test:pool', approvers: ['uid:8', 'okta:ops'], minApprovers: 2,
    callerProjects: ['1', 'team/repo', 'one', '9'], action: { kind: 'adapter', units: 2, resourceSlots: { id: 4 } } });
  expect(() => reg.endpoint.forCandidate!({ id: 5 })).toThrow('INVALID_ADAPTER_INPUT');
  const git = synthesizeHubRegistrations(hub, { ...host, makeGitTarget: () => ({ origin: 'git', endpoint: reg.endpoint }) });
  expect(git.registrations[1].policy).toMatchObject({ operation: 'one.infra.propose_mr',
    action: { kind: 'git', paths: ['src/'], allowedBranchPrefixes: ['topic/'] } });
  const missing = synthesizeHubReadAdapters(load({ identity: {} }), host.connections)[0];
  await expect(new ExchangeSession(host, missing.adapter, missing.resourceSlots, {}).read()).rejects.toThrow('MISSING_RESOURCE_SLOT');
  for (const [patch, reason] of [[{ type: 'other' }, 'ADAPTER_BINDING_MISMATCH'],
    [{ allowedOperations: ['other'] }, 'UNKNOWN_ADAPTER']] as const)
    expect(() => synthesizeHubRegistrations(load(patch), host)).toThrow(reason);
});

it('permits named secret injection but refuses literal secrets in each hub directory', () => {
  const { repo, commit } = repository();
  const file = 'adapters/ops/update.mjs';
  const adapter = moduleSource({ ...base, id: 'update', effect: 'write' },
    "export const render = () => [{ method: 'PATCH', path: '/nodes/{resource.id}', json: {}, secretInjections: { '/token': 'webhookSecret' } }]");
  const sha = commit({ [file]: adapter });
  expect(loadHubRepository(repo, sha).hubAdapters[0].exports).toContain('render');
  const literal = adapter.replace('json: {}', "json: { token: 'webhookSecret' }");
  expect(() => loadHubRepository(repo, commit({ [file]: literal }))).toThrow('INLINE_CREDENTIAL');
  for (const path of ['projects/one.json', 'policies/one/check.mjs', 'audiences/one.json',
    'skills/one/SKILL.md', 'adapters/ops/x.mjs']) {
    const sample = repository();
    const body = path.startsWith('projects/') ? JSON.stringify({ ...project, metadata: { description: 'Bearer sensitive' } }) :
      path.endsWith('.json') ? JSON.stringify({ id: 'one', description: 'Bearer sensitive',
      ...(path.startsWith('audiences/') && { level: 'internal' }) }) : path.endsWith('.md') ? skill + 'Bearer sensitive' :
      'export const transform = () => ({ value: "Bearer sensitive" })';
    expect(() => loadHubRepository(sample.repo, sample.commit({ [path]: body }))).toThrow('INVALID_HUB_MANIFEST');
  }
});

it.each(['plans/one.json', 'plans/nested/run.mjs', 'policies/one.yml', 'policies/ops/checks/freeze.yaml',
  'adapters/ops/read.yaml', 'adapters/ops/nested/write.json', 'adapters/ops/index.js'])
('rejects prohibited logic file %s', path => {
  const repo = repository();
  expect(() => loadHubRepository(repo.repo, repo.commit({ [path]: '{}' }))).toThrow('UNSAFE_HUB_ENTRY');
});

it('keeps flow control out of free-form fields and reserves structural workflow keys', () => {
  const { repo, commit } = repository();
  const load = (changes: object) => loadHubRepository(repo,
    commit({ 'projects/one.json': JSON.stringify({ ...project, ...changes }) }));
  for (const key of ['steps', 'conditions', 'condition', '$directive']) {
    expect(() => load({ metadata: { [key]: ['action'] } })).toThrow('DSL_FORBIDDEN');
  }
  const nested = { ...resource, identity: { nested: { steps: [] } } };
  expect(() => load({ resources: { node: nested } })).toThrow('DSL_FORBIDDEN');
  for (const key of ['variables', 'rules', 'when']) {
    expect(() => load({ [key]: [] })).toThrow('DSL_FORBIDDEN');
    expect(() => load({ resources: { node: { ...resource, [key]: [] } } })).toThrow('DSL_FORBIDDEN');
  }
  const fields = { variables: { mode: 'fast' }, rules: ['a'], when: 'nightly' };
  const resources = { node: { ...resource, identity: fields } };
  expect(load({ metadata: fields, resources }).hubProjects[0]).toMatchObject({ metadata: fields, resources });
  const unsafe = { rules: [{ password: 'bad' }] };
  expect(() => load({ metadata: unsafe })).toThrow('INLINE_CREDENTIAL');
  expect(() => load({ resources: { node: { ...resource, identity: unsafe } } })).toThrow('INLINE_CREDENTIAL');
});

it('requires global approval and invalidates the adapter digest when only a helper changes', () => {
  const repo = repository();
  const priorHub = loadHubRepository(repo.repo, repo.commit(files));
  const nextHub = loadHubRepository(repo.repo, repo.commit({ 'adapters/system/nodes/data.mjs': 'export const read = () => ({})' }));
  expect(nextHub.hubAdapters[0].digest).not.toBe(priorHub.hubAdapters[0].digest);
  expect(verifyHubEvolution({ priorHub, nextHub, authorId: '1', approverIds: ['2'], bootstrapOwners: ['3'] }).ok).toBe(false);
});

it('rejects committed links, raw credentials, unsafe refs, aliases and oversized files', () => {
  const { repo, commit } = repository();
  for (const patch of [{ password: 'bad' }, { readToken: 'bad' }, { writeToken: 'bad' }, { secret: 'bad' },
    { apiKey: 'bad' }, { readTokenEnv: 'DETENT_CHANGE_KEY' }, { baseUrl: 'https://user:pw@host' }]) {
    const sha = commit({ 'projects/one.json': JSON.stringify({ ...project, httpSources: [{ ...source, ...patch }] }) });
    expect(() => loadHubRepository(repo, sha)).toThrow('INVALID_HUB_MANIFEST');
  }
  const alias = commit({ 'projects/one.json': JSON.stringify(project), 'projects/a.yml': 'id: a\nowners: {project: [&a user, *a]}' });
  expect(() => loadHubRepository(repo, alias)).toThrow();
  const huge = commit({ 'projects/a.yml': 'a'.repeat(512 * 1024 + 1) });
  expect(() => loadHubRepository(repo, huge)).toThrow('UNSAFE_HUB_ENTRY');
  mkdirSync(join(repo, 'skills'));
  symlinkSync('../README.md', join(repo, 'skills', 'link'));
  const link = commit({ 'projects/a.yml': 'id: a\nowners: {project: [user]}' });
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
  for (const value of ['ssh://host/path', 'https://user:key@host/', 'http://external.example/', 'file://host/x',
    remoteUrl + '?secret', remoteUrl + '#fragment']) {
    expect(() => syncRepoMirror(mirror, { remoteUrl: value })).toThrow('INVALID_MIRROR');
    expect(() => syncRepoRefs(mirror, { remoteUrl: value })).toThrow('INVALID_MIRROR');
  }
  expect(() => syncRepoRefs(mirror, { remoteUrl, readToken: 'bad\nvalue' })).toThrow('INVALID_MIRROR');
  expect(() => syncRepoRefs(mirror, { remoteUrl, authHeader: 'bad\0value' })).toThrow('INVALID_MIRROR');
});

it('refreshes branches and tags for offline inspection while keeping the approved main commit detached', () => {
  const { repo, git, commit, sha: mainSha } = repository();
  const remoteUrl = pathToFileURL(repo).href;
  const mirror = join(scratch(), 'mirror');
  git('checkout', '-qb', 'feat/candidate');
  const tagged = commit({ 'feature.txt': 'first\n' });
  git('tag', 'v1.0.0');
  expect(syncRepoMirror(mirror, { remoteUrl, ref: 'main', includeRefs: true })).toBe(mainSha);
  expect(resolveRepoRevision(mirror, 'refs/remotes/origin/feat/candidate')).toBe(tagged);
  expect(resolveRepoRevision(mirror, 'refs/tags/v1.0.0')).toBe(tagged);

  const candidate = commit({ 'feature.txt': 'updated\n' });
  git('tag', 'v1.1.0');
  git('checkout', '-q', 'main');
  const latest = commit({ 'README.md': 'unapproved\n' });
  const head = git('-C', mirror, 'symbolic-ref', 'HEAD');
  syncRepoRefs(mirror, { remoteUrl });
  expect(git('-C', mirror, 'symbolic-ref', 'HEAD')).toBe(head);
  expect(resolveRepoRevision(mirror, 'refs/heads/main')).toBe(mainSha);
  expect(resolveRepoRevision(mirror, 'refs/remotes/origin/feat/candidate')).toBe(candidate);
  expect(resolveRepoRevision(mirror, 'refs/tags/v1.1.0')).toBe(candidate);
  expect(resolveRepoRevision(mirror, 'refs/tags/v1.0.0')).toBe(tagged);

  const copy = scratch();
  expect(materializeReadOnlySnapshot(mirror, copy, mainSha, { includeRefs: true })).toBe(mainSha);
  const snapshot = (...args: string[]) => git('-C', copy, ...args);
  expect(snapshot('rev-parse', 'HEAD')).toBe(mainSha);
  expect(snapshot('branch', '--show-current')).toBe('');
  expect(snapshot('remote', 'get-url', 'origin')).toBe('DISABLED');
  expect(snapshot('remote', 'get-url', '--push', 'origin')).toBe('DISABLED');
  expect(readFileSync(join(copy, '.git/config'), 'utf8')).not.toContain(mirror);
  expect(snapshot('rev-parse', 'origin/main')).toBe(latest);
  expect(snapshot('diff', 'HEAD..origin/feat/candidate')).toContain('+updated');
  expect(snapshot('show', tagged + ':feature.txt')).toBe('first');
  expect(snapshot('rev-parse', 'v1.0.0')).toBe(tagged);
});

it('allows exact files and directory prefixes including ordinary dotfiles, rejecting lookalikes, .git and traversal', () => {
  const rules = branch.parse({ base: 'main', paths: ['observe/', 'skills/**', 'config.json'] });
  const live = { version: 'a'.repeat(40), state: {}, stop: 'stop', stopVerified: true, contract: 'detent-cas-v1' } as const;
  const run = (file: string) => gitPlan(rules, { base: live.version, files: { [file]: 'contents' } }, live);
  for (const good of ['observe/test.yml', 'observe/.env', 'skills/example/SKILL.md', 'skills/.gitlab-ci.yml', 'config.json']) expect(run(good).units).toBe(1);
  for (const bad of ['observed/x', 'skills2/x', 'observe//x', 'observe/x/', 'observe/.git/y',
    'observe/../x', 'skills/a\\b', '/observe/x', 'config.json/a']) expect(() => run(bad)).toThrow();
  for (const rule of ['../', '/observe', 'skills//', 'observe/../test']) expect(() => branch.parse({ base: 'main', paths: [rule] })).toThrow();
});

it('reloads optional Hub operations inside the operator grant and refuses redirected write identities', async () => {
  const { localExecutionHost } = await import('../../channels/executor.ts');
  const { repo, commit } = repository();
  const pinned = { origin: 'https://git.example', policy, gitlabProjectId: 1, readKey: 'HUB_READ_KEY', writeKey: 'HUB_WRITE_KEY' };
  const registration = { ...project, resources: { node: resource } };
  vi.stubEnv('DETENT_CONNECTIONS', JSON.stringify([{ ...connection().envelope, level: 'internal' }]));
  vi.stubEnv('DETENT_PERMISSION_DOMAIN', 'ops');
  for (const [key, value] of Object.entries({ DETENT_GIT_REPO: repo, DETENT_GIT_REMOTE: '', DETENT_GIT_REF: 'HEAD',
    DETENT_HUB_BOOTSTRAP_OWNERS: '7',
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
    commit({ ...files, 'projects/one.yml': JSON.stringify(registration) });
    expect(available()).toEqual(['propose', 'one.node.set', 'one.node.verify']);
    for (const change of [{ origin: 'https://other.example' }, { writeKey: 'DETENT_LEDGER_KEY' },
      { policy: { approvers: ['sso:other'] } }, { policy: { action: { paths: ['other/'] } } }]) {
      commit({ 'projects/one.yml': JSON.stringify({ ...registration, ...change }) });
      expect(() => available()).toThrow('INVALID_HUB_MANIFEST');
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      commit({ 'projects/one.yml': JSON.stringify(registration),
        'adapters/system/set.mjs': files['adapters/system/set.mjs'].replace('"binding":"api"', '"binding":"other"') });
      expect(available()).toEqual(['propose', 'one.node.set', 'one.node.verify']);
      expect(warn).toHaveBeenCalledWith('HUB_REVISION_REJECTED', expect.any(String), 'ADAPTER_BINDING_MISMATCH');
    } finally { warn.mockRestore(); }
  } finally { await host.close(); }
});

it('loads committed engineering Markdown and private HTTP sources while rejecting embedded credentials', () => {
  const { repo, commit } = repository();
  const file = 'skills/release-sop/SKILL.md';
  const markdown = ['---', 'name: release-sop', 'description: Verify a rollout', '---',
    'Read `/etc/app/config.yaml` and `/workspace/infra`.', '```bash', 'helm upgrade app ./chart --dry-run',
    'curl http://127.0.0.1:8080/health', '```', '```yaml', 'host: localhost', 'token: ${APP_TOKEN}', '```'].join('\n');
  const baseUrl = 'http://192.168.242.116:18080';
  const sha = commit({ [file]: markdown, 'projects/one.yml': JSON.stringify({ ...project, httpSources: [{ ...source, baseUrl }] }) });
  const env = { ONE_READ_TOKEN: 'configured-credential', GITLAB_TOKEN: 'other-credential' };
  const hub = loadHubRepository(repo, sha, {}, env);
  expect(hub.hubSkills).toEqual([{ name: 'release-sop', markdown }]);
  expect(hub.sources.http?.[0].baseUrl).toBe(baseUrl);
  for (const bad of ['glpat-xxxx', '-----BEGIN RSA PRIVATE KEY-----', 'https://a:b@host', 'APP_SECRET=literal-secret',
    'eyJabc.def', 'configured-credential', 'other-credential']) {
    const revision = commit({ [file]: markdown + '\n' + bad });
    expect(() => loadHubRepository(repo, revision, {}, env)).toThrow('INVALID_HUB_MANIFEST');
  }
});

it('keeps GitLab alias precedence and the default permission domain consistent across entry points', async () => {
  const { gitlabSettings, settingAny } = await import('../../channels/config.ts');
  for (const [name, value] of Object.entries({ GITLAB_BASE_URL: '', GITLAB_URL: 'http://127.0.0.1:18088',
    GITLAB_PROJECT_ID: '', GITLAB_HUB_PROJECT_ID: '11', DETENT_PROJECT_ID: '22', GITLAB_BOT_ID: '3',
    GITLAB_READ_TOKEN: 'read', GITLAB_COLLAB_TOKEN: '', GITLAB_TOKEN: 'collab', GITLAB_WEBHOOK_SECRET: '',
    GITLAB_WEBHOOK_TOKEN: 'webhook', GITLAB_REPLY_KEY: '', BOT_TURN_KEY: 'reply', DETENT_PERMISSION_DOMAIN: '' }))
    vi.stubEnv(name, value);
  expect(gitlabSettings()).toMatchObject({ baseUrl: 'http://127.0.0.1:18088', readToken: 'read',
    settings: { projectId: 11, botId: 3, signingKey: 'reply', permissionDomain: 'hub' } });
  expect(settingAny('GITLAB_COLLAB_TOKEN', 'GITLAB_TOKEN')).toBe('collab');
  expect(settingAny('GITLAB_WEBHOOK_SECRET', 'GITLAB_WEBHOOK_TOKEN')).toBe('webhook');
  vi.stubEnv('GITLAB_HUB_PROJECT_ID', '');
  expect(gitlabSettings().settings.projectId).toBe(22);
  vi.stubEnv('GITLAB_PROJECT_ID', '33');
  expect(gitlabSettings().settings.projectId).toBe(33);
});

it('supports nested skill files, 512 KiB limit, labImage, schedules, and pinned-cli synthesis', () => {
  const { repo, commit } = repository();
  const largeDoc = 'a'.repeat(128 * 1024);
  const sha = commit({
    'projects/cliapp.yaml': JSON.stringify({
      id: 'cliapp',
      labImage: 'registry.internal:5000/tools/builder:1.2.3',
      schedules: [{
        id: 'nightly-check',
        cron: '0 2 * * *',
        timezone: 'Asia/Shanghai',
        prompt: 'Run nightly health check',
        audience: 'internal',
        target: 'issue/1',
        enabled: true,
      }],
      owners: { project: ['ops:alice'] },
      repositories: { app: { projectId: 'org/cliapp', defaultBranch: 'main' } },
      resources: {
        runner: { binding: 'tool', type: 'release', identity: { ns: 'prod' }, allowedOperations: ['status', 'apply'] },
      },
    }),
    'adapters/tool/status.mjs': moduleSource({
      id: 'status', version: 1, binding: 'tool', carrier: 'pinned-cli', effect: 'read', resourceType: 'release' },
      "export const reads = () => [{ id: 'inspect', carrier: 'pinned-cli', operation: 'status', args: ['status', '{resource.ns}'] }]"),
    'adapters/tool/apply.mjs': moduleSource({
      id: 'apply', version: 1, binding: 'tool', carrier: 'pinned-cli', effect: 'write', resourceType: 'release' },
      "export const render = () => [{ carrier: 'pinned-cli', binding: 'tool', operation: 'apply', args: ['apply', '{resource.ns}'] }]"),
    'skills/ops/SKILL.md': '---\nname: ops\ndescription: Ops skill\n---\nUse references.',
    'skills/ops/scripts/sub/check.sh': 'echo ok',
    'skills/ops/references/runbook.md': largeDoc,
    'skills/ops/templates/values.yaml': 'replicas: 2\n',
    'audiences/ops-team.yaml': JSON.stringify({
      id: 'ops-team', level: 'confidential', maxClassification: 'internal',
      includes: ['public'], allowedProjects: ['cliapp'], allowsPersistentExternalHistory: false,
    }),
  });
  const hub = loadHubRepository(repo, sha);
  expect(hub.hubProjects[0].labImage).toBe('registry.internal:5000/tools/builder:1.2.3');
  expect(hub.hubProjects[0].schedules?.[0]).toMatchObject({ id: 'nightly-check', cron: '0 2 * * *', timezone: 'Asia/Shanghai' });
  expect(hub.hubSkills[0].scripts).toEqual({ 'sub/check.sh': 'echo ok' });
  expect(hub.hubSkills[0].files).toEqual({ 'references/runbook.md': largeDoc, 'templates/values.yaml': 'replicas: 2\n' });
  expect(hub.sources.audiences).toHaveLength(1);

  const cliConn = resolveConnection({
    binding: 'tool', carrier: 'pinned-cli', binary: '/usr/bin/env', level: 'internal',
    operations: [
      { id: 'status', resourceType: 'release', effect: 'read', argsTemplate: [] },
      { id: 'apply', resourceType: 'release', effect: 'write', argsTemplate: [] },
    ],
  }, {});
  const synth = synthesizeHubRegistrations(hub, {
    domain: 'ops',
    connections: new Map([['tool', cliConn]]),
    stateDir: scratch(),
    signingKey: crypto.randomUUID(),
    secrets: new EphemeralSecretStore(),
    makeGitTarget: ({ projectId }) => ({ origin: 'git://' + projectId, endpoint: {
      read: async () => ({ contract: 'detent-cas-v1', version: 'a'.repeat(40), state: {}, stop: 'stop', stopVerified: true }),
      send: async () => undefined,
      lookup: async effectId => ({ effectId, requestDigest: 'b'.repeat(64), result: 'applied', applied: 1 }),
      healthy: async () => true,
    } }),
  });
  expect(synth.readAdapters.map(a => a.adapterId)).toEqual(['status']);
  expect(synth.registrations.map(r => [r.policy.operation, r.origin])).toEqual([
    ['cliapp.app.propose_mr', 'git://org/cliapp'],
    ['cliapp.runner.apply', 'cli:///usr/bin/env'],
  ]);

  // Rejects invalid labImage, invalid cron/timezone, and carrier mismatch
  expect(() => loadHubRepository(repo, commit({
    'projects/bad.yaml': JSON.stringify({ id: 'bad', labImage: 'img;rm -rf /', owners: { project: ['u:1'] } }),
  }))).toThrow('INVALID_HUB_MANIFEST');
  expect(() => loadHubRepository(repo, commit({
    'projects/bad.yaml': JSON.stringify({ id: 'bad', owners: { project: ['u:1'] },
      schedules: [{ id: 's', cron: 'not-a-cron', prompt: 'hi' }] }),
  }))).toThrow('INVALID_HUB_MANIFEST');
  expect(() => loadHubRepository(repo, commit({
    'projects/bad.yaml': JSON.stringify({ id: 'bad', owners: { project: ['u:1'] },
      schedules: [{ id: 's', cron: '* * * * *', timezone: 'Mars/Olympus', prompt: 'hi' }] }),
  }))).toThrow('INVALID_HUB_MANIFEST');
  const wrongConn = resolveConnection({
    binding: 'tool', carrier: 'http', origin: 'https://api.example',
    operations: [{ id: 'status', resourceType: 'release', effect: 'read', method: 'GET', pathTemplate: '/status' }],
  }, {});
  expect(() => synthesizeHubReadAdapters(hub, new Map([['tool', wrongConn]]))).toThrow('ADAPTER_BINDING_MISMATCH');
});

it('limits project skill approval to unchanged ownership in a prior project', () => {
  const { repo, commit } = repository();
  const settings = { labResources: { cpus: 6.5, memoryMb: 16384, pidsLimit: 1024 }, maxWatchTimeoutSeconds: 86400 };
  const prior = loadHubRepository(repo, commit({
    'rootOwners.yml': '[root]',
    'projects/one.yml': JSON.stringify({ ...project, ...settings }),
    'projects/two.yml': JSON.stringify({ id: 'two', owners: { project: ['bob'] } }),
  }));
  expect(prior.hubProjects[0]).toMatchObject(settings);
  const scoped = skill.replace('name: one', 'name: one\nproject: one');
  const load = (body: string) => loadHubRepository(repo, commit({ 'skills/one/SKILL.md': body }));
  const added = load(scoped);
  expect(added.hubSkills).toEqual([{ name: 'one', markdown: scoped, project: 'one' }]);
  const modified = load(scoped + 'Verify again.');
  const approve = (priorHub: typeof prior, nextHub: typeof prior, approverIds = ['7']) =>
    verifyHubEvolution({ priorHub, nextHub, bootstrapOwners: ['boot'], authorId: 'someone', approverIds }).ok;
  expect(approve(prior, added)).toBe(true);
  expect(approve(added, modified)).toBe(true);
  expect(approve(modified, prior)).toBe(true);
  expect(approve(added, modified, ['bob'])).toBe(false);
  expect(approve(added, modified, ['boot'])).toBe(true);
  const global = load(skill);
  const moved = load(scoped.replace('project: one', 'project: two'));
  const unknown = load(scoped.replace('project: one', 'project: missing'));
  for (const next of [global, moved, unknown]) {
    expect(approve(added, next, ['7', 'bob'])).toBe(false);
    expect(approve(added, next, ['root'])).toBe(true);
  }
  expect(approve(prior, global)).toBe(false);
  expect(approve(prior, unknown)).toBe(false);
  expect(approve(global, added)).toBe(false);
  expect(approve(added, { ...modified, rootOwners: ['other'] })).toBe(false);
  expect(approve(added, { ...modified, rootOwners: ['other'] }, ['7', 'root'])).toBe(true);
  for (const change of [{ maxWatchTimeoutSeconds: 59 }, { maxWatchTimeoutSeconds: 86401 },
    ...[{ cpus: 33 }, { memoryMb: 255 }, { pidsLimit: 8193 }].map(v => ({ labResources: { ...settings.labResources, ...v } }))]) {
    const sha = commit({ 'projects/one.yml': JSON.stringify({ ...project, ...settings, ...change }) });
    expect(() => loadHubRepository(repo, sha)).toThrow('INVALID_HUB_MANIFEST');
  }
});
