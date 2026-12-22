import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { localExecutionHost } from '../../channels/executor.ts';
import { gitlabMergeRequestTarget } from '../../channels/gitlab/target.ts';
import { runIsolatedModule } from '../adapters/isolate.ts';
import { EMPTY_REPO_REVISION, git, materializeReadOnlySnapshot, resolveRepoRevision, syncRepoMirror,
  tryResolveRepoRevision } from '../connectors/git.ts';
import { resolveConnection } from '../exchange/envelope.ts';
import { EphemeralSecretStore } from '../exchange/secrets.ts';
import { Executor, runPreAuthorizedRollback } from '../execution.ts';
import { emptyHubRepository, loadHubRepository, synthesizeHubRegistrations } from '../hub.ts';
import { openLab } from '../lab/workspace.ts';
import { Seals } from '../seal.ts';
import { moduleSource } from './adapter-fixture.ts';
import { scratch, trialLedger } from './delivery-fixture.ts';
import { testDriver, using } from './fixture.ts';
import { policy, repository } from './hub-fixture.ts';
import { socketFree } from './offline.ts';

socketFree();

const owner = { channel: 'cli', permissionDomain: 'ops', projectId: 7, speakerId: 'uid:5',
  audience: 'internal', internal: false, topic: 'issue/1', threadScope: 'main' } as const;
const project = { id: 'svc', owners: { project: [5] }, repositories: { app: { projectId: 7 } } };
const resource = { binding: 'api', type: 'site', identity: { id: 7 }, allowedOperations: ['publish'] };
const host = () => ({ domain: 'ops', signingKey: randomUUID(), stateDir: scratch(),
  secrets: new EphemeralSecretStore(), connections: new Map() });

function init(format = 'sha1') {
  const repo = scratch();
  git(repo, ['init', '-q', '--template=', '-b', 'main', '--object-format=' + format]);
  return repo;
}

function firstCommit(repo: string, content = '[5]') {
  writeFileSync(join(repo, 'rootOwners.json'), content);
  git(repo, ['add', 'rootOwners.json']);
  git(repo, ['-c', 'user.name=Trial', '-c', 'user.email=trial@example.org', 'commit', '-qm', 'initial']);
  return git(repo, ['rev-parse', 'HEAD']).trim();
}

it('distinguishes unborn repositories from corrupt, inaccessible and missing revisions', async () => {
  const repo = init(), mirror = scratch(), remoteUrl = pathToFileURL(repo).href;
  expect(tryResolveRepoRevision(repo)).toBeUndefined();
  expect(() => resolveRepoRevision(repo)).toThrow();
  expect(syncRepoMirror(repo, { allowEmpty: true })).toBe(EMPTY_REPO_REVISION);
  expect(() => syncRepoMirror(mirror, { remoteUrl })).toThrow('MIRROR_SYNC_FAILED');
  expect(syncRepoMirror(mirror, { remoteUrl, allowEmpty: true })).toBe(EMPTY_REPO_REVISION);
  expect(syncRepoMirror(mirror, { remoteUrl, ref: 'main', allowEmpty: true })).toBe(EMPTY_REPO_REVISION);
  expect(() => loadHubRepository(repo, EMPTY_REPO_REVISION)).toThrow('INVALID_REVISION');
  expect(synthesizeHubRegistrations(emptyHubRepository(), host())).toEqual({
    registrations: [], readAdapters: [], unconfigured: [] });
  const lab = using(await openLab({ apiKey: randomUUID(), baseUrl: 'https://model.example', testDriver,
    sources: { git: { repo, level: 'internal' } } }, owner, async () => true));
  expect(lab.revision).toBe(EMPTY_REPO_REVISION);
  expect(readdirSync(lab.workspace)).toEqual([]);
  expect(lab.repoSnapshots).toEqual([]);
  const sha = firstCommit(repo);
  const pinned = using(await openLab({ apiKey: randomUUID(), baseUrl: 'https://model.example', testDriver,
    sources: { git: { repo, level: 'internal', ref: EMPTY_REPO_REVISION }, repos: { hub: { repo, level: 'internal' } } } },
  owner, async () => true));
  expect(pinned.revision).toBe(EMPTY_REPO_REVISION);
  expect(readdirSync(pinned.workspace)).toEqual([]);
  expect(syncRepoMirror(mirror, { remoteUrl, allowEmpty: true })).toBe(sha);
  expect(() => tryResolveRepoRevision(repo, 'missing')).toThrow();
  expect(() => syncRepoMirror(mirror, { remoteUrl, ref: 'missing', allowEmpty: true })).toThrow('MIRROR_SYNC_FAILED');
  expect(() => tryResolveRepoRevision(scratch())).toThrow();
  expect(() => tryResolveRepoRevision(join(repo, 'absent'))).toThrow();
  expect(() => syncRepoMirror(mirror, { remoteUrl: pathToFileURL(scratch()).href, allowEmpty: true }))
    .toThrow('MIRROR_SYNC_FAILED');
  writeFileSync(join(repo, '.git/refs/heads/main'), 'f'.repeat(40) + '\n');
  expect(() => tryResolveRepoRevision(repo)).toThrow();
});

it('loads actual SHA-256 trees and accepts 64-hex branch heads', async () => {
  const repo = init('sha256'), sha = firstCommit(repo);
  expect(sha).toHaveLength(64);
  expect(resolveRepoRevision(repo)).toBe(sha);
  expect(syncRepoMirror(scratch(), { remoteUrl: pathToFileURL(repo).href, allowEmpty: true })).toBe(sha);
  expect(loadHubRepository(repo, sha).rootOwners).toEqual(['5']);
  expect(materializeReadOnlySnapshot(repo, scratch(), sha)).toBe(sha);
  const target = gitlabMergeRequestTarget({ policy, baseUrl: 'https://git.example', projectId: 7,
    signingKey: randomUUID(), stateDir: scratch(), readToken: randomUUID(), writeToken: randomUUID(),
    fetch: async () => Response.json({ commit: { id: sha } }) });
  expect((await target.read()).version).toBe(sha);
  expect(() => loadHubRepository(repo, sha.slice(0, 48))).toThrow('INVALID_REVISION');
});

it('ignores auxiliary files only after checking blob safety, size and credentials', () => {
  const { repo, commit } = repository();
  const fields = { variables: { rules: ['a'] }, when: 'nightly', rules: ['a'] };
  const manifest = { ...project, metadata: fields, environments: { prod: {
    resources: { node: { ...resource, identity: fields } } } } };
  const revision = commit({ '.gitlab-ci.yml': 'job: {script: test}', '.gitignore': 'out/', '.gitattributes': '* text',
    'docs/runbook.md': 'Example', '.github/workflows/ci.yml': 'on: push', '.editor.json': '{}',
    '.ci.yaml': 'variables: { DEPLOY_TOKEN: $CI_JOB_TOKEN }',
    'projects/svc.json': JSON.stringify(manifest) });
  expect(loadHubRepository(repo, revision).hubProjects[0]).toMatchObject({ ...manifest, owners: { project: ['5'] } });
  expect(() => loadHubRepository(repo, commit({ 'projects/svc.json': JSON.stringify({ ...project, steps: [] }) })))
    .toThrow('DSL_FORBIDDEN');
  for (const [file, content, error] of [
    ['cordis.patch.yml', '', 'UNSAFE_HUB_ENTRY'], ['docs/cordis.patch.yml', '', 'UNSAFE_HUB_ENTRY'],
    ['docs/large.md', 'x'.repeat(512 * 1024 + 1), 'UNSAFE_HUB_ENTRY'],
    ['.gitlab-ci.yml', 'TOKEN: literal-credential', 'INLINE_CREDENTIAL'],
    ['.ci.json', '{"password":"bad"}', 'INLINE_CREDENTIAL'],
    ['docs/runbook.md', 'Bearer sensitive', 'INLINE_CREDENTIAL'],
    ['README.md', 'Bearer sensitive', 'INLINE_CREDENTIAL'],
  ]) {
    const sample = repository();
    expect(() => loadHubRepository(sample.repo, sample.commit({ [file]: content }))).toThrow(error);
  }
  const link = repository();
  mkdirSync(join(link.repo, 'docs'));
  symlinkSync('../README.md', join(link.repo, 'docs/link'));
  expect(() => loadHubRepository(link.repo, link.commit({}))).toThrow('UNSAFE_HUB_ENTRY');
});

function hostEnv(repo: string, remote = '') {
  for (const [key, value] of Object.entries({
    DETENT_GIT_REPO: repo, DETENT_GIT_REF: 'refs/heads/main', DETENT_GIT_REMOTE: remote, DETENT_TARGETS: '',
    DETENT_PERMISSION_DOMAIN: 'ops', DETENT_SOURCE_LEVEL: 'internal', DETENT_HUB_BOOTSTRAP_OWNERS: '5,sso:alice',
    DETENT_CONNECTIONS: '[]', DETENT_CONNECTIONS_FILE: '', DETENT_CHANGE_DIR: scratch(),
    DETENT_LEDGER_KEY: randomUUID(), DETENT_CHANGE_KEY: randomUUID(), DETENT_CARD_KEY: randomUUID(),
    DETENT_STORAGE_PROFILE: 'development', MYSQL_HOST: '127.0.0.1', MYSQL_DATABASE: '', MYSQL_USER: 'test',
    MYSQL_PASSWORD: randomUUID(), DETENT_CONTROL_MYSQL_DATABASE: '', DETENT_CLEARINGHOUSE_MYSQL_DATABASE: 'detent_test',
    DETENT_KILL_SWITCH_MYSQL_DATABASE: 'detent_test', GITLAB_PROJECT_ID: '7', GITLAB_BASE_URL: 'https://git.example',
    GITLAB_READ_TOKEN: randomUUID(), GITLAB_WRITE_TOKEN: randomUUID(),
  })) vi.stubEnv(key, value);
}

it('registers the bootstrap MR on an unborn hub, then switches to the committed owners without downgrading', async () => {
  const repo = init();
  hostEnv(repo);
  const local = using(localExecutionHost(vi.fn())!);
  const available = () => local.executor.available(owner).map(r => r.policy);
  expect(available()).toEqual([expect.objectContaining({ operation: 'hub.propose_mr', resourceScope: 'hub',
    project: '7', callerProjects: ['7'], approvers: ['gitlab:5', 'sso:alice'], minApprovers: 1,
    action: { kind: 'git', base: 'main', paths: ['**'], allowedBranchPrefixes: ['detent/'] } })]);
  expect(local.currentHub()?.revision).toBe(EMPTY_REPO_REVISION);
  local.refreshConnections();
  expect(available()).toHaveLength(1);
  const sha = firstCommit(repo, '[8]');
  expect(available()[0].approvers).toEqual(['gitlab:8']);
  git(repo, ['update-ref', '-d', 'refs/heads/main', sha]);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await local.refreshHubRevision()).toMatchObject({ ok: false, reason: 'EMPTY_HUB_REVISION' });
  expect(available()[0].approvers).toEqual(['gitlab:8']);
  expect(local.currentHub()?.revision).toBe(sha);
  expect(warn).toHaveBeenCalledWith('HUB_REVISION_REJECTED', EMPTY_REPO_REVISION, 'EMPTY_HUB_REVISION');
});

it('verifies the first remote commit and preserves it if upstream refs disappear', async () => {
  const repo = init();
  hostEnv(scratch(), pathToFileURL(repo).href);
  const verify = vi.fn(async () => ({ authorId: 'other', approverIds: ['5'] }));
  const local = using(localExecutionHost(vi.fn(), { hubRevisionVerifier: { kind: 'git-signature', verify } })!);
  expect(await local.refreshHubRevision()).toEqual({ ok: true, revision: EMPTY_REPO_REVISION });
  expect(verify).not.toHaveBeenCalled();
  const sha = firstCommit(repo);
  expect(await local.refreshHubRevision()).toEqual({ ok: true, revision: sha });
  expect(verify).toHaveBeenCalledOnce();
  git(repo, ['update-ref', '-d', 'refs/heads/main', sha]);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await local.refreshHubRevision()).toMatchObject({ ok: false, reason: 'EMPTY_HUB_REVISION' });
  expect(local.currentHub()?.revision).toBe(sha);
});

it('respects the configured proposal target, caller projects and missing write credentials', () => {
  const { repo, commit } = repository();
  commit({ 'rootOwners.json': '[8]', 'projects/svc.json': JSON.stringify(project) });
  hostEnv(repo);
  vi.stubEnv('GITLAB_WRITE_TOKEN', '');
  expect(using(localExecutionHost(vi.fn())!).executor.available(owner)).toEqual([]);
  vi.stubEnv('DETENT_HUB_VCS_BINDING', 'other');
  const endpoint = { read: vi.fn(), send: vi.fn(), lookup: vi.fn(), healthy: vi.fn() };
  const local = using(localExecutionHost(vi.fn(), { vcsTargets: new Map([['other', {
    identityPrefix: 'other:', create: () => ({ origin: 'other://hub', endpoint }) }]]) })!);
  expect(local.executor.available({ ...owner, projectId: 'svc' })).toMatchObject([
    { policy: { operation: 'hub.propose_mr', approvers: ['other:8'], callerProjects: ['7', 'svc'] } }]);
});

const meta = { version: 1, resourceType: 'site', carrier: 'http', binding: 'api', effect: 'write' };
function connection(send?: typeof fetch) {
  const pathTemplate = '/sites/{resource.id}';
  return resolveConnection({ carrier: 'http', binding: 'api', origin: 'https://api.example', level: 'internal',
    read: { kind: 'bearer', tokenEnv: 'READ' }, write: { kind: 'bearer', tokenEnv: 'WRITE' }, operations: [
      { id: 'inspect', resourceType: 'site', effect: 'read', method: 'GET', pathTemplate },
      { id: 'update', resourceType: 'site', effect: 'write', method: 'PUT', pathTemplate },
    ] }, { READ: randomUUID(), WRITE: randomUUID() }, { fetch: send });
}

it('compiles promotion constraints for the named resource and matching repository operations only', () => {
  const { repo, commit } = repository();
  const identity = { ...resource.identity, sourceBranch: 'other', targetBranch: 'other', autoMerge: true,
    requireGreenPipeline: false, requiredJobs: ['build', 'extra'], allowedPaths: ['src/lib/', 'test/**', 'other'] };
  const promo = { ...resource, identity, allowedOperations: ['vcs.merge'] };
  const alias = { ...promo, canonicalId: '7', allowedOperations: ['vcs.merge', 'publish'] };
  const promotion = { sourceBranch: 'dev', targetBranch: 'main', autoMerge: false, mergeOperation: 'svc.promotion.vcs.merge',
    requiredJobs: ['test', 'build'], allowedPaths: ['src/**', 'test/unit.ts'] };
  const hub = loadHubRepository(repo, commit({
    'projects/svc.json': JSON.stringify({ ...project, promotion, resources: { promotion: promo, alias,
      other: { ...alias, canonicalId: '8' } }, environments: { prod: { resources: { alias: {
        ...alias, identity: { id: 7, allowedPaths: ['**'] } } } } } }),
    'adapters/api/merge.mjs': moduleSource({ ...meta, id: 'vcs.merge' }),
    'adapters/api/publish.mjs': moduleSource({ ...meta, id: 'publish' }),
  }));
  const compile = () => synthesizeHubRegistrations(hub, { ...host(), connections: new Map([['api', connection()]]) });
  const { registrations } = compile();
  const slots = (suffix: string) => {
    const { action } = registrations.find(r => r.policy.operation === 'svc.' + suffix)!.policy;
    if (action.kind !== 'adapter') throw Error('EXPECTED_ADAPTER');
    return action.resourceSlots;
  };
  const expected = { id: 7, sourceBranch: 'dev', targetBranch: 'main', autoMerge: false, requireGreenPipeline: true,
    requiredJobs: ['test', 'build', 'extra'], allowedPaths: ['src/lib/', 'test/unit.ts'] };
  expect(slots('promotion.vcs.merge')).toEqual(expected);
  expect(slots('alias.vcs.merge')).toEqual(expected);
  expect(slots('prod.alias.vcs.merge')).toEqual({ ...expected, requiredJobs: promotion.requiredJobs,
    allowedPaths: promotion.allowedPaths });
  expect(slots('alias.publish')).toEqual(identity);
  expect(slots('other.vcs.merge')).toEqual(identity);
  expect(hub.hubProjects[0].resources.promotion.identity).toEqual(identity);
  expect(compile().registrations.map(r => r.policy)).toEqual(registrations.map(r => r.policy));
});

it('requires human approval when autoMerge is off and relaxes only the green-pipeline requirement', async () => {
  const mod = readFileSync(join(import.meta.dirname, '../../examples/hub-presets/adapters/gitlab/adapter.mjs'), 'utf8');
  const sourceSha = 'a'.repeat(64), targetSha = 'b'.repeat(64);
  const source = { commit: { id: sourceSha } }, target = { commit: { id: targetSha } };
  const mr = { iid: 1, state: 'opened', source_branch: 'dev', target_branch: 'main', sha: sourceSha, has_conflicts: false };
  const input = { mrIid: 1, expectedSourceSha: sourceSha };
  const slots = { sourceBranch: 'dev', targetBranch: 'main', promotionOnly: true, autoMerge: false,
    requireGreenPipeline: false, allowedPaths: ['src/'] };
  const reads = { mr, source, target, lastSource: source, lastTarget: target, pipelines: [],
    diff: { overflow: false, sha: sourceSha, changes: [{ old_path: 'src/a', new_path: 'src/b' }] } };
  const merge = (extra = {}, patch = {}) => runIsolatedModule(mod, 'planMergeMr',
    { resource: { ...slots, ...extra }, input, reads: { ...reads, ...patch } });
  const open = (autoMerge: boolean, title?: string) => runIsolatedModule(mod, 'planOpenMr', {
    resource: { ...slots, autoMerge }, input: { ...input, title }, reads: { source, opened: [] } });
  expect(await open(false)).toMatchObject({ delegateReady: false, version: sourceSha });
  expect(await open(true, 'Manual')).toMatchObject({ delegateReady: false });
  expect(await open(true)).toMatchObject({ delegateReady: true });
  expect(await merge()).toMatchObject({ delegateReady: false, version: sourceSha + ':' + targetSha });
  expect(await merge({ autoMerge: true })).toMatchObject({ delegateReady: true });
  for (const patch of [{ lastSource: target }, { lastTarget: source }, { mr: { ...mr, draft: true } },
    { mr: { ...mr, state: 'closed' } }, { mr: { ...mr, has_conflicts: true } },
    { diff: { ...reads.diff, changes: [{ old_path: 'src/a', new_path: 'private/b' }] } }])
    expect(await merge({}, patch)).toMatchObject({ check: false });
  expect(await merge({ requireGreenPipeline: undefined })).toMatchObject({ check: false });
  const required = { requiredJobs: ['lint'] };
  const pipelines = [{ id: 7, sha: sourceSha, ref: 'dev', status: 'failed' }];
  const jobs = [{ name: 'lint', status: 'success' }, { name: 'extra', status: 'failed' }];
  expect(await merge(required, { pipelines })).toMatchObject({ check: false });
  expect(await merge(required, { pipelines, jobs })).toMatchObject({ state: { pipelineId: 7 }, delegateReady: false });
  expect(await merge(required, { pipelines: [{ ...pipelines[0], sha: targetSha }], jobs })).toMatchObject({ check: false });
  expect(await merge({ requireGreenPipeline: true }, { pipelines, jobs })).toMatchObject({ check: false });
});

const rule = { source: 'errors', threshold: 5, windows: 2, windowMs: 1000, samples: 4 };
const hooks = `
  export const reads = () => [{ id: 'live', operation: 'inspect', path: '/sites/{resource.id}' }];
  export const plan = ({reads}) => ({ version: reads.live.version, state: reads.live });
  export const render = ({input}) => [{ method: 'PUT', operation: 'update', path: '/sites/{resource.id}', json: input }];
  export const reconcile = ({input, reads}) => reads.live.version === input.version
    ? { state: 'applied', detail: reads.live.detail } : { state: 'unknown' };`;
function rollbackHub() {
  const { repo, commit } = repository();
  const input = { version: 'string' };
  const capabilities = { cas: 'precheck', idempotency: 'none', reconcilable: true, rollbackAdapterId: 'site.undo' };
  return loadHubRepository(repo, commit({
    'projects/svc.json': JSON.stringify({ ...project, environments: { prod: { resources: {
      node: { ...resource, allowedOperations: ['publish', 'site.undo'] } } } } }),
    'adapters/api/forward.mjs': moduleSource({ ...meta, id: 'publish', input, capabilities }, hooks),
    'adapters/api/undo.mjs': moduleSource({ ...meta, id: 'site.undo', input }, hooks),
  }));
}

it('validates rollback declarations independently of the resource grant and compiles only allowed operations', () => {
  const hub = rollbackHub();
  const compile = () => synthesizeHubRegistrations(hub, { ...host(), connections: new Map([['api', connection()]]) });
  expect(compile().registrations[0].policy.action).toMatchObject({
    rollbackAdapterId: 'site.undo', rollbackOperation: 'svc.prod.node.site.undo' });
  hub.hubProjects[0].environments.prod.resources.node.allowedOperations = ['publish'];
  const action = compile().registrations[0].policy.action;
  expect(action).toMatchObject({ rollbackAdapterId: 'site.undo' });
  expect(action).not.toHaveProperty('rollbackOperation');
  const undo = hub.hubAdapters.find(a => a.meta.id === 'site.undo')!;
  undo.meta.binding = 'other';
  expect(compile).toThrow('ADAPTER_BINDING_MISMATCH');
  undo.meta.binding = 'api';
  undo.meta.resourceType = 'other';
  expect(compile).toThrow('ADAPTER_BINDING_MISMATCH');
  undo.meta.resourceType = 'site';
  undo.meta.effect = 'read';
  expect(compile).toThrow('UNKNOWN_ROLLBACK_ADAPTER');
  hub.hubAdapters = hub.hubAdapters.filter(a => a !== undo);
  expect(compile).toThrow('UNKNOWN_ROLLBACK_ADAPTER');
});

async function rollbackFixture() {
  const { ledger, grants } = trialLedger();
  const reserve = vi.spyOn(ledger, 'reserveAndAcquireEpoch');
  const state = { version: 'current', drop: false, partial: false, hold: false };
  const writes: unknown[] = [];
  const send: typeof fetch = async (url, init) => {
    const request = new Request(url, init);
    if (request.method === 'GET') return Response.json({ version: state.version,
      ...(writes.length && state.partial && { detail: 'CONCURRENT_TARGET_ADVANCE:other' }) });
    const body = await request.json();
    writes.push(body);
    state.version = body.version;
    if (state.drop) throw Error('DISCONNECTED');
    return Response.json(body);
  };
  const stop = { assertNotHeld: vi.fn(async (scope: string) => {
    if (state.hold && scope === 'svc:prod') throw Error('PROTECTION_HELD');
    return 0;
  }) };
  const { registrations } = synthesizeHubRegistrations(rollbackHub(), { ...host(), stop,
    connections: new Map([['api', connection(send)]]) });
  const dir = scratch(), key = randomUUID();
  const restart = () => new Executor(new Seals(dir, key), ledger, stop, registrations, async () => 'uid:5');
  const executor = restart();
  const forward = await executor.prepare(owner, 'svc.prod.node.publish', { version: 'next' });
  const anchor = { version: 'previous' };
  const c = await executor.prepareRollback(owner, forward.id, anchor, rule);
  expect(c).toMatchObject({ forwardChangeId: forward.id, operation: 'svc.prod.node.site.undo',
    condition: rule, expectedVersion: 'current', payload: { candidate: anchor }, units: 1 });
  expect(c.id).not.toEqual(forward.id);
  expect(c.effectId).not.toEqual(forward.effectId);
  expect(Object.isFrozen(c.condition)).toBe(true);
  expect(stop.assertNotHeld.mock.calls.map(([scope]) => scope)).toContain('svc:prod');
  expect(executor.asService()).not.toHaveProperty('prepareRollback');
  await executor.bindAsync(c.id, owner, 'decision', 1);
  const grant = await executor.authorize(c.id, 'human');
  expect(grants).toMatchObject([{ issueRef: c.id, singleUse: true, grantedBudget: 1 }]);
  const now = Math.ceil(Date.now() / 1000) * 1000 + 3000;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  const windows = [2, 1].map(n => ({ source: rule.source, start: now - n * 1000, end: now - (n - 1) * 1000,
    samples: rule.samples, complete: true, value: 6 }));
  const run = (read = async (): Promise<unknown> => windows) => runPreAuthorizedRollback(restart(), c.id, grant, read);
  return { executor, forward, c, grant, windows, run, writes, reserve, state, ledger, restart };
}

it('requires complete consecutive post-approval windows and spends one separate rollback grant exactly once', async () => {
  const { executor, forward, c, grant, windows, run, writes, reserve } = await rollbackFixture();
  await expect(executor.prepareRollback({ ...owner, speakerId: 'uid:9' }, forward.id, {}, rule)).rejects.toThrow('OUT_OF_SCOPE');
  await expect(executor.prepareRollback(owner, c.id, {}, rule)).rejects.toThrow('ROLLBACK_NOT_CONFIGURED');
  await expect(executor.prepareRollback(owner, forward.id, {}, { ...rule, windows: 0 })).rejects.toThrow();
  expect((await executor.commit(c.id, grant)).execution).toBe('waiting');
  expect((await runPreAuthorizedRollback(executor, c.id, 'wrong', async () => windows)).execution).toBe('stale');
  for (const invalid of [undefined, [], windows.slice(1), ...[{ complete: false }, { value: 5 }, { samples: 3 },
    { source: 'other' }, { start: windows[0].start - 1000 }].map(p => [{ ...windows[0], ...p }, windows[1]])])
    expect((await run(async () => invalid)).execution).toBe('waiting');
  expect((await run(async () => { throw Error('OFFLINE'); })).execution).toBe('waiting');
  expect(reserve).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
  expect((await run()).execution).toBe('confirmed');
  expect((await run()).execution).toBe('confirmed');
  expect(reserve).toHaveBeenCalledOnce();
  expect(writes).toEqual([{ version: 'previous' }]);
});

it.each(['drift', 'hold', 'after-reservation'])('blocks rollback on %s', async mode => {
  const { run, state, writes, reserve, ledger, windows } = await rollbackFixture();
  if (mode === 'drift') state.version = 'unrelated';
  if (mode === 'hold') state.hold = true;
  const abort = vi.spyOn(ledger, 'markAborted').mockResolvedValue(undefined);
  const read = vi.fn(async () => windows).mockResolvedValueOnce(windows);
  if (mode === 'after-reservation') read.mockResolvedValueOnce([]);
  expect((await run(read)).execution).toBe('stale');
  expect(reserve).toHaveBeenCalledTimes(mode === 'after-reservation' ? 1 : 0);
  expect(abort).toHaveBeenCalledTimes(mode === 'after-reservation' ? 1 : 0);
  expect(writes).toEqual([]);
});

it.each(['unknown', 'partial'])('never replays a rollback with %s status, even after restart', async mode => {
  const { run, c, state, writes, reserve, restart } = await rollbackFixture();
  state.drop = mode === 'unknown';
  state.partial = mode === 'partial';
  expect((await run()).execution).toBe(mode);
  const read = vi.fn();
  expect((await run(read)).execution).toBe(mode);
  expect(read).not.toHaveBeenCalled();
  expect(reserve).toHaveBeenCalledOnce();
  if (state.drop) expect((await restart().lookupOnly(c.effectId)).execution).toBe('confirmed');
  expect(writes).toEqual([{ version: 'previous' }]);
});
