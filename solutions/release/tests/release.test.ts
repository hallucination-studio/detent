import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { CLEARINGHOUSE_MIGRATIONS_DIR, EffectClearinghouse } from '../../../clearinghouse/src/index.js';
import { batchSchema, digest, EFFECTS_MIGRATIONS_DIR, evaluateStandingAdmission, fingerprints,
  parseResourceOwnerContract, ProtectedEffectGateway, ShrinkOnlyKillSwitch,
  validateExactApproval } from '../../../effects/src/index.js';
import { createTestDatabase } from '../../../storage/tests/mysql-harness.js';
import { IndependentVerifier } from '../../../verification/src/index.js';
import fixture from '../../../evaluations/invariants/release-invariants.json' with { type: 'json' };
import { buildContainerReleaseBatch, CanarySloPolicy, evaluateCanaryProbe, HttpJumpServerTransport,
  isInsideFreezeWindow, JumpServerAdapter, JumpServerExecutionReceipt, probeCanary,
  RELEASE_SOLUTION_MANIFEST, ReleaseArtifactAttestation, ReleaseTargetGraph, scanSqlDiff,
  signJumpServerHeaders, triggerMechanicalRollback, type JumpServerReality, type JumpServerTransport,
  type ReleasePlan } from '../src/index.js';

const resourceScope = 'orders/prod';
const pre = { service: 'orders', env: 'pre_prod' };
const prod = { service: 'orders', env: 'prod', requires: ['pre_prod'] };
const plan: ReleasePlan = {
  issueRef: '#42', resourceScope, targets: [pre, prod], targetEnv: 'prod',
  currentSha: '1'.repeat(40), stepPercent: 5, ttlSeconds: 300, sqlDiff: [],
  attestation: { service: 'orders', gitSha: '2'.repeat(40), imageDigest: 'sha256:' + 'a'.repeat(64),
    protectedDefaultBranch: true, buildUrl: 'https://gitlab.example.org/orders/-/jobs/41',
    preProdReceiptDigest: 'b'.repeat(64) },
};
const batch = buildContainerReleaseBatch(plan);
const contract = parseResourceOwnerContract(readFileSync('trust/resource-owners/orders-release.yml', 'utf8'));
const sql = (...addedLines: string[]) => [{ path: 'migration.sql', addedLines }];
const job = '29110f6f-9690-4999-b259-cfaf63acb024';
const now = '2026-12-14T00:00:00Z';
const approvers = ['alice', 'bob'].map(id => ({ id, isBot: false, independent: true }));
const expiresAt = '2099-01-01T00:00:00Z';

it('binds the frozen build, graph, receipt and CAS to two stable effects with no grant', () => {
  expect(RELEASE_SOLUTION_MANIFEST.grantsProductionAuthority).toBe(false);
  expect(batch.items).toEqual(fixture.expected);
  expect(buildContainerReleaseBatch(structuredClone(plan))).toEqual(batch);
  const changed = buildContainerReleaseBatch({ ...plan, attestation: { ...plan.attestation,
    preProdReceiptDigest: 'c'.repeat(64) } });
  expect(fingerprints(changed).changeDigest).not.toEqual(fingerprints(batch).changeDigest);
  expect(changed.items.map(i => i.effectId)).toEqual(batch.items.map(i => i.effectId));
  expect(() => buildContainerReleaseBatch({ ...plan, targetEnv: 'dev' })).toThrow('UNKNOWN_TARGET');
  expect(() => buildContainerReleaseBatch({ ...plan, attestation: { ...plan.attestation,
    preProdReceiptDigest: undefined } })).toThrow('PRE_PROD_RECEIPT_REQUIRED');
  for (const change of [{ gitSha: 'main' }, { protectedDefaultBranch: false }, { imageDigest: 'latest' },
    { buildUrl: 'file:///etc' }, { preProdReceiptDigest: '' }])
    expect(ReleaseArtifactAttestation.safeParse({ ...plan.attestation, ...change }).success).toBe(false);
});

it('requires local pre-production reachability and sorts the global graph', () => {
  const other = { service: 'billing', env: 'pre_prod' };
  expect(ReleaseTargetGraph.parse([other, { ...pre, dependencies: [other] },
    { ...prod, env: 'shadow' }, { ...prod, requires: ['shadow'] }])).toHaveLength(4);
  expect(() => ReleaseTargetGraph.parse([{ ...pre, dependencies: [other] },
    { ...other, dependencies: [pre] }])).toThrow('TARGET_CYCLE');
  expect(() => ReleaseTargetGraph.parse([prod, { ...pre, requires: ['prod'] }])).toThrow('TARGET_CYCLE');
  expect(() => ReleaseTargetGraph.parse([other, { ...prod, requires: [], dependencies: [other] }]))
    .toThrow('PRE_PROD_UNREACHABLE');
  expect(() => ReleaseTargetGraph.parse([prod])).toThrow('MISSING_TARGET');
  expect(() => ReleaseTargetGraph.parse([pre, pre])).toThrow('DUPLICATE_TARGET');
  expect(() => ReleaseTargetGraph.parse([pre, { ...prod, dependencies: [pre] }])).toThrow('INVALID_DEPENDENCY');
  const deps = Array.from({ length: 9 }, (_, i) => ({ ...pre, service: 'svc' + i }));
  expect(() => ReleaseTargetGraph.parse([...deps, { ...pre, dependencies: deps }])).toThrow();
});

it('classifies multiline expansion and destructive DDL without treating comments or data as DDL', () => {
  expect(scanSqlDiff(sql('-- DROP TABLE t', '/* ALTER TABLE', 't DROP COLUMN n; */',
    "SELECT 'a; -- TRUNCATE t';"))).toEqual({ expandDdl: false, contractDdl: [] });
  for (const statement of ['create table t (x int)', 'CREATE UNIQUE INDEX idx ON t(x)',
    'ALTER TABLE t\n ADD /*note*/ COLUMN x int', 'ALTER TABLE t ADD COLUMN type varchar(10)'])
    expect(scanSqlDiff(sql(statement))).toEqual({ expandDdl: true, contractDdl: [] });
  const mixed = scanSqlDiff(sql('CREATE TABLE t(x int); DROP', 'TABLE old; ALTER TABLE t DROP -- note',
    'COLUMN x; TRUNCATE t; ALTER TABLE t ALTER COLUMN y TYPE text;', 'RENAME TABLE t TO u;',
    'ALTER TABLE u RENAME COLUMN a TO b;'));
  expect(mixed.expandDdl).toBe(true);
  expect(mixed.contractDdl).toEqual(['DROP TABLE', 'DROP COLUMN', 'TRUNCATE', 'ALTER TYPE', 'RENAME TABLE',
    'RENAME COLUMN'].map(op => 'migration.sql: ' + op));
});

it('observes start-inclusive end-exclusive minutes, time zones and stricter overlapping windows', () => {
  const w = { name: 'morning', timezone: 'Asia/Shanghai', cron: '0 8 * * *', durationMinutes: 10,
    allowEmergency: true };
  expect(isInsideFreezeWindow([w], '2026-12-13T23:59:59Z').frozen).toBe(false);
  expect(isInsideFreezeWindow([w], now)).toEqual({ frozen: true, windowName: 'morning', allowEmergency: true });
  expect(isInsideFreezeWindow([w], '2026-12-14T08:09:59.999+08:00').frozen).toBe(true);
  expect(isInsideFreezeWindow([w], '2026-12-14T00:10:00Z').frozen).toBe(false);
  expect(isInsideFreezeWindow([w, { ...w, allowEmergency: false }], now).allowEmergency).toBe(false);
  expect(() => isInsideFreezeWindow([{ ...w, timezone: 'Invalid/Zone' }], now)).toThrow();
});

it('holds before restoring the exact anchor and retains the hold on restore failure, without a model', async () => {
  const policy = CanarySloPolicy.parse(fixture.policy);
  expect(evaluateCanaryProbe(policy, { ready: true, errorRate: 0.01, p99Ms: 300, restarts: 0 }).action).toBe('advance');
  for (const obs of [...fixture.counterexamples, { ...fixture.counterexamples[0], errorRate: NaN }])
    expect(evaluateCanaryProbe(policy, obs)).toMatchObject({ healthy: false, action: 'mechanical_rollback',
      breachReasons: [expect.any(String)] });
  const testDb = await createTestDatabase([
    { domain: 'effects', dir: EFFECTS_MIGRATIONS_DIR },
    { domain: 'clearinghouse', dir: CLEARINGHOUSE_MIGRATIONS_DIR },
  ]);
  const killSwitch = new ShrinkOnlyKillSwitch(testDb.client, { [resourceScope]: ['degrade_readonly'] });
  try {
    const switchPointer = vi.fn(async (sha: string, epoch: number) => {
      expect(await killSwitch.protectionEpoch(resourceScope)).toBe(epoch);
      expect(sha).toBe(plan.currentSha);
    });
    const input = { resourceScope, rollbackSha: plan.currentSha, killSwitch, switchPointer };
    await triggerMechanicalRollback(input);
    expect(switchPointer).toHaveBeenCalledOnce();
    await expect(triggerMechanicalRollback({ ...input, switchPointer: () => { throw Error('CAS'); } })).rejects.toThrow('CAS');
    await expect(killSwitch.assertNotHeld(resourceScope)).rejects.toThrow('PROTECTION_HELD');
  } finally { await killSwitch.close(); await testDb.close(); }
});

function target() {
  const records = new Map<string, JumpServerReality>();
  const calls: string[] = [];
  const transport: JumpServerTransport = {
    async execute({ externalKey, context, item, gitSha, imageDigest }) {
      calls.push(externalKey);
      expect(context.fencingEpoch).toBeGreaterThan(0);
      records.set(externalKey, { externalKey, state: 'succeeded', targetDigest: digest(item),
        imageDigest, gitSha });
      if (item.family === 'pointer.switch') throw Error('LOST');
      return { job: { id: job, name: 'publish' } };
    },
    async readReality({ externalKey }) {
      return records.get(externalKey) ?? { externalKey, state: 'absent', gitSha: plan.currentSha };
    },
  };
  return { records, calls, transport };
}

it('requires separate, frozen T4 evidence with both independent roles and explicit irreversible acceptance', () => {
  const { transport } = target();
  const release = { ...plan, sqlDiff: sql('ALTER TABLE t ADD COLUMN n int; DROP TABLE old;') };
  const review = { ...fingerprints(buildContainerReleaseBatch(release)), approvers, expiresAt,
    tier: 'T4' as const, dbaId: 'alice', techLeadId: 'bob' };
  const check = (change: object) => new JumpServerAdapter(release, transport, {
    windows: [], ddlReview: { ...review, ...change },
  }).assertAdmissible(now);
  for (const change of [{ tier: 'T3-B' }, { techLeadId: 'alice' }, { approvers: [approvers[0]] },
    { ...fingerprints(batch) }, { expiresAt: now }]) expect(() => check(change)).toThrow('DDL_T4_REQUIRED');
  expect(() => check({})).toThrow('IRREVERSIBLE_ACCEPTANCE_REQUIRED');
  expect(() => check({ irreversibleAccepted: true })).not.toThrow();
  expect(() => new JumpServerAdapter({ ...plan, sqlDiff: sql('CREATE INDEX i ON t (a)') }, transport,
    { windows: [] }).assertAdmissible(now)).toThrow('DDL_T4_REQUIRED');
});

it('raises the owner tier for DDL and rejects ordinary grants and missing blind audit before any target call', async () => {
  const { transport, calls } = target();
  const release = { ...plan, sqlDiff: sql('CREATE TABLE t (n int)') };
  const candidate = buildContainerReleaseBatch(release);
  const hashes = fingerprints(candidate);
  const ddlReview = { ...hashes, tier: 'T4' as const, approvers, expiresAt, dbaId: 'alice', techLeadId: 'bob' };
  const adapter = new JumpServerAdapter(release, transport, { windows: [], ddlReview });
  const testDb = await createTestDatabase([
    { domain: 'effects', dir: EFFECTS_MIGRATIONS_DIR },
    { domain: 'clearinghouse', dir: CLEARINGHOUSE_MIGRATIONS_DIR },
  ]);
  const ledger = new EffectClearinghouse(testDb.client, Buffer.alloc(32, 7));
  const killSwitch = new ShrinkOnlyKillSwitch(testDb.client, {});
  try {
    const gateway = new ProtectedEffectGateway({ contract: adapter.executionContract(contract),
      clearinghouse: ledger, adapter, killSwitch, issueAudienceMaxClassification: 'internal',
      verifier: { verify: () => ({ ...hashes, passed: true, verifierMutationScore: '5/5',
        cleanRoomPassed: false, verificationDepth: 'V3' }) } });
    for (const tier of ['T3-B', 'T4'] as const) {
      const grant = validateExactApproval({ ...ddlReview, tier }, candidate);
      await ledger.issueGrant(grant);
      await expect(gateway.executeGrant({ grantId: grant.grantId, batch: candidate }))
        .rejects.toThrow(tier === 'T3-B' ? 'AUTHORITY_REVIEW' : 'BLIND_AUDIT_REQUIRED');
    }
    expect(contract.riskTier).toBe('T3-A');
    expect(calls).toEqual([]);
    expect(await ledger.hasPendingReconcile(resourceScope)).toBe(false);
  } finally { await ledger.close(); await killSwitch.close(); await testDb.close(); }
});

it('keeps reconciliation available during a freeze and requires positive no-effect evidence', async () => {
  const { transport, records } = target();
  const windows = [{ name: 'hold', timezone: 'UTC', cron: '* * * * *', durationMinutes: 2 }];
  const adapter = new JumpServerAdapter(plan, transport, { windows, emergencyApproved: true });
  expect(() => adapter.executionContract(contract)).toThrow('RELEASE_FROZEN');
  const emergency = new JumpServerAdapter(plan, transport, {
    windows: [{ ...windows[0], allowEmergency: true }], emergencyApproved: true,
  });
  expect(emergency.executionContract(contract)).toEqual(contract);
  const [artifact] = batch.items;
  const { effectId } = artifact;
  const ref = { resourceScope, effectId, targetDigest: digest(artifact) };
  const live = { externalKey: effectId, targetDigest: ref.targetDigest, state: 'proven_no_effect' as const };
  records.set(effectId, live);
  expect(await adapter.queryLiveReality(ref)).toEqual({ status: 'UNKNOWN' });
  records.set(effectId, { ...live, evidenceDigest: digest('independent observation') });
  expect(await adapter.queryLiveReality(ref)).toMatchObject({ status: 'PROVEN_NO_EFFECT', targetDigest: ref.targetDigest });
});

it('accepts either job shape and blocks switching after inconclusive publication or CAS drift', async () => {
  for (const value of [job, { id: job }, { id: job, name: 'canary' }])
    expect(JumpServerExecutionReceipt.parse({ job: value }).job).toBe(job);
  const taskId = '5283fcd4-9711-40da-a457-1207a342fe17';
  const taskReceipt = JumpServerExecutionReceipt.parse({ task_id: taskId });
  expect(taskReceipt).toEqual({ taskId });
  expect(JumpServerExecutionReceipt.parse(taskReceipt)).toEqual({ taskId });
  expect(JumpServerExecutionReceipt.parse({ job: { id: job }, task_id: taskId })).toEqual({ job, taskId });
  expect(JumpServerExecutionReceipt.safeParse({ job: { id: 'not-a-uuid' } }).success).toBe(false);
  expect(JumpServerExecutionReceipt.safeParse({ job: { id: 'not-a-uuid' }, task_id: taskId }).success).toBe(false);
  expect(JumpServerExecutionReceipt.safeParse({ task_id: 'not-a-uuid' }).success).toBe(false);
  expect(JumpServerExecutionReceipt.safeParse({}).success).toBe(false);
  const { transport, records } = target();
  const adapter = new JumpServerAdapter(plan, transport, { windows: [] });
  const [artifact, pointer] = batch.items;
  const ref = { resourceScope, effectId: pointer.effectId, targetDigest: digest(pointer) };
  expect(await adapter.queryLiveReality(ref)).toEqual({ status: 'UNKNOWN' });
  records.set(artifact.effectId, { externalKey: artifact.effectId, state: 'succeeded', targetDigest: digest(artifact),
    imageDigest: plan.attestation.imageDigest });
  expect(await adapter.queryLiveReality(ref)).toEqual({ status: 'ABSENT' });
  records.set(pointer.effectId, { externalKey: pointer.effectId, state: 'absent', gitSha: '3'.repeat(40) });
  expect(await adapter.queryLiveReality(ref)).toEqual({ status: 'UNKNOWN' });
});

it('verifies, settles and reconciles a lost response from live reality across adapter restarts without reissuing', async () => {
  const testDb = await createTestDatabase([
    { domain: 'effects', dir: EFFECTS_MIGRATIONS_DIR },
    { domain: 'clearinghouse', dir: CLEARINGHOUSE_MIGRATIONS_DIR },
  ]);
  const ledger = new EffectClearinghouse(testDb.client, Buffer.alloc(32, 7));
  const killSwitch = new ShrinkOnlyKillSwitch(testDb.client, { [resourceScope]: ['degrade_readonly'] });
  const { calls, records, transport } = target();
  const holdout = batchSchema.parse({ issueRef: '#42', resourceScope: fixture.resourceScope, items: fixture.expected }).items;
  const verifier = new IndependentVerifier({
    issueRef: '#42', resourceScope, total: 4, holdout, verificationDepth: 'V3',
    baseline: { egress: [], authority: 0 }, observed: { authority: 0 },
    observations: [...holdout, { ...holdout[0], targetId: 'held', effectId: 'held' }].map((request, i) => ({
      request, time: i, weight: 1, before: 'baseline', after: 'canary', violations: i < 2 ? [] : ['preference', 'prior'],
    })),
  });
  const gateway = () => {
    const adapter = new JumpServerAdapter(plan, transport, { windows: [] });
    return new ProtectedEffectGateway({ contract: adapter.executionContract(contract), clearinghouse: ledger,
      killSwitch, verifier, adapter, issueAudienceMaxClassification: 'internal' });
  };
  try {
    expect(verifier.verify(batch)).toMatchObject({ passed: true, verifierMutationScore: '5/5' });
    const grant = validateExactApproval({ ...fingerprints(batch), approvers, expiresAt, tier: 'T3-B' }, batch);
    await ledger.issueGrant(grant);
    const run = () => gateway().executeGrant({ grantId: grant.grantId, batch });
    expect(await run()).toMatchObject({ confirmed: 1, pending: 1, exceptions: [
      expect.objectContaining({ kind: 'UNCERTAIN', reasonCode: 'RECEIPT_LOST' }),
    ] });
    await expect(run()).rejects.toThrow('PENDING_RECONCILE');
    const key = batch.items[1].effectId;
    const actual = records.get(key)!;
    for (const drift of [{ state: 'running' as const }, { gitSha: plan.currentSha }, { targetDigest: 'wrong' },
      { imageDigest: 'wrong' }, { externalKey: 'different' }]) {
      records.set(key, { ...actual, ...drift });
      expect((await gateway().reconcileScope(resourceScope)).pending).toBe(1);
    }
    records.set(key, actual);
    expect(await gateway().reconcileScope(resourceScope)).toMatchObject({ confirmed: 2, pending: 0 });
    expect((await run()).settled).toBe(true);
    expect(calls).toEqual(batch.items.map(i => i.effectId));
  } finally { await ledger.close(); await killSwitch.close(); await testDb.close(); }
});

it('requires live positive evidence and all four budgets even with the standing template', () => {
  const { standingGrants: [rule] } = parse(readFileSync('trust/authorization/standing-grants.yml', 'utf8'));
  const evidence = { ...rule.requires, hourlyCount: 0, dailyCount: 0, unfinishedObservations: 0,
    cumulativeImpact: 0, requestedImpact: 5 };
  const admit = (change: object) => evaluateStandingAdmission(rule, { ...evidence, ...change }, batch, Date.parse(now));
  expect(admit({})).toMatchObject({ admitted: true, grant: { singleUse: true, authorization: 'T3-A' } });
  for (const change of [{ deltaAuthority: true }, { sourceProven: false }, { hourlyCount: 2 }, { dailyCount: 6 },
    { unfinishedObservations: 1 }, { cumulativeImpact: 6 }]) expect(admit(change).admitted).toBe(false);
});

const httpConfig = { baseUrl: 'https://jms.test', accessKeyId: 'test-id', signingKey: 'test-key',
  jobId: job, probeUrl: 'https://probe.test/probe/orders/prod' };

it('validates JumpServer completion polling limits', () => {
  for (const bounds of [{ settleWaitMs: -1 }, { settleWaitMs: 120_001 }, { settleWaitMs: 1.5 },
    { pollIntervalMs: 99 }, { pollIntervalMs: 10_001 }, { pollIntervalMs: 100.5 }])
    expect(() => new HttpJumpServerTransport({ ...httpConfig, ...bounds })).toThrow();
  expect(() => new HttpJumpServerTransport({ ...httpConfig, settleWaitMs: 120_000, pollIntervalMs: 10_000 })).not.toThrow();
});

it.each([
  { scenario: 'disabled by default', options: {}, polls: 0, elapsed: 0 },
  { scenario: 'absent then running then succeeded', options: { settleWaitMs: 5000 }, polls: 3, elapsed: 3000 },
  { scenario: 'still running at timeout', options: { settleWaitMs: 250, pollIntervalMs: 100 }, polls: 2, elapsed: 250 },
  { scenario: 'read failure', options: { settleWaitMs: 5000, pollIntervalMs: 100 }, polls: 1, elapsed: 100 },
  { scenario: 'failed job', options: { settleWaitMs: 5000, pollIntervalMs: 100 }, polls: 1, elapsed: 100 },
])('returns the original JumpServer receipt once with polling $scenario', async ({ scenario, options, polls, elapsed }) => {
  const item = batch.items[0];
  const externalKey = item.effectId;
  const context = { resourceScope, effectId: externalKey, targetDigest: digest(item), idempotencyKey: externalKey,
    fencingEpoch: 1, protectionEpoch: 0, authorizedTargetsDigest: fingerprints(batch).authorizedTargetsDigest };
  const submit = vi.fn(async () => Response.json({ job: { id: job } }));
  const transport = new HttpJumpServerTransport({ ...httpConfig, ...options, fetch: submit });
  const read = vi.spyOn(transport, 'readReality').mockResolvedValue({ externalKey, state: 'running' });
  if (scenario === 'absent then running then succeeded')
    read.mockResolvedValueOnce({ externalKey, state: 'absent' }).mockResolvedValueOnce({ externalKey, state: 'running' })
      .mockResolvedValueOnce({ externalKey, state: 'succeeded' });
  if (scenario === 'read failure') read.mockRejectedValueOnce(Error('PROBE_HTTP_503'));
  if (scenario === 'failed job') read.mockResolvedValueOnce({ externalKey, state: 'failed' });
  vi.useFakeTimers();
  try {
    const start = Date.now();
    const result = transport.execute({ externalKey, item, context, gitSha: plan.attestation.gitSha,
      imageDigest: plan.attestation.imageDigest });
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual({ job });
    expect(Date.now() - start).toBe(elapsed);
    expect(submit).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledTimes(polls);
    for (let i = 1; i <= polls; i++) expect(read).toHaveBeenNthCalledWith(i, {
      externalKey, resourceScope, targetId: item.targetId, taskId: undefined,
      timeoutMs: options.settleWaitMs! - i * (options.pollIntervalMs ?? 1000),
    });
  } finally { vi.useRealTimers(); }
});

it('signs JumpServer AccessKey headers, probes live canary SLOs and combines execution + probe reality', async () => {
  const date = 'Mon, 14 Dec 2026 10:00:00 GMT';
  const signed = signJumpServerHeaders({
    accessKeyId: 'ak-test-id', signingKey: 'ak-test-hmac-key',
    method: 'POST', path: '/api/v1/ops/job-executions/', date,
  });
  expect(signed.Accept).toBe('application/json');
  expect(signed.Date).toBe(date);
  expect(signed['X-JMS-ORG']).toBe('00000000-0000-0000-0000-000000000002');
  expect(signed.Authorization).toMatch(/^Signature keyId="ak-test-id",algorithm="hmac-sha256",headers="\(request-target\) accept date",signature="[A-Za-z0-9+/=]+"$/);

  const [artifact, pointer] = batch.items;
  let probeState = {
    ready: true, restarts: 0, error_rate: 0, p99_ms: 35,
    git_sha: plan.currentSha, image_digest: undefined as string | undefined,
    published_digests: [] as string[],
  };
  const executions: Array<Record<string, unknown>> = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url === 'http://orders-prod.test:18090/probe/orders/prod') return Response.json(probeState);
    if (url === 'http://jms.test:18088/api/v1/ops/job-executions/' && method === 'POST') {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toMatch(/^Signature keyId="ak-test-id"/);
      const body = JSON.parse(String(init?.body));
      expect(body.parameters).toEqual(expect.objectContaining({
        jms_external_key: expect.any(String),
        jms_action: expect.any(String),
        jms_service: 'orders',
        jms_environment: 'prod',
      }));
      expect(typeof body.parameters).toBe('object');
      const execId = '5283fcd4-9711-40da-a457-1207a342fe1' + executions.length;
      executions.push({ id: execId, job: body.job, parameters: body.parameters,
        is_finished: false, is_success: false, status: { value: 'running' } });
      return Response.json({ task_id: execId });
    }
    const exact = executions.find(entry => url === 'http://jms.test:18088/api/v1/ops/job-executions/' + entry.id + '/');
    if (exact && method === 'GET') return Response.json(exact);
    if (url.startsWith('http://jms.test:18088/api/v1/ops/job-executions/?job=')) {
      return Response.json({ results: executions });
    }
    return new Response(null, { status: 500 });
  };

  const healthy = await probeCanary('http://orders-prod.test:18090/probe/orders/prod', { fetch: fakeFetch });
  expect(evaluateCanaryProbe({ maxErrorRate: 0.01, maxP99Ms: 500, maxRestarts: 0, requireReady: true }, healthy))
    .toMatchObject({ healthy: true, action: 'advance' });

  const transport = new HttpJumpServerTransport({
    baseUrl: 'http://jms.test:18088', accessKeyId: 'ak-test-id', signingKey: 'ak-test-hmac-key',
    jobId: job, probeUrl: 'http://orders-prod.test:18090/probe/orders/prod',
    targetDigests: { [artifact.effectId]: digest(artifact), [pointer.effectId]: digest(pointer) },
    expectedArtifacts: { [artifact.effectId]: plan.attestation.imageDigest, [pointer.effectId]: plan.attestation.imageDigest },
    fetch: fakeFetch,
  });

  // Before execution: absent on JumpServer and absent on target probe.
  expect(await transport.readReality({ externalKey: artifact.effectId, resourceScope, targetId: artifact.targetId }))
    .toMatchObject({ externalKey: artifact.effectId, state: 'absent', gitSha: plan.currentSha, imageDigest: undefined });

  const ctx = {
    resourceScope, effectId: artifact.effectId, targetDigest: digest(artifact),
    idempotencyKey: artifact.effectId, fencingEpoch: 1, protectionEpoch: 0,
    authorizedTargetsDigest: fingerprints(batch).authorizedTargetsDigest,
  };
  await expect(transport.execute({
    externalKey: artifact.effectId, item: artifact, context: ctx,
    gitSha: plan.attestation.gitSha, imageDigest: plan.attestation.imageDigest,
  })).resolves.toEqual({ taskId: '5283fcd4-9711-40da-a457-1207a342fe10' });

  // While JumpServer reports running, reality is running.
  expect(await transport.readReality({ externalKey: artifact.effectId, resourceScope, targetId: artifact.targetId }))
    .toMatchObject({ state: 'running' });

  // JumpServer reports success, but target probe has NOT confirmed the artifact digest yet -> stays running (fail closed).
  executions[0] = { ...executions[0], is_finished: true, is_success: true, status: { value: 'success' } };
  expect(await transport.readReality({ externalKey: artifact.effectId, resourceScope, targetId: artifact.targetId }))
    .toMatchObject({ state: 'running' });

  // Once live probe independently confirms the artifact digest and ready=true -> succeeded!
  probeState = { ...probeState, image_digest: plan.attestation.imageDigest, published_digests: [plan.attestation.imageDigest] };
  expect(await transport.readReality({ externalKey: artifact.effectId, resourceScope, targetId: artifact.targetId }))
    .toMatchObject({ state: 'succeeded', targetDigest: digest(artifact), imageDigest: plan.attestation.imageDigest });

  // Canary fault breach detected by probeCanary.
  probeState = { ...probeState, error_rate: 0.25, p99_ms: 900, restarts: 2 };
  const fault = await probeCanary('http://orders-prod.test:18090/probe/orders/prod', { fetch: fakeFetch });
  expect(evaluateCanaryProbe({ maxErrorRate: 0.01, maxP99Ms: 500, maxRestarts: 0, requireReady: true }, fault))
    .toEqual({ healthy: false, breachReasons: ['ERROR_RATE', 'P99_LATENCY', 'RESTARTS'], action: 'mechanical_rollback' });

  // Rollback also sends structured object parameters required by JumpServer's job serializer.
  await expect(transport.rollback({
    externalKey: 'rollback-' + pointer.effectId, gitSha: plan.attestation.gitSha,
    imageDigest: plan.attestation.imageDigest, rollbackSha: plan.currentSha,
  })).resolves.toEqual({ taskId: '5283fcd4-9711-40da-a457-1207a342fe11' });
  expect(executions.at(-1)?.parameters).toMatchObject({ jms_action: 'rollback', jms_rollback_sha: plan.currentSha });
});

it('binds each traffic transition while pinning the original recovery anchor', () => {
  const pointers = new Set<string>();
  for (const [currentStepPercent, stepPercent] of [[100, 5], [5, 30], [30, 100]]) {
    const wave = { ...plan, currentStepPercent, stepPercent, rollbackSha: plan.currentSha,
      currentSha: stepPercent === 5 ? plan.currentSha : plan.attestation.gitSha };
    const [artifact, pointer] = buildContainerReleaseBatch(wave).items;
    expect(artifact).toEqual(batch.items[0]);
    expect(pointer.payload).toMatchObject({ recoveryAnchor: plan.currentSha, currentStepPercent, stepPercent });
    pointers.add(pointer.effectId);
    expect(buildContainerReleaseBatch({ ...wave, currentStepPercent: 0 }).items[1].effectId).not.toBe(pointer.effectId);
  }
  expect(pointers.size).toBe(3);
  for (const currentStepPercent of [undefined, 5, 30])
    expect(() => buildContainerReleaseBatch({ ...plan, currentSha: plan.attestation.gitSha, currentStepPercent }))
      .toThrow('UNCHANGED_VERSION');
  for (const currentStepPercent of [-1, 1.5, 101])
    expect(() => buildContainerReleaseBatch({ ...plan, currentStepPercent })).toThrow();
  expect(() => buildContainerReleaseBatch({ ...plan, rollbackSha: '' })).toThrow();
});
