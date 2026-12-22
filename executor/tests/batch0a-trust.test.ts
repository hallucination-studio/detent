import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { execution, reconcile } from '../../channels/executor.ts';
import { gitlabMergeRequestTarget } from '../../channels/gitlab/target.ts';
import { applyMigrations, resolveMysqlConfig, type MysqlClient, type MysqlExecutor } from '../../storage/src/index.ts';
import { ArtifactStore } from '../artifact-store.ts';
import { mysqlTarget } from '../connectors/mysql-target.ts';
import { plan, type Policy } from '../connectors/registry.ts';
import { sealedTarget, snapshot, type Baseline, type Dispatch, type Plan } from '../connectors/target.ts';
import { ancestorScopes } from '../connectors/types.ts';
import { resolveConnection } from '../exchange/envelope.ts';
import { EphemeralSecretStore } from '../exchange/secrets.ts';
import { loadHubRepository, synthesizeHubRegistrations } from '../hub.ts';
import { MysqlSealStore } from '../relay/control-plane.ts';
import { digest, Seals, type SealBackend, type SealLockLease } from '../seal.ts';
import type { ExecutorService } from '../service.ts';
import { moduleSource } from './adapter-fixture.ts';
import { scratch } from './delivery-fixture.ts';
import { policy, repository } from './hub-fixture.ts';

const scopes = ['a', 'a:b', 'a:b:c'];
const scoped = { ...policy, resourceScope: scopes[2] };
const live: Baseline = { contract: 'detent-cas-v1', version: 'a'.repeat(40), state: {}, stop: 'pause', stopVerified: true };
const candidate = { base: live.version, files: { 'projects/sample.json': '{}' } };
const large = 'x'.repeat(512 * 1024 + 1);

function dispatch({ resourceScope, target, operation }: Policy, baseline: Baseline, { payload, units }: Plan): Dispatch {
  return { resourceScope, target, operation, payload, units, expectedVersion: baseline.version,
    baselineDigest: snapshot(baseline), effectId: digest([resourceScope, target, operation, baseline.version, digest(payload)]),
    fencingEpoch: 1, protectionEpoch: 0, authorizedAt: Date.now(), expiresAt: new Date(Date.now() + 60_000).toISOString() };
}

function vault(lease?: SealLockLease) {
  const records = new Map<string, { body: string; mac: string }>();
  const sealBackend: SealBackend = {
    async putOnce(id, body, mac) {
      if (records.has(id)) throw Error('DUPLICATE_SEAL');
      records.set(id, { body, mac });
    },
    async get(id) { return records.get(id); },
    async has(id) { return records.has(id); },
    async retire(id) { records.delete(id); },
    async putFence(scope, _epoch, body, mac) { records.set(scope + '.fence', { body, mac }); },
    async withLock(_key, run) { return run(lease); },
  };
  return { stateDir: scratch(), signingKey: randomUUID(), sealBackend, artifactDomain: 'operations',
    artifactStore: new ArtifactStore(scratch()), requireBackendLock: true };
}

function gitOptions() {
  return { policy: scoped, projectId: 1, baseUrl: 'https://source.example', readToken: randomUUID(), writeToken: randomUUID() };
}

it('lists strict ancestors from the root to the immediate parent', () => {
  expect(ancestorScopes('a:b:c')).toEqual(['a', 'a:b']);
  expect(ancestorScopes('a')).toEqual([]);
});

it.each(['sealed', 'gitlab'])('%s checks every scope and blocks a new intermediate hold before sending', async kind => {
  const checked: string[] = [];
  let held = false;
  const stop = { async assertNotHeld(scope: string) {
    checked.push(scope);
    if (held && scope === 'a:b') throw Error('PROTECTION_HELD');
    return 0;
  } };
  const options = { ...vault(), ...gitOptions(), stop };
  const write = vi.fn();
  const target = kind === 'sealed' ? sealedTarget(options, {
    read: async () => live,
    prepare: async () => ({ plan: plan(scoped, candidate, live), record: {}, execute: write }),
    reconcile: async () => undefined,
  }) : gitlabMergeRequestTarget({ ...options, async fetch(url, init) {
    if (init?.method === 'POST') write();
    return Response.json(String(url).includes('/merge_requests') ? [] : { commit: { id: live.version } });
  } });
  const baseline = await target.read();
  expect(checked.splice(0)).toEqual(scopes);
  const request = dispatch(scoped, baseline, plan(scoped, candidate, baseline));
  held = true;
  await expect(target.read()).rejects.toThrow('PROTECTION_HELD');
  expect(checked.splice(0)).toEqual(scopes.slice(0, 2));
  await target.send(request);
  expect(checked).toEqual(scopes.slice(0, 2));
  expect(write).not.toHaveBeenCalled();
  expect(await target.lookup(request.effectId)).toMatchObject({ result: 'stale', applied: 0 });
});

it.each([true, false])('binds the full scope hierarchy in both SQL paths with intermediate hold = %s', async held => {
  const p: Policy = { ...scoped, action: { kind: 'db', keys: ['colour'], values: ['blue'] } };
  const baseline = { ...live, state: [{ key: 'colour', value: 'green', version: '1' }] };
  const protections: [string, string[]][] = [];
  const tx = {
    async query(sql: string, params: Buffer[]) {
      if (sql.includes('.protections')) {
        const keys = params.map(value => value.toString());
        protections.push([sql, keys]);
        return held && keys.includes('a:b') ? [{ protection_epoch: 1 }] : [];
      }
      return sql.includes('target_fences') ? [{ epoch: 0, spent: 0 }] : [];
    },
    execute: vi.fn(),
  };
  const client = () => ({ transaction: (work: (executor: typeof tx) => Promise<unknown>) => work(tx) }) as unknown as MysqlClient;
  const apply = vi.fn(async () => 1);
  const target = mysqlTarget(client(), client(), 'guard', p, { snapshot: async () => baseline, apply }, async () => true);
  if (held) await expect(target.read()).rejects.toThrow('PROTECTION_HELD');
  else expect(await target.read()).toEqual(baseline);
  await target.send(dispatch(p, baseline, plan(p, { colour: 'blue' }, baseline)));
  const sql = 'SELECT protection_epoch FROM `guard`.protections WHERE resource_scope IN (?,?,?)';
  expect(protections).toEqual([[sql, scopes], [sql + ' FOR SHARE', scopes]]);
  expect(apply).toHaveBeenCalledTimes(held ? 0 : 1);
  const [insert, params] = tx.execute.mock.calls.at(-1)!;
  expect(insert).toContain('INSERT INTO target_audit');
  expect(JSON.parse(params[1].toString()).result).toBe(held ? 'stale' : 'applied');
});

async function expectOffloaded(backend: SealBackend, id: string) {
  const stored = await backend.get(id);
  expect(stored!.body.length).toBeLessThan(512);
  const ref = JSON.parse(stored!.body).__detentArtifactRef;
  expect(ref.permissionDomain).toBe('operations');
  expect(ref.bytes).toBeGreaterThan(512 * 1024);
}

it('offloads a large hub adapter attempt and reads it back after rebuilding the registration', async () => {
  const { repo, commit } = repository();
  const sha = commit({
    'projects/a.json': JSON.stringify({ id: 'a', owners: { project: ['1'] }, resources: {
      config: { binding: 'svc', type: 'app', identity: {}, allowedOperations: ['sync'] },
    } }),
    'adapters/svc/sync.mjs': moduleSource({ id: 'sync', version: 1, binding: 'svc', carrier: 'http',
      effect: 'write', resourceType: 'app', input: { files: 'file-map' } }, `
      export const render = () => [{ method: 'POST', path: '/sync' }]
      export const reconcileReads = () => [{ id: 'live', operation: 'inspect', path: '/state' }]
      export const reconcile = ({input, response}) => ({state: input.files.sample.length === response.bytes ? 'applied' : 'unknown'})
    `),
  });
  const hub = loadHubRepository(repo, sha, {}, {});
  const fetch = vi.fn(async () => Response.json({ bytes: large.length }));
  const connection = resolveConnection({ binding: 'svc', carrier: 'http', origin: 'https://svc.example',
    read: { kind: 'none' }, write: { kind: 'bearer', tokenEnv: 'TOKEN' }, operations: [
      { id: 'inspect', resourceType: 'app', effect: 'read', method: 'GET', pathTemplate: '/state' },
      { id: 'sync', resourceType: 'app', effect: 'write', method: 'POST', pathTemplate: '/sync' },
    ] }, { TOKEN: randomUUID() }, { fetch });
  const host = { ...vault(), domain: 'operations', connections: new Map([['svc', connection]]), secrets: new EphemeralSecretStore() };
  const register = () => synthesizeHubRegistrations(hub, host).registrations[0];
  const { endpoint, policy: p } = register();
  const input = { files: { sample: large } };
  const target = endpoint.forCandidate!(input);
  const baseline = await target.read();
  const request = dispatch(p, baseline, await target.plan!(input, baseline));
  await target.send(request);
  await expectOffloaded(host.sealBackend, request.effectId + '.attempt');
  expect(await register().endpoint.lookup(request.effectId)).toMatchObject({ applied: 1, result: 'applied' });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('reads a large signed negative receipt through the backend-backed merge request target', async () => {
  const options = { ...vault(), ...gitOptions(), fetch: vi.fn() };
  const { signingKey, sealBackend: backend, artifactDomain, artifactStore } = options;
  const effectId = digest('receipt');
  const receipt = { effectId, requestDigest: digest('request'), applied: 0, result: 'stale', verifiedOutput: { data: large } };
  // Normal MR attempts store only a branch, digest and fence. Seed a large signed receipt for lookup.
  await new Seals(undefined, signingKey, { backend, artifactStore, artifactDomain }).putAsync(effectId + '.negative', receipt);
  await expectOffloaded(backend, effectId + '.negative');
  expect(await gitlabMergeRequestTarget(options).lookup(effectId)).toEqual(receipt);
  await expect(gitlabMergeRequestTarget({ ...options, artifactDomain: 'another' }).lookup(effectId))
    .rejects.toThrow('ARTIFACT_DOMAIN_MISMATCH');
  expect(options.fetch).not.toHaveBeenCalled();
});

it('reads a large binary artifact for a merge request without embedding it in the attempt', async () => {
  const options = { ...vault(), ...gitOptions() };
  const bytes = Buffer.alloc(large.length, 0);
  const ref = options.artifactStore.put(bytes, options.artifactDomain);
  const posts: string[] = [];
  let content: string | undefined;
  const target = gitlabMergeRequestTarget({ ...options, async fetch(url, init) {
    const path = new URL(String(url)).pathname;
    if (init?.method === 'POST') {
      posts.push(path);
      if (path.endsWith('/commits')) content = JSON.parse(String(init.body)).actions[0].content;
      return Response.json({}, { status: 201 });
    }
    if (path.endsWith('/branches/main')) return Response.json({ commit: { id: live.version } });
    if (path.endsWith('/merge_requests')) return Response.json([]);
    return new Response(null, { status: 404 });
  } });
  const baseline = await target.read();
  const input = { base: live.version, files: {}, binaryFiles: { 'projects/sample.bin': {
    mode: '100644', encoding: 'artifact', artifactId: ref.sha256, sha256: ref.sha256, size: ref.bytes,
  } } };
  const request = dispatch(scoped, baseline, plan(scoped, input, baseline));
  await target.send(request);
  expect(posts).toEqual(['/api/v4/projects/1/repository/commits', '/api/v4/projects/1/merge_requests']);
  expect(content === bytes.toString('base64')).toBe(true);
  expect((await options.sealBackend.get(request.effectId + '.attempt'))!.body.length).toBeLessThan(512);
});

it('refuses unlocked sends and votes when shared locking is required', async () => {
  const options = vault();
  delete options.sealBackend.withLock;
  const work = vi.fn();
  const seals = new Seals(undefined, options.signingKey, { backend: options.sealBackend, requireBackendLock: true });
  await expect(seals.voting('D-1234ABCD', work)).rejects.toThrow('LOCK_REQUIRED');
  const target = sealedTarget({ ...options, policy: scoped }, { read: work, prepare: work, reconcile: work });
  const request = dispatch(scoped, live, plan(scoped, candidate, live));
  await expect(target.send(request)).rejects.toThrow('LOCK_REQUIRED');
  await expect(gitlabMergeRequestTarget({ ...options, ...gitOptions(), fetch: work }).send(request))
    .rejects.toThrow('LOCK_REQUIRED');
  expect(work).not.toHaveBeenCalled();
  await new Seals(undefined, options.signingKey, { backend: options.sealBackend }).voting('D-1234ABCD', work);
  expect(work).toHaveBeenCalledOnce();
});

it.each(['read', 'prepare', 'fence', 'attempt', 'check'])('stops the locked send when the lease is lost during %s', async stage => {
  const controller = new AbortController();
  const { signal } = controller;
  const lease = { signal, assertHeld: () => signal.throwIfAborted() };
  const options = vault(lease);
  const { sealBackend } = options;
  const lose = (point: string) => { if (stage === point) controller.abort(Error('SCOPE_LEASE_LOST')); };
  const { putOnce, putFence } = sealBackend;
  sealBackend.putFence = async (...args) => { await putFence(...args); lose('fence'); };
  sealBackend.putOnce = async (...args) => { await putOnce(...args); lose('attempt'); };
  const write = vi.fn();
  const execute = vi.fn(async (check: () => Promise<void>) => { lose('check'); await check(); write(); });
  const proposal = plan(scoped, candidate, live);
  const prepare = vi.fn(async () => { lose('prepare'); return { plan: proposal, record: {}, execute }; });
  const target = sealedTarget({ ...options, policy: scoped }, {
    read: async () => { lose('read'); return live; }, prepare, reconcile: async () => undefined,
  });
  const request = dispatch(scoped, live, proposal);
  await expect(target.send(request)).rejects.toThrow('SCOPE_LEASE_LOST');
  expect(prepare).toHaveBeenCalledTimes(stage === 'read' ? 0 : 1);
  expect(await sealBackend.has!(request.effectId + '.attempt')).toBe(stage === 'attempt' || stage === 'check');
  expect(execute).toHaveBeenCalledTimes(stage === 'check' ? 1 : 0);
  expect(write).not.toHaveBeenCalled();
});

function leaseStore(renew: () => Promise<number>) {
  const release = vi.fn(async () => ({ affectedRows: 1 }));
  const query = async (sql: string) => sql.includes('UTC_TIMESTAMP') ? [{ ts: '2026-12-22 01:00:00.000' }] : [];
  const tx = { query, async execute(sql: string) {
    return { affectedRows: sql.startsWith('UPDATE') ? await renew() : 1 };
  } };
  const client = { query, execute: release, transaction: (run: (db: typeof tx) => Promise<unknown>) => run(tx) };
  return { store: new MysqlSealStore(client as unknown as MysqlClient), release };
}

it.each(['zero rows', 'disconnect', 'local expiry'])('aborts the scope lease on %s and prevents late revival', async mode => {
  vi.useFakeTimers();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const pending = Promise.withResolvers<number>();
  const renew = vi.fn(async () => {
    if (mode === 'disconnect') throw Error('UNAVAILABLE');
    return mode === 'zero rows' ? 0 : pending.promise;
  });
  const { store, release } = leaseStore(renew);
  try {
    const seals = new Seals(undefined, randomUUID(), { backend: store, requireBackendLock: true });
    const lease = await seals.voting('D-1234ABCD', async current => {
      expect(current!.signal.aborted).toBe(false);
      current!.assertHeld();
      try {
        await vi.advanceTimersByTimeAsync(mode === 'local expiry' ? 29_000 : 10_000);
        expect(renew).toHaveBeenCalledOnce();
        expect(current!.signal.aborted).toBe(true);
        expect(current!.signal.reason.message).toBe('SCOPE_LEASE_LOST');
        expect(current!.assertHeld).toThrow('SCOPE_LEASE_LOST');
        return current!;
      } finally { pending.resolve(1); }
    });
    expect(lease.assertHeld).toThrow('SCOPE_LEASE_LOST');
    expect(release).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith('SCOPE_LEASE_LOST');
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('extends the local deadline only after a successful renewal and releases the token', async () => {
  vi.useFakeTimers();
  const renew = vi.fn(async () => 1);
  const { store, release } = leaseStore(renew);
  try {
    await store.withLock('scope', async lease => {
      await vi.advanceTimersByTimeAsync(31_000);
      lease!.assertHeld();
      expect(lease!.signal.aborted).toBe(false);
    });
    expect(renew).toHaveBeenCalledTimes(3);
    expect(release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('preserves the callback result or failure when the token cannot be released', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { store, release } = leaseStore(async () => 1);
  release.mockRejectedValue(Error('disconnect'));
  await expect(store.withLock('one', async () => 42)).resolves.toBe(42);
  const failure = Error('SEND_UNCERTAIN');
  await expect(store.withLock('two', async () => { throw failure; })).rejects.toBe(failure);
  expect(warn.mock.calls).toEqual([['SCOPE_LEASE_RELEASE_FAILED'], ['SCOPE_LEASE_RELEASE_FAILED']]);
});

it('settles unknown changes only in write mode and never substitutes reconciliation for a missing lookup', async () => {
  const id = 'D-1234ABCD', effectId = digest(id);
  const service = { status: () => ({ execution: 'unknown', delivery: 'blocked' }), change: () => ({ effectId }),
    reconcile: vi.fn(), lookupOnly: vi.fn() } as unknown as ExecutorService;
  await reconcile(service, id, { readOnly: false });
  expect(service.reconcile).toHaveBeenCalledExactlyOnceWith(effectId);
  expect(service.lookupOnly).not.toHaveBeenCalled();
  await reconcile(service, id, { readOnly: true });
  expect(service.lookupOnly).toHaveBeenCalledExactlyOnceWith(effectId);
  await expect(reconcile({ ...service, lookupOnly: undefined }, id, { readOnly: true }))
    .rejects.toThrow('READ_ONLY_LOOKUP_UNAVAILABLE');
  expect(service.reconcile).toHaveBeenCalledOnce();
});

function remoteHost(repo?: string, remoteUrl?: string) {
  vi.stubEnv('DETENT_EXECUTOR_URL', 'https://executor.example');
  vi.stubEnv('DETENT_EXECUTOR_TOKEN', randomUUID());
  vi.stubEnv('DETENT_CARD_KEY', randomUUID());
  vi.stubEnv('DETENT_GIT_REPO', repo);
  vi.stubEnv('DETENT_GIT_REMOTE', remoteUrl);
  vi.stubEnv('DETENT_GIT_REF', undefined);
  return execution(vi.fn())!;
}

it('loads only the executor revision, preserves it on failure and clears it on deactivation', async () => {
  const { repo, commit } = repository();
  const revision = commit({ 'rootOwners.json': '["owner-one"]' });
  const head = commit({ 'rootOwners.json': '["owner-two"]' });
  const remote = remoteHost(scratch(), pathToFileURL(repo).href);
  const info = (sha: string) => Response.json({ ok: true, value: { revision: sha, projectIds: [], rootOwners: [] } });
  const missing = 'f'.repeat(40);
  const rpc = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(info(revision)).mockResolvedValueOnce(info(missing))
    .mockRejectedValueOnce(Error('disconnected')).mockResolvedValueOnce(info(head))
    .mockResolvedValueOnce(Response.json({ ok: true, value: null }));
  expect(remote.currentHub()).toBeUndefined();
  expect(await remote.refreshHubRevision()).toEqual({ ok: true, revision });
  const active = remote.currentHub();
  expect(active).toMatchObject({ revision, rootOwners: ['owner-one'] });
  expect(await remote.refreshHubRevision()).toMatchObject({ ok: false, revision: missing });
  expect(remote.currentHub()).toBe(active);
  expect(await remote.refreshHubRevision()).toMatchObject({ ok: false });
  expect(remote.currentHub()).toBe(active);
  expect(await remote.refreshHubRevision()).toEqual({ ok: true, revision: head });
  expect(remote.currentHub()?.rootOwners).toEqual(['owner-two']);
  expect(await remote.refreshHubRevision()).toEqual({ ok: false, reason: 'MISSING_EXECUTOR_HUB_REVISION' });
  expect(remote.currentHub()).toBeUndefined();
  expect(rpc.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).method)).toEqual(Array(5).fill('hubInfo'));
});

it('permits a remote executor without a hub mirror', async () => {
  const rpc = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('unexpected RPC'));
  const remote = remoteHost();
  expect(await remote.refreshHubRevision()).toEqual({ ok: true, reason: 'NO_HUB_REPO' });
  expect(remote.currentHub()).toBeUndefined();
  expect(rpc).not.toHaveBeenCalled();
});

it('rejects explicit TLS verification opt-out only in production', () => {
  const env = { DETENT_CONTROL_MYSQL_HOST: 'db.example', DETENT_CONTROL_MYSQL_DATABASE: 'control',
    DETENT_CONTROL_MYSQL_USER: 'worker', DETENT_CONTROL_MYSQL_PASSWORD: randomUUID(),
    DETENT_CONTROL_MYSQL_SSL_REJECT_UNAUTHORIZED: 'false' };
  expect(() => resolveMysqlConfig('control', { ...env, DETENT_STORAGE_PROFILE: 'production' }))
    .toThrow('INVALID_STORAGE_CONFIG');
  expect(resolveMysqlConfig('control', { ...env, DETENT_STORAGE_PROFILE: 'development' }).ssl.rejectUnauthorized).toBe(false);
});

it('holds the domain lock around migration discovery, DDL and recording on the same executor', async () => {
  const events: string[] = [];
  const tx = {
    async query(sql: string) { events.push(sql); return [{ migration_id: Buffer.from('001_old') }]; },
    async execute(sql: string) { events.push(sql); },
  };
  const checkout = vi.fn().mockRejectedValue(Error('SECOND_CHECKOUT'));
  const client = {
    query: checkout, execute: checkout,
    async withAdvisoryLock(name: string, work: (executor: MysqlExecutor) => Promise<string[]>) {
      events.push(name);
      try { return await work(tx as unknown as MysqlExecutor); }
      finally { events.push('released'); }
    },
  } as unknown as MysqlClient;
  const ddl = 'CREATE TABLE sample (id INT PRIMARY KEY)';
  expect(await applyMigrations(client, 'relay', [
    { id: '001_old', statements: ['ALREADY_APPLIED'] }, { id: '002_new', statements: [ddl] },
  ])).toEqual(['002_new']);
  expect(checkout).not.toHaveBeenCalled();
  expect(events).toEqual(['detent:migrate:relay', expect.stringContaining('CREATE TABLE IF NOT EXISTS detent_schema_migrations'),
    expect.stringContaining('SELECT migration_id FROM detent_schema_migrations'), ddl,
    expect.stringContaining('INSERT INTO detent_schema_migrations'), 'released']);
});
