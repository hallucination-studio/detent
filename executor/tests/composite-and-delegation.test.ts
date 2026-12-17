import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Attempt, Grant, Receipt } from '../../clearinghouse/src/index.ts';
import { assemble } from '../../gitlab/src/index.ts';
import { Executor, Seals, renderApprovalCard, synthesizeHubProjectRegistrations, jumpserverV4Target,
  evaluateCapabilityCheck, tightenApprovalPolicy, loadHubRepository, gitlabOpsTarget, createExecutorServer, createExecutorClient,
  type HubProjectSpec, type Policy, type Registration } from '../index.ts';
import { probeTarget } from '../connectors/http.ts';
import { allowsPath } from '../connectors/git.ts';
import { digest } from '../seal.ts';
import { repository } from './hub-fixture.ts';
import { using } from './fixture.ts';
import { scratch, trialLedger } from './delivery-fixture.ts';

const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40), M = 'd'.repeat(40);
const room = { channel: 'gitlab', projectId: 2, topic: 'issue/3', threadScope: 'timeline',
  permissionDomain: 'ops', speakerId: '9', audience: 'confidential', internal: false } as const;
const host = { domain: 'ops', hubProjectId: 1, gitlabBaseUrl: 'https://git.example', gitlabReadKey: 'GL_READ',
  gitlabWriteKey: 'GL_WRITE', jumpserverBaseUrl: 'https://jms.example', jumpserverReadKey: 'JMS_READ', jumpserverWriteKey: 'JMS_WRITE' };
const spec: HubProjectSpec = { id: 'svc', appProjectId: 2, helmProjectId: 3, ansibleProjectId: 4,
  owners: { project: ['4', 'gitlab:5'], environments: { prod: { owners: ['gitlab:4', 'gitlab:5'] } } },
  promotion: { sourceBranch: 'dev', targetBranch: 'main', autoMerge: true },
  jumpserver: { environments: { prod: { assets: ['node'], jobTemplateId: 'site', command: 'hostname' } } },
  probes: { prod: { source: 'health', path: '/ok', expectedFields: { ready: true } } } };
const source = { name: 'health', level: 'confidential' as const, baseUrl: 'https://metrics.example', paths: ['/ok'],
  maxStalenessSeconds: 30 };
const registrations = synthesizeHubProjectRegistrations({ hubProjects: [spec], sources: { http: [source] } }, host);
const policy = (op: string) => registrations.find(r => r.policy.operation === 'svc.' + op)!.policy;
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
  vi.spyOn(globalThis, 'fetch').mockImplementation(send);
  const key = crypto.randomUUID(), dir = scratch(), stateDir = scratch();
  const regs = ['helm.merge', 'jms.prod.update', 'probe.prod'].map(op => {
    const p = policy(op);
    const options = { policy: p, stateDir: stateDir + '/' + op, signingKey: key, fetch: send,
      baseUrl: 'https://api.example', readToken: 'read-value', writeToken: 'write-value' };
    return { policy: p, origin: options.baseUrl, endpoint: op === 'helm.merge' ? gitlabOpsTarget(options) :
      op === 'probe.prod' ? probeTarget(options, source) : jumpserverV4Target(options) };
  });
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
  expect(c).toMatchObject({ level: 'confidential', units: 3, resourceKeys: ['gitlab-branch:3:main', 'jms-asset:node'] });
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
  const repo = repository(), file = 'capabilities/git/team/checks/freeze.mjs';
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
  if (p.action.kind !== 'gitlab_ops') throw Error('UNEXPECTED_OPERATION');
  const action = { ...p.action, requiredJobs: ['unit'], allowedPaths: ['src/**'] };
  let oldPath = 'outside/a', job = 'other';
  const target = gitlabOpsTarget({ policy: { ...p, action }, stateDir: scratch(), signingKey: crypto.randomUUID(),
    baseUrl: 'https://git.example', readToken: 'reader', writeToken: 'writer', mrIid: 7,
    fetch: async url => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/merge_requests/7')) return Response.json({ source_branch: 'dev', target_branch: 'main',
        sha: A, state: 'opened', has_conflicts: false, head_pipeline: { id: 12, status: 'success', sha: A } });
      if (path.endsWith('/dev')) return Response.json({ commit: { id: A } });
      if (path.endsWith('/main')) return Response.json({ commit: { id: B } });
      if (path.endsWith('/changes')) return Response.json({ overflow: false, sha: A,
        changes: [{ old_path: oldPath, new_path: 'src/new' }] });
      if (path.endsWith('/jobs')) return Response.json([{ name: job, status: 'success' }]);
      throw Error('UNEXPECTED_READ');
    } });
  await expect(target.read()).rejects.toThrow('OUT_OF_SCOPE');
  oldPath = 'src/old';
  expect((await target.read()).state).toMatchObject({ allRequiredJobsGreen: false });
  job = 'unit';
  expect((await target.read()).state).toMatchObject({ allRequiredJobsGreen: true });
});

it('loads the supplied project template and honors edited channels and full-tree grants', () => {
  const repo = repository();
  const raw = readFileSync('colleague/skills/hub-onboarding/templates/project.yaml', 'utf8');
  const sha = repo.commit({ 'projects/example.yaml': raw });
  const hub = loadHubRepository(repo.repo, sha);
  const list = synthesizeHubProjectRegistrations(hub, host);
  expect(list.find(r => r.policy.operation === 'example.jms.pre.update')?.policy.action)
    .toMatchObject({ channel: 'job_center', inspectChannel: 'shell', mode: 'playbook_job' });
  const edited = repo.commit({ 'projects/example.yaml': raw.replace('updateChannel: job_center', 'updateChannel: shell')
    .replace('defaultInspectChannel: shell', 'defaultInspectChannel: job_center') });
  const changed = synthesizeHubProjectRegistrations(loadHubRepository(repo.repo, edited), host);
  expect(changed.find(r => r.policy.operation === 'example.jms.dev.update')?.policy.action)
    .toMatchObject({ channel: 'shell', mode: 'shell_command', inspectChannel: 'job_center' });
  for (const star of ['*', '**']) {
    expect(allowsPath([star], '.gitlab-ci.yml')).toBe(true);
    expect(allowsPath([star], 'a/.git/config')).toBe(false);
  }
});
