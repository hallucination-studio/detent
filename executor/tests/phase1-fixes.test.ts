import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { createGitSignatureRevisionVerifier } from '../../channels/approvals.ts';
import { localExecutionHost } from '../../channels/executor.ts';
import type { Attempt, Receipt } from '../../clearinghouse/src/index.ts';
import { ShrinkOnlyKillSwitch } from '../../effects/src/kill-switch.ts';
import { createExecutorClient, createExecutorServer, createObserve, Executor, parseSafeJson, Seals, verifyHubEvolution,
  type Dispatch, type Evidence, type Policy, type Target } from '../index.ts';
import { scrub } from '../exchange/http.ts';
import { proposals } from '../proposals.ts';
import { digest } from '../seal.ts';
import { scratch, trialLedger } from './delivery-fixture.ts';
import { using } from './fixture.ts';
import { repository } from './hub-fixture.ts';

const room = { channel: 'cli', permissionDomain: 'ops', projectId: 'one', speakerId: '7',
  audience: 'confidential', internal: false, topic: 'local', threadScope: 'terminal' } as const;
const version = 'a'.repeat(40);
const policy: Policy = { operation: 'patch', target: 'pool', domain: 'ops', resourceScope: 'one:pool',
  level: 'internal', project: 'one', callerProjects: ['one'], ttlSeconds: 60, budgetKey: 'batch',
  approvers: ['uid:7'], unknowns: 'health', resourceKeys: ['pool'],
  action: { kind: 'db', keys: ['a', 'b', 'c'], values: ['blue', 'green'] } };
const batch = { a: 'blue', b: 'blue', c: 'blue' };

// Exercise the executor's grant bindings and proof checks at the ledger interface.
function fixture(overrides: Partial<Policy> = {}) {
  const { ledger, grants } = trialLedger();
  const attempts = new Map<string, Attempt>(), receipts = new Map<string, Receipt>();
  const used = new Map<string, number>();
  const denied: string[] = [];
  let epoch = 0;
  ledger.getAttempt = async id => attempts.get(id);
  ledger.activeAttempt = async id => [...attempts.values()].find(a => a.effectId === id);
  ledger.latestReceipt = async id => receipts.get(id);
  ledger.reserveAndAcquireEpoch = async (r, first) => {
    const grant = grants.find(g => g.grantId === r.grantId)!;
    const key = digest([r.resourceScope, grant.authorizedTargetsDigest]);
    const total = (used.get(key) ?? 0) + r.requestedBudget;
    if (total > grant.grantedBudget) {
      denied.push('BUDGET_EXCEEDED');
      throw Error('BUDGET_EXCEEDED');
    }
    used.set(key, total);
    const fencingEpoch = ++epoch;
    if (first) attempts.set(first.attemptId, { ...r, ...first, fencingEpoch, totalCount: r.requestedBudget,
      state: 'PREPARED', appliedCount: 0 });
    return fencingEpoch;
  };
  ledger.markMayHaveApplied = async id => { attempts.get(id)!.state = 'MAY_HAVE_APPLIED'; };
  ledger.settleAttempt = async ({ verifiedOutput, ...s }) => {
    const a = attempts.get(s.attemptId)!;
    const { changeDigest, authorizedTargetsDigest } = grants.find(g => g.grantId === a.grantId)!;
    const receipt = { ...a, ...s, changeDigest, authorizedTargetsDigest, seq: receipts.size + 1, signature: digest(s) };
    receipts.set(a.attemptId, receipt);
    Object.assign(a, { state: s.outcome, appliedCount: s.appliedCount, verifiedOutput, outputDigest: s.outputDigest });
    return receipt;
  };
  ledger.revokeGrant = vi.fn(async () => {});

  const proofs = new Map<string, Evidence>();
  const send = vi.fn(async (r: Dispatch) => {
    proofs.set(r.effectId, { effectId: r.effectId, requestDigest: digest(r), result: 'applied',
      applied: Math.min(r.units, 2), ...(r.units > 2 && { detail: 'PARTIAL_HOSTS' }) });
  });
  const endpoint: Target = {
    read: async () => ({ contract: 'detent-cas-v1', version, stop: 'pause', stopVerified: true,
      state: Object.keys(batch).map(key => ({ key, version: '1', value: 'old' })) }),
    send, lookup: async id => proofs.get(id), healthy: async () => true,
  };
  const seals = new Seals(scratch(), randomUUID());
  const executor = new Executor(seals, ledger, { assertNotHeld: async () => 0 },
    [{ policy: { ...policy, ...overrides }, origin: 'fixture', endpoint }], async () => 'uid:7');
  async function run(candidate: object, operation = 'patch') {
    const c = await executor.prepare(room, operation, candidate);
    executor.bind(c.id, room, 'thread', 1);
    const grant = await executor.authorize(c.id, 'vote-' + c.id);
    return { c, grant, result: await executor.commit(c.id, grant) };
  }
  return { executor, run, seals, ledger, grants, attempts, proofs, endpoint, send, denied };
}

it('allows distinct single-use Hub grants against one live version without replaying a spent grant', async () => {
  const f = fixture();
  const first = await f.run({ a: 'blue' }), second = await f.run({ a: 'green' });
  for (const { c, grant, result } of [first, second]) {
    expect(c.expectedVersion).toBe(version);
    expect(c.authorizedTargetsDigest).toBe(digest([c.resourceScope, c.target, policy.budgetKey, c.id]));
    expect(result.execution).toBe('confirmed');
    expect((await f.executor.commit(c.id, grant)).execution).toBe('confirmed');
  }
  expect(f.grants.map(g => g.singleUse)).toEqual([true, true]);
  expect(f.send).toHaveBeenCalledTimes(2);
});

it.each([{ cumulativeBudget: true }, { callerProjects: undefined }])('retains cross-grant limits for %j', async overrides => {
  const f = fixture(overrides);
  const first = await f.run({ a: 'blue' }), second = await f.run({ a: 'green' });
  expect(first.result.execution).toBe('confirmed');
  expect(second.c.authorizedTargetsDigest).toBe(first.c.authorizedTargetsDigest);
  expect(second.result.execution).toBe('failed');
  expect(f.denied).toEqual(['BUDGET_EXCEEDED']);
  expect(f.send).toHaveBeenCalledOnce();
});

it('leaves partial evidence open until explicit closure, retains the host summary and never resends', async () => {
  const f = fixture();
  const { c, result } = await f.run(batch);
  expect(result.receipt?.outcome).toBe('PARTIAL');
  expect((await f.executor.reconcile(c.effectId)).receipt?.outcome).toBe('PARTIAL');
  expect((await f.executor.lookupOnly(c.effectId)).receipt?.outcome).toBe('PARTIAL');
  const closed = await f.executor.closePartial(c.effectId);
  expect(closed).toMatchObject({ execution: 'partial', delivery: 'blocked',
    receipt: { outcome: 'CLOSED_WITH_REMAINDER', appliedCount: 2, totalCount: 3, evidenceSummary: 'PARTIAL_HOSTS' } });
  expect(await f.executor.closePartial(c.effectId)).toEqual(closed);
  expect(f.send).toHaveBeenCalledOnce();
});

it('confirms complete fresh evidence and seals the verified output', async () => {
  const f = fixture();
  const { c } = await f.run(batch);
  const verifiedOutput = { revision: version };
  const proof = { ...f.proofs.get(c.effectId)!, applied: 3, detail: undefined, verifiedOutput };
  f.proofs.set(c.effectId, proof);
  const outputDigest = digest({ effectId: c.effectId, requestDigest: proof.requestDigest, verifiedOutput, evidenceDigest: digest(proof) });
  expect(await f.executor.closePartial(c.effectId)).toMatchObject({ execution: 'confirmed', verifiedOutput, outputDigest,
    receipt: { outcome: 'CONFIRMED', appliedCount: 3, outputDigest } });
  expect(f.seals.get(c.effectId + '.output')).toEqual({ verifiedOutput, outputDigest });
  expect(f.send).toHaveBeenCalledOnce();
});

it('fails closed on missing, regressing, mismatched and inconsistent evidence', async () => {
  const f = fixture();
  const { c } = await f.run(batch);
  const unknown = { execution: 'unknown', delivery: 'blocked' };
  const proof = f.proofs.get(c.effectId)!;
  expect(await f.executor.closePartial(digest('absent'))).toEqual(unknown);
  vi.spyOn(f.endpoint, 'lookup').mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(undefined);
  expect(await f.executor.closePartial(c.effectId)).toEqual(unknown);
  expect(await f.executor.closePartial(c.effectId)).toEqual(unknown);
  for (const patch of [{ applied: 1 }, { applied: 4 }, { result: 'rejected' as const },
    { requestDigest: digest('wrong') }, { effectId: digest('wrong') }]) {
    f.proofs.set(c.effectId, { ...proof, ...patch });
    expect(await f.executor.closePartial(c.effectId)).toEqual(unknown);
    expect(f.attempts.get(c.id)?.state).toBe('PARTIAL');
  }
  f.proofs.set(c.effectId, proof);
  f.attempts.get(c.id)!.grantId = digest('another grant');
  expect(await f.executor.closePartial(c.effectId)).toEqual(unknown);
  expect(f.send).toHaveBeenCalledOnce();
});

it('limits closePartial to authenticated executor RPC and local service, excluding Lab tools', async () => {
  const f = fixture(), token = randomUUID();
  const { c } = await f.run(batch);
  const service = f.executor.asService();
  expect(service.closePartial).toBeTypeOf('function');
  const server = using(await createExecutorServer(f.executor, token));
  const client = createExecutorClient(server.url, token);
  await expect(createExecutorClient(server.url, randomUUID()).closePartial!(c.effectId)).rejects.toThrow('FORBIDDEN');
  await expect(client.closePartial!(c.id)).rejects.toThrow('EXECUTOR_REFUSED');
  const observe = using(await createObserve({}, async () => true, await proposals(service, room, vi.fn())));
  const auth = observe.issue({ sessionId: 's', speakerId: '7', permissionDomain: 'ops', audience: room.audience,
    expiresAt: Date.now() + 60_000 });
  const response = await fetch(observe.url + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + auth.token,
    'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  const names = (await response.json()).result.tools.map((tool: { name: string }) => tool.name);
  expect(names).toContain('receipt_status');
  expect(names).not.toContain('closePartial');
  expect(names).not.toContain('close_partial');
  expect((await client.closePartial!(c.effectId)).receipt?.outcome).toBe('CLOSED_WITH_REMAINDER');
});

it('keeps unsafe integer literals exact only on opt-in and enforces the other JSON limits', () => {
  const json = '{"id":9223372036854775807,"ids":[-9007199254740993,9007199254740991,1.5]}';
  const options = { allowUnsafeIntegerAsString: true };
  expect(() => parseSafeJson(json)).toThrow('UNSAFE_INTEGER');
  expect(parseSafeJson(json, options)).toEqual({ id: '9223372036854775807', ids: ['-9007199254740993', 9007199254740991, 1.5] });
  expect(() => parseSafeJson('1e400', options)).toThrow('UNSAFE_INTEGER');
  expect(() => parseSafeJson(json, { ...options, maxNodes: 2 })).toThrow('JSON_LIMIT');
});

it('retains only pagination token fields and still redacts credentials inside their values', () => {
  const cursors = { nextToken: 'n', next_token: 'n', nextContinuationToken: 'nc', next_continuation_token: 'nc',
    continuationToken: 'c', continuation_token: 'c', pageToken: 'p', page_token: 'p', cursorToken: 'ct',
    cursor_token: 'ct', nextPageToken: 'np', next_page_token: 'np' };
  const credentials = { access_token: 'a', auth_token: 'b', id_token: 'c', refresh_token: 'd', private_token: 'e',
    api_token: 'f', password: 'g', client_secret: 'h', private_key: 'i', next_access_token: 'j' };
  expect(scrub({ ...credentials, ...cursors }, [])).toEqual(cursors);
  expect(scrub({ pageToken: 'glpat-private', nextToken: version }, [version]))
    .toEqual({ pageToken: '[redacted]', nextToken: '[redacted]' });
});

function signedRepo() {
  const { repo, git } = repository(), keys = scratch();
  const rootOwners = ['alice', 'bob'];
  const allowedSignersFile = join(keys, 'allowed_signers');
  writeFileSync(allowedSignersFile, rootOwners.map(name => {
    const path = join(keys, name);
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', path]);
    return name + '@example.invalid ' + readFileSync(path + '.pub', 'utf8').trim();
  }).join('\n') + '\n');
  git('config', 'gpg.format', 'ssh');
  const sign = (name: string, ...args: string[]) => git('-c', 'user.signingkey=' + join(keys, name), ...args);
  const verifier = createGitSignatureRevisionVerifier({ allowedSignersFile,
    keyOwnerMap: { 'alice@example.invalid': 'alice', 'bob@example.invalid': 'bob' } });
  const verify = (revision: string, botId?: string) => verifier.verify({ revision, repoPath: repo, rootOwners, botId });
  async function expectApproved(revision: string) {
    const approval = await verify(revision);
    expect(approval).toEqual({ authorId: 'alice', approverIds: ['bob'], sourceSha: revision });
    expect(verifyHubEvolution({ ...approval!, nextHub: { hubProjects: [] }, bootstrapOwners: rootOwners }))
      .toEqual({ ok: true, effectiveApprovers: ['bob'] });
    expect(await verify(revision, 'bob')).toBeUndefined();
  }
  return { repo, git, sign, verify, verifier, expectApproved };
}

it('rejects a lone Hub signature even when the author header names another root owner', async () => {
  const { git, sign, verify } = signedRepo();
  sign('alice', 'commit', '--allow-empty', '-S', '-m', 'single');
  expect(await verify(git('rev-parse', 'HEAD'))).toBeUndefined();
  sign('alice', 'commit', '--allow-empty', '--author=Bob <bob@example.invalid>', '-S', '-m', 'forged header');
  expect(await verify(git('rev-parse', 'HEAD'))).toBeUndefined();
});

it('counts the signed second parent and the independent merge signer for Hub evolution', async () => {
  const { git, sign, expectApproved } = signedRepo();
  git('checkout', '-qb', 'topic');
  sign('alice', 'commit', '--allow-empty', '-S', '-m', 'proposal');
  git('checkout', '-q', 'main');
  sign('bob', 'merge', '--no-ff', '-S', '-m', 'approved', 'topic');
  await expectApproved(git('rev-parse', 'HEAD'));
});

it('requires a direct signed tag from a distinct owner on the exact signed revision', async () => {
  const { git, sign, verify, expectApproved } = signedRepo();
  sign('alice', 'commit', '--allow-empty', '-S', '-m', 'proposal');
  const revision = git('rev-parse', 'HEAD');
  git('tag', 'lightweight');
  git('tag', '-a', '-m', 'unsigned', 'unsigned');
  sign('alice', 'tag', '-s', '-m', 'self', 'self');
  sign('bob', 'tag', '-s', '-m', 'nested', 'nested', 'self');
  expect(await verify(revision)).toBeUndefined();
  sign('bob', 'tag', '-s', '-m', 'approved', 'approved', revision);
  await expectApproved(revision);
});

function hostEnv(repo: string, connections: object[] = []) {
  for (const [key, value] of Object.entries({ DETENT_GIT_REPO: repo, DETENT_GIT_REMOTE: '', DETENT_GIT_REF: 'HEAD',
    DETENT_PERMISSION_DOMAIN: 'ops', DETENT_TARGETS: '', DETENT_CONNECTIONS: JSON.stringify(connections),
    DETENT_LEDGER_KEY: randomUUID(), DETENT_CHANGE_KEY: randomUUID(), DETENT_CARD_KEY: randomUUID(),
    DETENT_CHANGE_DIR: scratch(), DETENT_STORAGE_PROFILE: 'development', MYSQL_HOST: '127.0.0.1',
    MYSQL_DATABASE: '', DETENT_CONTROL_MYSQL_DATABASE: '', MYSQL_USER: 'test', MYSQL_PASSWORD: randomUUID(),
    DETENT_CLEARINGHOUSE_MYSQL_DATABASE: 'detent_test', DETENT_KILL_SWITCH_MYSQL_DATABASE: 'detent_test' }))
    vi.stubEnv(key, value);
}

it('fetches signed approval tags into a fresh remote Hub mirror', async () => {
  const { repo, git, sign, verifier } = signedRepo();
  sign('alice', 'commit', '--allow-empty', '-S', '-m', 'proposal');
  const revision = git('rev-parse', 'HEAD');
  sign('bob', 'tag', '-s', '-m', 'approved', 'approved', revision);
  hostEnv(scratch());
  vi.stubEnv('DETENT_GIT_REMOTE', pathToFileURL(repo).href);
  vi.stubEnv('DETENT_HUB_BOOTSTRAP_OWNERS', 'alice,bob');
  const host = using(localExecutionHost(vi.fn(), { hubRevisionVerifier: verifier })!);
  expect(await host.refreshHubRevision()).toEqual({ ok: true, revision });
  expect(host.currentHub()?.revision).toBe(revision);
});

it('passes the frozen candidate, payload and resource slots from the execution host to a Hub check', async () => {
  const { repo, commit } = repository();
  const path = '/nodes/{resource.id}';
  hostEnv(repo, [{ carrier: 'http', binding: 'api', origin: 'https://api.example',
    operations: [{ id: 'update', method: 'PATCH', effect: 'write', resourceType: 'node', pathTemplate: path }] }]);
  commit({
    'projects/one.json': JSON.stringify({ id: 'one', repositories: { app: { projectId: 99 } }, owners: { project: ['uid:7'] },
      resources: { pool: { binding: 'api', type: 'node', identity: { id: 42 }, allowedOperations: ['update'] } } }),
    'adapters/api/update.mjs': `export const meta = { version: 1, id: 'update', effect: 'write', resourceType: 'node',
      carrier: 'http', binding: 'api', input: { size: 'integer' } };
      export const plan = () => ({ delegateReady: false });
      export const render = () => [{ method: 'PATCH', path: '${path}' }];`,
    'policies/api/checks/size.mjs': `export default ({candidate, payload, resourceSlots}) =>
      candidate?.size === 5 && payload?.candidate?.size === 5 && payload?.delegateReady === false &&
      resourceSlots?.id === 42 && [candidate, payload, resourceSlots].every(Object.isFrozen)
        ? {verdict: 'pass'} : {verdict: 'refuse', reason: 'INPUT_REJECTED'}`,
  });
  vi.spyOn(ShrinkOnlyKillSwitch.prototype, 'assertNotHeld').mockResolvedValue(0);
  const host = using(localExecutionHost(vi.fn())!);
  const prepare = (size: number) => host.executor.prepare(room, 'one.pool.update', { size });
  await expect(prepare(5)).resolves.toMatchObject({ payload: { candidate: { size: 5 } } });
  await expect(prepare(6)).rejects.toThrow('INPUT_REJECTED');
});
