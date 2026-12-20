import { expect, it, vi } from 'vitest';
import type { Attempt, Grant, Receipt } from '../../clearinghouse/src/index.ts';
import { assemble } from '../../gitlab/src/index.ts';
import { Executor, Seals, renderApprovalCard, synthesizeHubRegistrations, EphemeralSecretStore,
  evaluateCapabilityCheck, tightenApprovalPolicy, loadHubRepository, resolveConnection, createExecutorServer, createExecutorClient,
  type Policy, type Registration } from '../index.ts';
import { allowsPath } from '../connectors/git.ts';
import { digest } from '../seal.ts';
import { repository } from './hub-fixture.ts';
import { using } from './fixture.ts';
import { scratch, trialLedger } from './delivery-fixture.ts';

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), M = 'd'.repeat(40);
const room = { channel: 'gitlab', projectId: 2, topic: 'issue/3', threadScope: 'timeline',
  permissionDomain: 'ops', speakerId: '9', audience: 'confidential', internal: false } as const;
const host = { domain: 'ops', callerProjects: ['1'], defaultIdentityPrefix: 'gitlab:' };
const resource = (id: string, allowedOperations: string[], resourceKeys: string[]) =>
  ({ binding: 'svc', type: 'app', identity: { id }, allowedOperations, resourceKeys });
const spec = { id: 'svc', repositories: { app: { projectId: 2 }, config: { projectId: 3 }, infra: { projectId: 4 } },
  owners: { project: ['4', 'gitlab:5'], environments: { prod: { owners: ['gitlab:4', 'gitlab:5'] } } },
  promotion: { sourceBranch: 'dev', targetBranch: 'main', autoMerge: true, mergeOperation: 'svc.app.promote' },
  resources: { app: { ...resource('app', ['promote', 'append_commit'], ['branch:2:main']), autoApprove: true },
    config: resource('config', ['merge'], ['branch:3:main']) },
  environments: { prod: { level: 'confidential', resources: { nodes: resource('node', ['update'], ['node:node']),
    health: resource('health', ['probe'], []) } } } };
const base = { version: 1, binding: 'svc', resourceType: 'app', carrier: 'http', effect: 'write' };
const merge = { ...base, id: 'merge', module: 'merge.mjs', input: { mrIid: 'integer', expectedSourceSha: 'git-commit' },
  reads: [{ id: 'mr', operation: 'mr', path: '/merge_requests/{input.mrIid}' },
    { id: 'head', operation: 'head', path: '/branches/main' }],
  plan: { state: { base: { $read: 'head/commit/id' } }, version: { $read: 'mr/sha' },
    check: { $eq: [{ $read: 'mr/sha' }, { $input: 'expectedSourceSha' }] } },
  render: { method: 'PUT', path: '/merge_requests/{input.mrIid}/merge', json: { sha: { $input: 'expectedSourceSha' } } },
  reconcile: { reads: [{ id: 'mr', operation: 'mr', path: '/merge_requests/{input.mrIid}' },
    { id: 'commit', operation: 'commit', path: '/commits/{read.mr.merge_commit_sha}' }], hook: 'reconcile' } };
const update = { ...base, id: 'update', render: { method: 'POST', path: '/job-executions/',
  json: { target: { $resource: 'id' } }, saveTask: { idPath: '/task_id' } },
  reconcile: { reads: [{ id: 'job', operation: 'detail', path: '/task-detail/{task.taskId}/' }],
    phasePath: '/status', map: { success: 'applied' } } };
const templates = {
  'projects/svc.yaml': JSON.stringify(spec), 'adapters/test/merge.yml': JSON.stringify(merge),
  'adapters/test/merge.mjs': "export function reconcile({state, reads:{mr,commit}}) { " +
    "if (mr.state !== 'merged' || commit.id !== mr.merge_commit_sha) return {state:'unknown'}; " +
    "const parent = commit.parent_ids[0]; return {state:'applied', ...(parent === state.base ? {} : " +
    "{detail:'CONCURRENT_TARGET_ADVANCE:' + parent})}; }",
  'adapters/test/update.yaml': JSON.stringify(update),
  'adapters/test/probe.yaml': JSON.stringify({ ...base, id: 'probe', effect: 'probe',
    reads: [{ id: 'health', operation: 'health', path: '/ok' }], freshness: { maxStalenessSeconds: 30 },
    verify: { $eq: [{ $observed: 'ready' }, true] } }),
  'adapters/test/promote.yml': JSON.stringify({ ...base, id: 'promote', input: { mrIid: 'integer' },
    render: { method: 'POST', path: '/promote' } }),
  'adapters/test/append.yml': JSON.stringify({ ...base, id: 'append_commit', input: { files: 'file-map' },
    render: { method: 'POST', path: '/append' } }),
};
function registrations(send?: typeof fetch, extra = {}) {
  const repo = repository();
  const hub = loadHubRepository(repo.repo, repo.commit({ ...templates, ...extra }));
  const read = (id: string, pathTemplate: string) => ({ id, resourceType: 'app', pathTemplate, method: 'GET' as const, effect: 'read' as const });
  const write = (id: string, pathTemplate: string, method: 'POST' | 'PUT' = 'POST') =>
    ({ ...read(id, pathTemplate), method, effect: 'write' as const });
  const connection = resolveConnection({ binding: 'svc', carrier: 'http', origin: 'https://api.example',
    read: { kind: 'bearer', tokenEnv: 'READ' }, write: { kind: 'bearer', tokenEnv: 'WRITE' }, operations: [
      read('mr', '/merge_requests/{input.mrIid}'), read('head', '/branches/main'), read('commit', '/commits/{read.mr.merge_commit_sha}'),
      read('detail', '/task-detail/{task.taskId}/'), read('health', '/ok'), read('changes', '/changes'), read('jobs', '/jobs'),
      write('merge', '/merge_requests/{input.mrIid}/merge', 'PUT'), write('update', '/job-executions/'),
      write('promote', '/promote'), write('append_commit', '/append'),
    ] }, { READ: 'reader-key', WRITE: 'writer-key' }, { fetch: send });
  return synthesizeHubRegistrations(hub, { ...host, connections: new Map([['svc', connection]]),
    signingKey: crypto.randomUUID(), stateDir: scratch(), secrets: new EphemeralSecretStore() }).registrations;
}
const policy = (op: string) => registrations().find(r => r.policy.operation === 'svc.' + op)!.policy;
const stop = { assertNotHeld: async () => 0 };

function accounting() {
  const { ledger, grants } = trialLedger();
  const attempts = new Map<string, Attempt>(), receipts = new Map<string, Receipt>();
  ledger.getAttempt = async id => attempts.get(id);
  ledger.activeAttempt = async id => [...attempts.values()].find(a => a.effectId === id);
  ledger.reserveAndAcquireEpoch = vi.fn(async () => 11);
  ledger.prepareAttempt = vi.fn(async a => {
    if (attempts.has(a.attemptId)) throw Error('DUPLICATE_ATTEMPT');
    attempts.set(a.attemptId, { ...a, totalCount: a.totalCount!, state: 'PREPARED', appliedCount: 0 });
  });
  ledger.markMayHaveApplied = async id => {
    const a = attempts.get(id)!;
    if (a.state !== 'PREPARED') throw Error('BAD_MARKER');
    a.state = 'MAY_HAVE_APPLIED';
  };
  ledger.latestReceipt = async id => receipts.get(id);
  ledger.settleAttempt = async s => {
    const a = attempts.get(s.attemptId)!;
    a.state = s.outcome;
    const receipt = { ...a, ...s, seq: receipts.size + 1, signature: digest(s), changeDigest: grants[0].changeDigest,
      authorizedTargetsDigest: grants[0].authorizedTargetsDigest };
    receipts.set(a.attemptId, receipt);
    return receipt;
  };
  ledger.currentPolicyEpoch = async () => ({ policyEpoch: 7, policyDigest: null });
  return { ledger, grants, attempts };
}

function fixture(advance = false) {
  const { ledger, grants, attempts } = accounting();
  let merged = false, complete = false, fresh = true;
  const writes: string[] = [];
  const send: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    const json = Response.json;
    if (init?.method !== 'GET') {
      writes.push(path);
      if (path.endsWith('/merge')) { merged = true; return json({}); }
      if (path.endsWith('/job-executions/')) return json({ task_id: 'task42' });
      throw Error('UNEXPECTED_WRITE');
    }
    if (path.endsWith('/merge_requests/7')) return json({ source_branch: 'dev', target_branch: 'main',
      sha: A, state: merged ? 'merged' : 'opened', has_conflicts: false, merge_commit_sha: merged ? M : null });
    if (path.endsWith('/branches/dev')) return json({ commit: { id: A } });
    if (path.endsWith('/branches/main')) return json({ commit: { id: merged ? M : B } });
    if (path.endsWith('/pipelines')) return json([{ id: 10, status: 'success', sha: A }]);
    if (path.endsWith('/jobs')) return json([{ status: 'success' }]);
    if (path.endsWith('/commits/' + M)) return json({ id: M, parent_ids: [advance ? C : B, A] });
    if (path.endsWith('/job-executions/task42/')) return json({ id: 'task42' });
    if (path.endsWith('/task-detail/task42/')) {
      if (!complete) throw Error('DROPPED');
      return json({ status: 'success' });
    }
    if (path === '/ok') return json({ timestamp: Date.now() - (fresh ? 0 : 90000), ready: true });
    throw Error('UNEXPECTED_READ');
  };
  const key = crypto.randomUUID(), dir = scratch();
  const regs = registrations(send).filter(r => !r.policy.delegatedAutoApprove);
  const restart = () => new Executor(new Seals(dir, key), ledger, stop, regs, async () => 'gitlab:4');
  const input = { businessKey: 'one', steps: regs.map(({ policy }, i) =>
    ({ operation: policy.operation, candidate: i === 0 ? { mrIid: 7, expectedSourceSha: A } : {} })) };
  return { restart, input, ledger, grants, attempts, writes, key, finish: () => { complete = true; },
    freshness: (value: boolean) => { fresh = value; } };
}

it('binds one signed card and resumes after lost task detail without repeating either native write', async () => {
  const f = fixture(), e = f.restart();
  const c = await e.prepare(room, 'composite', f.input);
  expect(c.id).toMatch(/^D-[A-F0-9]{8}$/);
  expect(c).toMatchObject({ level: 'confidential', units: 3, resourceKeys: ['branch:3:main', 'node:node'] });
  const card = assemble(renderApprovalCard(c, true, f.key));
  for (const item of ['Step 1', 'Step 2', 'Step 3', '同意 ' + c.id]) expect(card).toContain(item);
  e.bind(c.id, room, 'thread', 5);
  const grantId = await e.authorize(c.id, 'note');
  expect(f.grants).toHaveLength(1);
  expect(f.grants[0]).toMatchObject({ grantId, grantedBudget: 3, resourceKeys: c.resourceKeys, policyEpoch: 7, approvalNoteRef: expect.any(String),
    steps: [{ stepOrdinal: 0 }, { stepOrdinal: 1, dependsOnStepOrdinal: 0 }, { stepOrdinal: 2, dependsOnStepOrdinal: 1 }] });
  expect(await e.commit(c.id, grantId)).toMatchObject({ execution: 'unknown' });
  expect(f.writes).toHaveLength(2);
  expect(f.attempts.get(c.id + ':step:0')?.state).toBe('CONFIRMED');
  expect(f.attempts.get(c.id + ':step:1')?.state).toBe('MAY_HAVE_APPLIED');
  f.finish();
  f.freshness(false);
  expect((await f.restart().lookupOnly(c.steps![1].effectId)).execution).toBe('unknown');
  expect(f.ledger.prepareAttempt).toHaveBeenCalledTimes(2);
  expect(await f.restart().reconcile(c.steps![1].effectId)).toMatchObject({ execution: 'unknown' });
  f.freshness(true);
  expect(await f.restart().reconcile(c.effectId)).toMatchObject({ execution: 'confirmed', delivery: 'done' });
  expect((await f.restart().commit(c.id, grantId)).delivery).toBe('done');
  expect(f.ledger.reserveAndAcquireEpoch).toHaveBeenCalledOnce();
  expect(f.ledger.prepareAttempt).toHaveBeenCalledTimes(3);
  expect(f.writes).toHaveLength(2);
});

it('stops at the unexpected first parent across restarts', async () => {
  const f = fixture(true), e = f.restart();
  const c = await e.prepareComposite(room, f.input);
  e.bind(c.id, room, 'thread', 1);
  const grant = await e.authorize(c.id, 'note');
  for (const r of [await e.commit(c.id, grant), await f.restart().reconcile(c.effectId), await e.status(c.id)])
    expect(r).toMatchObject({ delivery: 'blocked', receipt: { evidenceSummary: 'CONCURRENT_TARGET_ADVANCE:' + C } });
  expect(f.writes).toHaveLength(1);
});

function single(p: Policy, options?: ConstructorParameters<typeof Executor>[5]) {
  const { ledger, grants } = trialLedger();
  let requestDigest = '';
  const reg: Registration = { policy: p, origin: 'https://git.example', endpoint: {
    plan: async input => ({ payload: { candidate: input, delegateReady: true }, units: 1, impact: p.operation }),
    read: async () => ({ contract: 'detent-cas-v1', version: A, stop: '停止', stopVerified: true,
      state: { sourceSha: A, sourceBranch: 'dev', targetBranch: 'main', opened: true, conflictFree: true,
        allRequiredJobsGreen: true, mrIid: 7 } }),
    async send(r) { requestDigest = digest(r); }, async healthy() { return true; },
    async lookup(effectId) { return { effectId, requestDigest, result: 'applied', applied: 1 }; },
  } };
  const e = new Executor(new Seals(scratch(), crypto.randomUUID()), ledger, stop, [reg],
    async (_, __, s) => 'gitlab:' + s.split('/')[0], options);
  return { grants, e };
}

it('round-trips direct and confidential bindings and distinct votes over the executor RPC', async () => {
  const p = { ...policy('app.promote'), minApprovers: 2 };
  const { e, grants } = single(p);
  const key = crypto.randomUUID();
  const server = using(await createExecutorServer(e, key));
  const client = createExecutorClient(server.url, key);
  for (const location of [undefined, { projectId: 1, topic: { kind: 'issue' as const, iid: 16 } }]) {
    const c = await client.prepare(room, p.operation, { mrIid: 7 });
    await client.bind(c.id, room, 'thread', 8, location);
    expect((await client.thread(c.id)).approvalLocation).toEqual(location);
    expect(await client.authorizeVote(c.id, '4/a')).toMatchObject({ ready: false, approvedCount: 1 });
    expect(await client.votes(c.id)).toHaveLength(1);
    expect(await client.authorizeVote(c.id, '5/b')).toMatchObject({ ready: true, approvedCount: 2 });
  }
  expect(grants).toHaveLength(2);
});

it('refuses a new freeze after a policy vote and before sending', async () => {
  const p = policy('app.promote');
  let minApprovers = 1;
  const { e } = single(p, { policyEvaluator: async () => ({ allowed: true, minApprovers, eligibleApprovers: p.approvers }) });
  const c = await e.prepare(room, p.operation, { mrIid: 7 });
  const grant = await e.authorizeByPolicy(c.id, p.operation);
  minApprovers++;
  expect(await e.commit(c.id, grant)).toEqual({ execution: 'stale', delivery: 'blocked' });
});

it('uses a committed Friday check for distinct votes and rechecks before dispatch', async () => {
  const repo = repository(), file = 'policies/git/team/checks/freeze.mjs';
  const sha = repo.commit({ [file]: "export default i => new Date(i.timestampIso).getUTCDay() === 5 ? " +
    "{ verdict:'require', minDistinctApprovers:2 } : { verdict:'pass' }" });
  const [check] = loadHubRepository(repo.repo, sha).hubChecks;
  const p = policy('app.promote');
  const evaluate = vi.fn(async () => {
    const v = await evaluateCapabilityCheck(check.source, { operation: p.operation, project: p.project,
      timestampIso: '2026-03-06T14:00:00Z' });
    const result = tightenApprovalPolicy({ eligibleApprovers: p.approvers, minDistinctApprovers: 1 }, [v]);
    if (!result.allowed) return result;
    return { allowed: true as const, minApprovers: result.requirement.minDistinctApprovers,
      eligibleApprovers: result.requirement.eligibleApprovers };
  });
  const { e, grants } = single(p, { policyEvaluator: evaluate });
  const c = await e.prepare(room, p.operation, { mrIid: 7 });
  expect(c.minApprovers).toBe(2);
  e.bind(c.id, room, 'card', 2);
  await expect(e.authorizeByPolicy(c.id, 'rule')).rejects.toThrow('POLICY_NOT_DELEGATED');
  expect(await e.authorizeVote(c.id, '4/a')).toEqual({ ready: false, approvedCount: 1, requiredCount: 2 });
  await expect(e.authorizeVote(c.id, '4/b')).rejects.toThrow('DUPLICATE_APPROVER');
  expect(grants).toHaveLength(0);
  const vote = await e.authorizeVote(c.id, '5/a');
  expect(vote.ready).toBe(true);
  expect(e.votes(c.id)).toHaveLength(2);
  expect(grants[0].approverId).toBe('gitlab:4,gitlab:5');
  expect((await e.commit(c.id, grants[0].grantId)).execution).toBe('confirmed');
  expect(evaluate.mock.calls.length).toBeGreaterThanOrEqual(6);
});

it.each(['app.promote', 'app.append_commit'])('issues a single delegated grant for %s and refuses opt-out', async op => {
  for (const enabled of [false, true]) {
    const p = { ...policy(op), delegatedAutoApprove: enabled };
    const { e, grants } = single(p);
    expect(e.available({ ...room, projectId: 1 })).toHaveLength(1);
    expect(e.available({ ...room, projectId: 99 })).toHaveLength(0);
    const c = await e.prepare(room, p.operation, op === 'app.promote' ? { mrIid: 7 } : { files: { 'src/a': 'ok' } });
    if (!enabled) {
      await expect(e.authorizeByPolicy(c.id, 'rule')).rejects.toThrow('POLICY_NOT_DELEGATED');
      continue;
    }
    const id = await e.authorizeByPolicy(c.id, 'rule');
    expect(grants[0]).toMatchObject({ grantId: id, authorization: 'policy', approverId: 'policy:rule', singleUse: true } satisfies Partial<Grant>);
    await expect(e.authorizeByPolicy(c.id, 'rule')).rejects.toThrow();
    expect((await e.commit(c.id, id)).execution).toBe('confirmed');
  }
});

it('checks both sides of renamed files and the named green jobs on the trusted merge target', async () => {
  const p = policy('app.promote');
  expect(p.action.kind).toBe('adapter');
  let oldPath = 'outside/a', job = 'other';
  const checks = { ...base, id: 'promote', module: 'check.mjs', plan: { hook: 'check' },
    reads: [{ id: 'paths', operation: 'changes', path: '/changes' }, { id: 'jobs', operation: 'jobs', path: '/jobs' }] };
  const regs = registrations(async url => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/changes')) return Response.json({ overflow: false, sha: A,
      changes: [{ old_path: oldPath, new_path: 'src/new' }] });
    if (path.endsWith('/jobs')) return Response.json([{ name: job, status: 'success' }]);
    throw Error('UNEXPECTED_READ');
  }, { 'adapters/test/promote.yml': JSON.stringify(checks),
    'adapters/test/check.mjs': "export function check({reads:{paths,jobs}}) {" +
      "if (paths.overflow || paths.changes.some(c=>![c.old_path,c.new_path].every(p=>p.startsWith('src/')))) throw Error();" +
      "const green = jobs.some(j=>j.name==='unit' && j.status==='success'); return {state:{allRequiredJobsGreen:green},delegateReady:green} }" });
  const target = regs.find(r => r.policy.operation === p.operation)!.endpoint;
  await expect(target.read()).rejects.toThrow();
  oldPath = 'src/old';
  const red = await target.read();
  expect(red.state).toMatchObject({ allRequiredJobsGreen: false });
  expect(await target.plan!({}, red)).toMatchObject({ delegateReady: false });
  job = 'unit';
  expect((await target.read()).state).toMatchObject({ allRequiredJobsGreen: true });
});

it('loads edited adapter policies from a pinned project and retains full-tree path checks', () => {
  const [before] = registrations();
  expect(before.policy).toMatchObject({ delegatedAutoApprove: true, action: { binding: 'svc', adapterId: 'promote' } });
  const [after] = registrations(undefined, { 'projects/svc.yaml': JSON.stringify({ ...spec,
    resources: { ...spec.resources, app: { ...spec.resources.app, autoApprove: false } } }) });
  expect(after.policy.delegatedAutoApprove).toBe(false);
  for (const star of ['*', '**']) {
    expect(allowsPath([star], '.gitlab-ci.yml')).toBe(true);
    expect(allowsPath([star], 'a/.git/config')).toBe(false);
  }
});

it('supports composite advance/canAutoApprove, async SealBackend, and pinned-cli approval card preview', async () => {
  const { ledger, grants } = accounting();
  const store = new Map<string, { body: string; mac: string }>();
  const backend = {
    async putOnce(id: string, body: string, mac: string) {
      if (store.has(id)) throw Error('ALREADY_EXISTS');
      store.set(id, { body, mac });
    },
    async putReplace(id: string, body: string, mac: string) { store.set(id, { body, mac }); },
    async get(id: string) { return store.get(id); },
    async has(id: string) { return store.has(id); },
    async retire(id: string) { store.delete(id); },
    async putFence(scope: string, _epoch: number, body: string, mac: string) { store.set(scope + '.fence', { body, mac }); },
  };
  const key = 's'.repeat(40);
  const seals = new Seals(undefined, key, { backend });
  const digests: Record<string, string> = {};
  const sentOps: string[] = [];
  const makeReg = (op: string, auto: boolean): Registration => ({
    policy: { ...policy('app.promote'), operation: op, target: op, budgetKey: op, delegatedAutoApprove: auto, approvers: ['gitlab:4'] },
    origin: 'cli:///usr/local/bin/tool',
    endpoint: {
      read: async () => ({ contract: 'detent-cas-v1', version: A, state: {}, stop: 'rollback release', stopVerified: true }),
      plan: async input => ({ payload: { candidate: input, cliPreview: { binary: '/usr/local/bin/tool', args: ['apply', op], cwd: '/srv/app', target: 'prod' } },
        units: 1, impact: 'apply ' + op }),
      async send(r) { sentOps.push(r.operation); digests[r.effectId] = digest(r); },
      async healthy() { return true; },
      async lookup(effectId) { return { effectId, requestDigest: digests[effectId], result: 'applied', applied: 1 }; },
    },
  });
  const e = new Executor(seals, ledger, stop, [makeReg('svc.step1', true), makeReg('svc.step2', true)], async () => 'gitlab:4');
  const svc = e.asService();
  const c = await svc.prepare(room, 'composite', { steps: [{ operation: 'svc.step1', candidate: {} }, { operation: 'svc.step2', candidate: {} }] });
  const card = assemble(renderApprovalCard(c, true, key));
  expect(card).toContain('/usr/local/bin/tool');
  expect(card).toContain('apply');
  expect(card).toContain('/srv/app');
  expect(card).toContain('prod');
  expect(await svc.canAutoApprove!(c.id)).toBe(true);
  const grantId = await svc.authorizeByPolicy(c.id, 'auto-composite');
  expect(grants).toHaveLength(1);
  // Advance composite directly without pre-existing .composite seal
  const res = await svc.advance(c.id);
  expect(res).toMatchObject({ execution: 'confirmed', delivery: 'done' });
  expect(sentOps).toEqual(['svc.step1', 'svc.step2']);
  expect((await svc.commit(c.id, grantId)).execution).toBe('confirmed');
  expect(sentOps).toEqual(['svc.step1', 'svc.step2']);

  // Mixed delegation blocks composite auto-approve
  const eMixed = new Executor(new Seals(undefined, key, { backend }), ledger, stop,
    [makeReg('svc.step1', true), makeReg('svc.step2', false)], async () => 'gitlab:4');
  const cMixed = await eMixed.asService().prepare(room, 'composite',
    { steps: [{ operation: 'svc.step1', candidate: {} }, { operation: 'svc.step2', candidate: {} }] });
  expect(await eMixed.asService().canAutoApprove!(cMixed.id)).toBe(false);
});
