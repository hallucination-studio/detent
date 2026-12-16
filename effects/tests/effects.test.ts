import { randomUUID } from 'node:crypto';
import { stringify } from 'yaml';
import { StorageError } from '../../storage/src/index.js';
import { IndependentVerifier, auditAgainstFrozenSpec, freezeBlindExpectation } from '../../verification/src/index.js';
import { afterEach, expect, it, vi } from 'vitest';
import { deriveExplorationGrant, detectAuthorityDelta, digest, EgressCapabilityProxy, enforceInfoFlow,
  evaluateExplorationStep, evaluateStandingAdmission, fingerprints, parseResourceOwnerContract,
  ProtectedEffectGateway, ShrinkOnlyKillSwitch, validateExactApproval, validateFamily, validatePointerSwitch,
  type BoundedExplorationGrant, type EffectEnvelope, type ExplorationStep, type ResourceOwnerContract,
  type StandingEvidence, type StandingGrantRule } from '../src/index.js';
import { approval, approver, fixture, item, now, owner, population, resourceScope, subject } from './fixtures.js';

const id = subject(1);
const pin = digest('artifact');
const limits = { maxCpuCores: 2, maxMemoryMb: 100, maxDurationSeconds: 30, ioScope: ['scratch'] };
const targetSetDigest = digest(['x','y']);
const rules: ResourceOwnerContract = { ...owner, families: { ...owner.families,
  'git.propose': { repos: ['org/repo'], refs: ['dev','main','refs/tags/v1'], paths: ['src','trust'],
    defaultBranch: 'main', productionTagPrefixes: ['v'], allowProtectedPush: false, allowProductionTags: false },
  'artifact.publish': { namespaces: ['app'], visibility: ['private'], allowAutoConsumption: false },
  'pointer.switch': { keys: ['new_layout_enabled','tenant_isolation_enabled'], currentVersion: '1',
    maxStepPercent: 5, maxTtlSeconds: 60, recoveryAnchor: '1' },
  'data.patch': { targetSetDigest, expectedVersions: { x: '1', y: '2' }, allowedColumns: ['value'],
    beforeImageRequired: true, maxRows: 2, txTimeoutMs: 500 },
  'infra.apply': { planSha256: pin, resources: ['vm'], maxCostDeltaPercent: 5,
    allowDestroy: false, allowIamExpansion: false },
  'job.run_bounded': limits,
} };
const rows = ['x','y'].map((key, i) => ({ id: key, expectedVersion: String(i + 1),
  changes: { value: 1 }, beforeImage: { value: 0 } }));
const pointer = { ...id, family: 'pointer.switch' as const, payload: { key: 'new_layout_enabled',
  expectedCurrentVersion: '1', targetVersion: '2', ttlSeconds: 60, stepPercent: 5, recoveryAnchor: '1' } };
const job = { ...id, family: 'job.run_bounded' as const, payload: { ...limits, executableSha256: pin,
  dbWrite: false, networkEgress: false } };
const cases: [EffectEnvelope, object[], object][] = [
  [{ ...id, family: 'git.propose', payload: { repo: 'org/repo', paths: ['src/a'], directPush: true,
    ref: 'dev', commit: 'a'.repeat(40) } },
    [{ repo: 'org/other' }, { ref: 'main' }, { ref: 'refs/tags/v1' }, { ref: 'x' },
      { paths: ['srcx'] }, { paths: ['src/../other'] }], { paths: ['trust/roles'] }],
  [{ ...id, family: 'artifact.publish', payload: { namespace: 'app', sha256: pin, overwrite: false,
    visibility: 'private', autoConsumed: false } },
    [{ namespace: 'x' }, { sha256: 'invalid' }, { overwrite: true }, { visibility: 'public' }, { autoConsumed: true }],
    { visibility: 'public' }],
  [pointer, [{ key: 'unknown' }, { expectedCurrentVersion: '0' }, { targetVersion: '' }, { ttlSeconds: 61 },
    { stepPercent: 6 }, { recoveryAnchor: 'unknown' }], { key: 'tenant_isolation_enabled' }],
  [{ ...id, family: 'data.patch', payload: { rows, targetSetDigest, txTimeoutMs: 400 } },
    [{ targetSetDigest: pin }, { rows: [rows[0]] }, { txTimeoutMs: 501 },
      ...[{ expectedVersion: '2' }, { changes: { bad: 1 } }, { beforeImage: {} }]
        .map(changes => ({ rows: [{ ...rows[0], ...changes }, rows[1]] }))],
    { rows: [{ ...rows[0], changes: { role: 'admin' } }] }],
  [{ ...id, family: 'infra.apply', payload: { planSha256: pin, resources: [{ id: 'vm', action: 'update' }],
    costDeltaPercent: 5 } },
    [{ planSha256: digest('new') }, { costDeltaPercent: 6 }, { resources: [{ id: 'other', action: 'update' }] },
      ...['destroy','replace','iam_grant','role_binding','expand_privilege'].map(action => ({ resources: [{ id: 'vm', action }] }))],
    { resources: [{ id: 'vm', action: 'expose_network' }] }],
  [job, [{ maxCpuCores: 3 }, { maxMemoryMb: 101 }, { maxDurationSeconds: 31 }, { ioScope: ['prod'] },
    { dbWrite: true }, { networkEgress: true }], { networkEgress: true }],
  [item(1), [{ host: 'api.test.attacker' }, { method: 'GET' }, { path: '/other' }, { schemaId: 'x' },
    { body: { value: 'string' } }, { body: { value: 1, extra: true } }], { body: { operation: 'register_runner' } }],
];

it.each(cases)('validates family %# and catches a privilege expansion', (valid, invalid, increase) => {
  const replace = (fields: object) => ({ ...valid, payload: { ...valid.payload, ...fields } }) as EffectEnvelope;
  expect(() => validateFamily(valid, rules)).not.toThrow();
  expect(detectAuthorityDelta(valid, rules)).toEqual({ deltaAuthority: false, reasons: [] });
  for (const fields of invalid) expect(() => validateFamily(replace(fields), rules)).toThrow();
  expect(detectAuthorityDelta(replace(increase), rules).deltaAuthority).toBe(true);
  expect(detectAuthorityDelta({ ...valid, authorityChanges: ['register_trust'] }, rules).deltaAuthority).toBe(true);
});

it('requires matching traffic CAS and strict progress to reuse the current version', () => {
  const check = (currentStepPercent: number | undefined, stepPercent: number, live: number | undefined) =>
    validatePointerSwitch({ ...pointer.payload, targetVersion: '1', currentStepPercent, stepPercent },
      { ...rules.families['pointer.switch']!, currentStepPercent: live, maxStepPercent: 100 });
  check(5, 30, 5);
  check(30, 100, 30);
  for (const [current, next, live] of [[5, 30, 10], [30, 30, 30], [30, 10, 30],
    [undefined, 30, undefined], [undefined, 30, 5], [5, 30, undefined]] as const)
    expect(() => check(current, next, live)).toThrow('POINTER_CAS_REJECTED');
  expect(() => validatePointerSwitch(pointer.payload, { ...rules.families['pointer.switch']!, currentStepPercent: 100 }))
    .toThrow('POINTER_CAS_REJECTED');
});

it('checks hard row count, separate write and egress grants, and positive protected push permission', () => {
  const c = structuredClone(rules);
  c.families['data.patch']!.maxRows = 1;
  expect(() => validateFamily(cases[3][0], c)).toThrow('PATCH_BOUNDS');
  const writes = { ...job, payload: { ...job.payload, dbWrite: true, networkEgress: true } };
  expect(() => validateFamily(writes, rules, f => f === 'data.patch')).toThrow('SEPARATE_GRANT_REQUIRED');
  expect(() => validateFamily(writes, rules, () => true)).not.toThrow();
  c.families['git.propose']!.allowProtectedPush = true;
  const git = cases[0][0];
  if (git.family !== 'git.propose') throw Error();
  expect(() => validateFamily({ ...git, payload: { ...git.payload, ref: 'main' } }, c)).not.toThrow();
});

it('parses strict YAML, rejects undeclared families, missing or invalid classification and extra keys', () => {
  expect(parseResourceOwnerContract(stringify(rules))).toEqual(rules);
  expect(() => validateFamily(job, owner)).toThrow('FAMILY_DENIED');
  for (const extra of [{ dataClassification: 'secret' }, { owner: undefined }, { bypass: true }])
    expect(() => parseResourceOwnerContract(stringify({ ...owner, ...extra }))).toThrow();
});

it('enforces the destination and whole Issue audience ceilings independently for every classification', () => {
  const levels = ['public','internal','confidential','restricted'] as const;
  levels.forEach((dataClassification, i) => levels.forEach((destinationMaxClassification, j) =>
    levels.forEach((issueAudienceMaxClassification, k) => {
      const run = () => enforceInfoFlow({ dataClassification, destinationMaxClassification, issueAudienceMaxClassification });
      if (i > j) expect(run).toThrow('INFO_FLOW_DENIED');
      else if (i > k) expect(run).toThrow('AUDIENCE_CEILING_EXCEEDED');
      else expect(run).not.toThrow();
    })));
  expect(() => enforceInfoFlow({} as never)).toThrow('INFO_FLOW_DENIED');
});

const batch = { ...population().batch, items: [pointer] };
it('requires frozen independent, unexpired, distinct human approvals for T3-B and T4', () => {
  const a = approval(batch);
  expect(validateExactApproval(a, batch, now).authorization).toBe('T3-B');
  for (const approvers of [[], [{ ...approver, isBot: true }], [{ ...approver, independent: false }]])
    expect(() => validateExactApproval({ ...a, approvers }, batch, now)).toThrow();
  expect(() => validateExactApproval({ ...a, tier: 'T4', approvers: [approver, approver] }, batch, now))
    .toThrow('INSUFFICIENT_APPROVALS');
  expect(validateExactApproval({ ...a, tier: 'T4', approvers: [approver, { ...approver, id: 'b' }] }, batch, now))
    .toMatchObject({ authorization: 'T4', grantedBudget: 1 });
  expect(() => validateExactApproval(a, batch, Date.parse(a.expiresAt))).toThrow('APPROVAL_EXPIRED');
  expect(() => validateExactApproval({ ...a, changeDigest: 'other' }, batch, now)).toThrow('FROZEN_CHANGE_MISMATCH');
});

const exploration: BoundedExplorationGrant = {
  grantId: 'b', resourceScope, startedAt: new Date(now).toISOString(), ranges: { new_layout_enabled: { min: 1, max: 3 } },
  maxChanges: 2, maxDurationMinutes: 5, maxCostIncreasePercent: 10, stopOnMetricUnavailable: true,
  stopOnScopeChange: true, metrics: { health: { floor: 0.95 }, latency: { ceiling: 100 } },
};
const step: ExplorationStep = { resourceScope, parameters: { new_layout_enabled: 3 }, changes: 1,
  costIncreasePercent: 10, metrics: { health: 0.95, latency: 100 } };
it.each<Partial<ExplorationStep>>([
  { parameters: { other: 1 } }, { parameters: { new_layout_enabled: NaN } }, { parameters: { new_layout_enabled: 4 } },
  { changes: 2 }, { costIncreasePercent: 11 }, { resourceScope: 'x' }, { scopeChanged: true }, { metrics: {} },
  { metrics: { health: 0.94, latency: 100 } }, { metrics: { health: 1, latency: 101 } },
])('stops exploration at fence %#', change => {
  expect(evaluateExplorationStep(exploration, { ...step, ...change }, now).allowed).toBe(false);
});
it('binds type B to the actual numeric step and remaining duration', () => {
  expect(evaluateExplorationStep(exploration, step, now).allowed).toBe(true);
  expect(evaluateExplorationStep(exploration, step, now + 300_000).reasons).toContain('DURATION_LIMIT');
  expect(deriveExplorationGrant(exploration, batch, step, now)).toMatchObject({ ...fingerprints(batch), singleUse: true });
  const changed = structuredClone(batch);
  changed.items[0].payload.targetVersion = '4';
  expect(() => deriveExplorationGrant(exploration, changed, step, now)).toThrow('PARAMETER_OUT_OF_RANGE');
});

const standing: StandingGrantRule = {
  ruleId: 'r', resourceScope, issuedAt: new Date(now).toISOString(), revoked: false,
  expiresAt: new Date(now + 30 * 86400000).toISOString(), maxPerHour: 2, maxPerDay: 6,
  maxUnfinishedObservations: 1, maxCumulativeImpact: 8,
};
const evidence: StandingEvidence = {
  sourceProven: true, buildProven: true, deltaAuthority: false, infoFlowOk: true, unknownExternalDependencies: 0,
  targetCapAndKillSwitchActive: true, verificationDepth: 'V3', hasPendingReconcile: false,
  hourlyCount: 1, dailyCount: 5, unfinishedObservations: 0, cumulativeImpact: 6, requestedImpact: 2,
};
it.each([
  { sourceProven: false }, { buildProven: false }, { deltaAuthority: true }, { infoFlowOk: false },
  { unknownExternalDependencies: 1 }, { targetCapAndKillSwitchActive: false }, { verificationDepth: 'V2' as const },
  { hasPendingReconcile: true }, { hourlyCount: 2 }, { dailyCount: 6 }, { unfinishedObservations: 1 },
  { cumulativeImpact: 7 }, { hourlyCount: -1 }, { requestedImpact: NaN }, { deltaAuthority: undefined },
])('fails closed on missing positive proof or exhausted budget %#', change => {
  const decision = evaluateStandingAdmission(standing, { ...evidence, ...change } as StandingEvidence, batch, now);
  expect(decision.admitted).toBe(false);
  expect(decision.reasons.length).toBeGreaterThan(0);
  expect(decision.tier).toBe('deltaAuthority' in change ? 'T4' : 'T3-B');
});
it('derives exact 5–15 minute standing grants only from current rules', () => {
  for (const ttlMinutes of [5, 10, 15]) {
    const decision = evaluateStandingAdmission({ ...standing, ttlMinutes }, evidence, batch, now);
    expect(decision).toMatchObject({ admitted: true, tier: 'T3-A', grant: { singleUse: true,
      expiresAt: new Date(now + ttlMinutes * 60000).toISOString(), ...fingerprints(batch) } });
  }
  for (const change of [{ revoked: true }, { expiresAt: standing.issuedAt }, { ttlMinutes: 16 },
    { expiresAt: '2030-02-01T00:00:00Z' }, { resourceScope: 'elsewhere' }])
    expect(evaluateStandingAdmission({ ...standing, ...change }, evidence, batch, now).admitted).toBe(false);
});

let active: Awaited<ReturnType<typeof fixture>> | undefined;
afterEach(async () => { await active?.dispose(); active = undefined; vi.restoreAllMocks(); vi.useRealTimers(); });

it('applies only preauthorized P0 reductions during outages with independent persistent epochs', async () => {
  const f = active = await fixture();
  f.ledger.setAvailable(false);
  const actions = ['throttle_rate','pause_consumer','disable_non_critical_feature','block_new_writes','degrade_readonly'] as const;
  const holds = new ShrinkOnlyKillSwitch(f.testDb.client, { a: actions, b: ['pause_consumer'] });
  try {
    for (const action of ['enable_writes','expand','admin','pause_other'])
      await expect(holds.trigger('a', action as never)).rejects.toThrow('SHRINK_ONLY_VIOLATION');
    await expect(holds.trigger('b','throttle_rate')).rejects.toThrow('SHRINK_ONLY_VIOLATION');
    for (let i = 0; i < actions.length; i++)
      expect((await holds.trigger('a', actions[i])).protectionEpoch).toBe(i + 1);
    expect(await holds.assertNotHeld('b')).toBe(0);
    await expect(holds.assertNotHeld('a', 1)).rejects.toThrow('STALE_PROTECTION_EPOCH');
  } finally { await holds.close(); }
  const secondClient = f.testDb.createClient();
  const reopened = new ShrinkOnlyKillSwitch(secondClient, {});
  try {
    await expect(reopened.assertNotHeld('a')).rejects.toThrow('PROTECTION_HELD');
    expect((await reopened.protections('a')).map(entry => entry.action)).toEqual(actions);
  } finally { await reopened.close(); }
});

it('allocates 100 unique contiguous P0 epochs under concurrency and preserves requestId idempotency', async () => {
  const f = active = await fixture();
  const c1 = f.testDb.createClient({ connectionLimit: 10, queueLimit: 200 });
  const c2 = f.testDb.createClient({ connectionLimit: 10, queueLimit: 200 });
  const h1 = new ShrinkOnlyKillSwitch(c1, { burst: ['degrade_readonly', 'block_new_writes'] });
  const h2 = new ShrinkOnlyKillSwitch(c2, { burst: ['degrade_readonly', 'block_new_writes'] });
  const results = await Promise.all(Array.from({ length: 100 }, (_, i) =>
    (i % 2 === 0 ? h1 : h2).trigger('burst', 'degrade_readonly')));
  const epochs = results.map(r => r.protectionEpoch).sort((a, b) => a - b);
  expect(epochs).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));

  const reqId = randomUUID();
  const first = await h1.trigger('burst', 'degrade_readonly', reqId);
  const replayed = await h2.trigger('burst', 'degrade_readonly', reqId);
  expect(replayed).toEqual(first);
  await expect(h2.trigger('burst', 'block_new_writes', reqId)).rejects.toThrow('PROTECTION_REQUEST_CONFLICT');
  expect(await h1.protectionEpoch('burst')).toBe(101);
}, 30_000);

it('rechecks a racing P0 hold between the live query and physical write', async () => {
  const f = active = await fixture();
  vi.spyOn(f.target, 'queryLiveReality').mockImplementationOnce(async () => {
    await f.killSwitch.trigger(resourceScope, 'pause_consumer');
    return { status: 'ABSENT' };
  });
  await expect(f.execute()).rejects.toThrow('STALE_PROTECTION_EPOCH');
  expect(f.calls).toEqual([]);
  expect(await f.ledger.listExceptions()).toMatchObject([{ kind: 'FAILED' }]);
  await expect(f.execute()).rejects.toThrow('PROTECTION_HELD');
});

it('binds egress digest, full payload, stable key, monotonic epoch and durable target quota', async () => {
  const f = active = await fixture(population(), 1);
  const { authorizedTargetsDigest } = fingerprints(f.batch);
  const ctx = { resourceScope, authorizedTargetsDigest, targetDigest: digest(item(0)), effectId: 'effect-0',
    protectionEpoch: 0, idempotencyKey: 'effect-0', fencingEpoch: 3 };
  expect(() => new EgressCapabilityProxy(f.testDb.client, f.rules, f.batch, 'bad', f.target)).toThrow('TARGET_SET_MISMATCH');
  await expect(f.proxy.invoke(item(0), { ...ctx, idempotencyKey: 'random' })).rejects.toThrow('IDEMPOTENCY_KEY_MISMATCH');
  await expect(f.proxy.invoke({ ...item(0), recipientId: 'fake' }, ctx)).rejects.toThrow('TARGET_SET_MISMATCH');
  await f.proxy.invoke(item(0), ctx);
  const secondClient = f.testDb.createClient();
  const second = new EgressCapabilityProxy(secondClient, f.rules, f.batch, authorizedTargetsDigest, f.target);
  try {
    await expect(second.invoke(item(0), { ...ctx, fencingEpoch: 2 })).rejects.toThrow('STALE_FENCING_EPOCH');
    await expect(second.invoke(item(0), ctx)).rejects.toThrow('TARGET_QUOTA_EXCEEDED');
  } finally { await second.close(); }
});

it('enforces maxTotalInvocations=10 under 100 concurrent egress invocations without overspending', async () => {
  const f = active = await fixture(population(100, 0, 100), 10);
  const { authorizedTargetsDigest } = fingerprints(f.batch);
  const c1 = f.testDb.createClient({ connectionLimit: 10, queueLimit: 200 });
  const c2 = f.testDb.createClient({ connectionLimit: 10, queueLimit: 200 });
  let invoked = 0;
  const noopTarget = {
    queryLiveReality: () => ({ status: 'ABSENT' as const }),
    invoke: () => { invoked++; },
  };
  const p1 = new EgressCapabilityProxy(c1, f.rules, f.batch, authorizedTargetsDigest, noopTarget);
  const p2 = new EgressCapabilityProxy(c2, f.rules, f.batch, authorizedTargetsDigest, noopTarget);
  const settled = await Promise.allSettled(f.batch.items.map((entry, i) => (i % 2 === 0 ? p1 : p2).invoke(entry, {
    resourceScope, authorizedTargetsDigest, targetDigest: digest(entry), effectId: entry.effectId,
    protectionEpoch: 0, idempotencyKey: entry.effectId, fencingEpoch: 1,
  })));
  expect(settled.filter(r => r.status === 'fulfilled')).toHaveLength(10);
  const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  expect(rejected).toHaveLength(90);
  for (const r of rejected) expect((r.reason as Error).message).toBe('TARGET_QUOTA_EXCEEDED');
  expect(invoked).toBe(10);
}, 30_000);

it('records all drift reasons and recovers a lost receipt without another send', async () => {
  const f = active = await fixture();
  f.drift.set('effect-0', { status: 'PREFERENCE_CHANGED' });
  f.drift.set('effect-1', { status: 'UNKNOWN' });
  f.drift.set('effect-2', { status: 'APPLIED', targetDigest: digest(item(2)), evidenceDigest: 'proof' });
  f.lose.add('effect-3');
  const receipt = await f.execute();
  expect(receipt).toMatchObject({ settled: false, confirmed: 2, pending: 1 });
  expect(receipt.exceptions.map(e => e.reasonCode)).toEqual(['PREFERENCE_CHANGED','REALITY_DRIFT','ALREADY_APPLIED','RECEIPT_LOST']);
  expect(JSON.stringify(receipt)).not.toContain('private-target');
  const final = await f.gateway.reconcileScope(resourceScope);
  expect(final).toMatchObject({ settled: true, confirmed: 3 });
  expect(final.exceptions.at(-1)?.kind).toBe('RECONCILED_CONFIRMED');
  expect(f.calls).toHaveLength(3);
});

it('rejects proxy bypass and low audience ceilings before allocation', async () => {
  const f = active = await fixture();
  const request = { batch: f.batch, grantId: await f.approve() };
  await expect(new ProtectedEffectGateway({ ...f.options, adapter: f.target }).executeGrant(request))
    .rejects.toThrow('EGRESS_PROXY_REQUIRED');
  await expect(new ProtectedEffectGateway({ ...f.options, issueAudienceMaxClassification: 'public' }).executeGrant(request))
    .rejects.toThrow('AUDIENCE_CEILING_EXCEEDED');
  expect(f.calls).toEqual([]);
});

async function singleItem(input: EffectEnvelope, withBlindAudit = false) {
  const base = population(1);
  base.batch.items = [input];
  base.facts.observations.forEach((row, i) => {
    row.request = i === 0 ? input : { ...input, ...subject(i + 10) };
  });
  base.facts.holdout = [structuredClone(input)];
  if (withBlindAudit) {
    const key = Buffer.alloc(32, 4);
    const spec = freezeBlindExpectation({
      intent: 'Review one bounded change',
      contract: { resourceScope, invariants: [{ dimension: 'egress', expected: 'changed' }], prohibitedActions: [] },
      baselineSummary: { baselineDigest: digest('before'), expectedCount: 1, ambiguityFlags: [], edgeCases: ['CAS'] },
    }, key);
    base.facts.blindAudit = (candidate, diff) => auditAgainstFrozenSpec(spec, spec.specDigest, candidate, diff, key);
  }
  const f = active = await fixture(base);
  const options = { ...f.options, contract: rules, adapter: f.target, egress: f.proxy };
  return { ...f, options, gateway: new ProtectedEffectGateway(options) };
}

it.each(cases)('executes verified family %# through the same protected gateway and confirms by live lookup', async valid => {
  const f = await singleItem(valid);
  const receipt = await f.gateway.executeGrant({ grantId: await f.approve(), batch: f.batch });
  expect(receipt).toMatchObject({ expected: 1, confirmed: 1, pending: 0, settled: true, exceptions: [] });
  expect(f.calls).toEqual([valid.effectId]);
});

it('rejects a forged low-risk classification for a sensitive pointer, requires T4 and the blind audit', async () => {
  vi.setSystemTime(now);
  const sensitive = { ...pointer, payload: { ...pointer.payload, key: 'tenant_isolation_enabled' } };
  const f = await singleItem(sensitive, true);
  const admission = evaluateStandingAdmission(standing, evidence, f.batch);
  if (!admission.admitted) throw Error('fixture');
  await f.ledger.issueGrant(admission.grant);
  const request = { batch: f.batch, grantId: admission.grant.grantId };
  await expect(f.gateway.executeGrant(request)).rejects.toThrow('AUTHORITY_REVIEW');
  await expect(f.gateway.executeGrant({ ...request, grantId: await f.approve() })).rejects.toThrow('AUTHORITY_REVIEW');
  const t4 = validateExactApproval({ ...approval(f.batch), tier: 'T4',
    approvers: [approver, { ...approver, id: 'security' }] }, f.batch);
  await f.ledger.issueGrant(t4);
  const noAudit = new ProtectedEffectGateway({ ...f.options,
    verifier: new IndependentVerifier({ ...f.facts, blindAudit: undefined }) });
  await expect(noAudit.executeGrant({ ...request, grantId: t4.grantId })).rejects.toThrow('BLIND_AUDIT_REQUIRED');
  expect(f.calls).toEqual([]);
  expect((await f.gateway.executeGrant({ ...request, grantId: t4.grantId })).confirmed).toBe(1);
});

it('spends a one-use T3-A grant only after live budget and depth checks on a routine pointer', async () => {
  vi.setSystemTime(now);
  const f = await singleItem(pointer);
  const admission = evaluateStandingAdmission(standing, evidence, f.batch);
  if (!admission.admitted) throw Error('fixture');
  await f.ledger.issueGrant(admission.grant);
  const request = { batch: f.batch, grantId: admission.grant.grantId };
  const current = { rule: standing, evidence: { ...evidence } };
  const options = { ...f.options, contract: { ...rules, riskTier: 'T3-A' as const }, standing: () => current };
  const downgraded = new ProtectedEffectGateway({ ...options,
    verifier: new IndependentVerifier({ ...f.facts, verificationDepth: 'V2' }) });
  await expect(downgraded.executeGrant(request)).rejects.toThrow('INSUFFICIENT_DEPTH');
  current.evidence.unfinishedObservations = 1;
  const gateway = new ProtectedEffectGateway(options);
  await expect(gateway.executeGrant(request)).rejects.toThrow('OBSERVATION_LIMIT');
  expect(f.calls).toEqual([]);
  current.evidence.unfinishedObservations = 0;
  expect((await gateway.executeGrant(request)).confirmed).toBe(1);
  await expect(f.ledger.reserveAndAcquireEpoch({ grantId: request.grantId, resourceScope,
    reservationId: 'extra', requestedBudget: 1 })).rejects.toThrow('GRANT_SPENT');
});

it('stops a type B change if live metrics vanish during the reality lookup', async () => {
  vi.setSystemTime(now);
  const f = await singleItem(pointer);
  const grant = deriveExplorationGrant(exploration, f.batch, step);
  await f.ledger.issueGrant(grant);
  const observation = structuredClone(step);
  const gateway = new ProtectedEffectGateway({ ...f.options, exploration: () => ({ rule: exploration, observation }) });
  vi.spyOn(f.target, 'queryLiveReality').mockImplementationOnce(() => {
    observation.metrics = {};
    return { status: 'ABSENT' };
  });
  await expect(gateway.executeGrant({ grantId: grant.grantId, batch: f.batch })).rejects.toThrow('METRIC_UNAVAILABLE');
  expect(f.calls).toEqual([]);
  expect(await f.ledger.hasPendingReconcile(resourceScope)).toBe(false);
  const second = deriveExplorationGrant(exploration, f.batch, step);
  await f.ledger.issueGrant(second);
  observation.metrics = step.metrics;
  expect((await gateway.executeGrant({ grantId: second.grantId, batch: f.batch })).confirmed).toBe(1);
});

it('itemizes a grant revoked while querying a target and does not transmit', async () => {
  const f = active = await fixture();
  const grantId = await f.approve();
  vi.spyOn(f.target, 'queryLiveReality').mockImplementationOnce(async () => {
    await f.ledger.revokeGrant(grantId);
    return { status: 'ABSENT' };
  });
  await expect(f.execute(grantId)).rejects.toThrow('GRANT_REVOKED');
  expect(await f.ledger.listExceptions()).toMatchObject([{ kind: 'FAILED', reasonCode: 'GRANT_REVOKED' }]);
  expect(f.calls).toEqual([]);
});

it('cannot publish internal data through a public artifact even when visibility is allowlisted', async () => {
  const artifact = cases[1][0];
  if (artifact.family !== 'artifact.publish') throw Error();
  const f = await singleItem({ ...artifact, payload: { ...artifact.payload, visibility: 'public' } });
  const contract = structuredClone(rules);
  contract.families['artifact.publish']!.visibility.push('public');
  const gateway = new ProtectedEffectGateway({ ...f.options, contract });
  await expect(gateway.executeGrant({ grantId: await f.approve(), batch: f.batch })).rejects.toThrow('INFO_FLOW_DENIED');
  expect(f.calls).toEqual([]);
});

it.each([true, false])('never aborts or invokes on AMBIGUOUS_COMMIT (durable write = %s)', async committed => {
  const f = active = await fixture();
  const mark = f.ledger.markMayHaveApplied.bind(f.ledger);
  const error = new StorageError('AMBIGUOUS_COMMIT');
  const boundary = vi.spyOn(f.ledger, 'markMayHaveApplied').mockImplementationOnce(async (attemptId, epoch) => {
    if (committed) await mark(attemptId, epoch);
    throw error;
  });
  const abort = vi.spyOn(f.ledger, 'markAborted');
  const invoke = vi.spyOn(f.target, 'invoke');
  await expect(f.execute()).rejects.toBe(error);
  expect(abort).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  expect(f.calls).toEqual([]);
  const attempt = await f.ledger.getAttempt(boundary.mock.calls[0][0]);
  expect(attempt?.state).toBe(committed ? 'MAY_HAVE_APPLIED' : 'PREPARED');
  expect(await f.ledger.getReservation(attempt!.reservationId)).toMatchObject({ reserved: 1, free: 0 });
});

it('keeps free units available while a sibling attempt is prepared during reconciliation', async () => {
  const f = active = await fixture();
  const grantId = await f.approve();
  const reservationId = randomUUID();
  const fencingEpoch = await f.ledger.reserveAndAcquireEpoch({ grantId, resourceScope, reservationId, requestedBudget: 3 });
  const binding = { grantId, resourceScope, reservationId, fencingEpoch };
  const [first, second, third] = f.batch.items;
  for (const item of [first, second]) {
    await f.ledger.prepareAttempt({ ...binding, attemptId: item.effectId, effectId: item.effectId, targetDigest: digest(item) });
  }
  await f.ledger.markMayHaveApplied(first.effectId, fencingEpoch);
  f.applied.set(first.effectId, digest(first));
  await f.gateway.reconcileScope(resourceScope);
  expect(await f.ledger.getReservation(reservationId)).toMatchObject({ state: 'RESERVED', consumed: 1, free: 1 });
  await f.ledger.prepareAttempt({ ...binding, attemptId: third.effectId, effectId: third.effectId, targetDigest: digest(third) });
});

it('aborts a prepared attempt when the grant is revoked at the send boundary', async () => {
  const f = active = await fixture();
  const grantId = await f.approve();
  const mark = f.ledger.markMayHaveApplied.bind(f.ledger);
  const boundary = vi.spyOn(f.ledger, 'markMayHaveApplied').mockImplementationOnce(async (attemptId, epoch) => {
    await f.ledger.revokeGrant(grantId);
    await mark(attemptId, epoch);
  });
  await expect(f.execute(grantId)).rejects.toThrow('GRANT_REVOKED');
  const attemptId = boundary.mock.calls[0][0];
  expect(await f.ledger.getAttempt(attemptId)).toMatchObject({ state: 'ABORTED' });
  expect(await f.ledger.listExceptions()).toMatchObject([{ attemptId, kind: 'FAILED', reasonCode: 'PRE_SEND_REJECTED' }]);
  expect(f.calls).toEqual([]);
});

it('reserves only unconfirmed effects across grants and rejects a duplicate grant once the ceiling is fully settled', async () => {
  const f = active = await fixture(population(2, 3, 5));
  f.drift.set('effect-1', { status: 'UNKNOWN' });
  const firstGrant = await f.approve();
  const first = await f.execute(firstGrant);
  expect(first).toMatchObject({ expected: 2, confirmed: 1, pending: 0, settled: true });
  expect(first.exceptions).toMatchObject([{ effectId: 'effect-1', kind: 'SKIPPED', reasonCode: 'REALITY_DRIFT' }]);

  f.drift.delete('effect-1');
  const secondGrant = await f.approve();
  const second = await f.execute(secondGrant);
  expect(second).toMatchObject({ expected: 2, confirmed: 1, pending: 0, settled: true });
  expect(second.exceptions).toMatchObject([{ effectId: 'effect-0', kind: 'SKIPPED', reasonCode: 'ALREADY_APPLIED' }]);
  expect(await f.ledger.buildAggregateReceipt(resourceScope)).toMatchObject({ expected: 2, confirmed: 2, pending: 0, settled: true });
  expect(f.calls).toEqual(['effect-0', 'effect-1']);
  // Replay of the second grant stays idempotent, while a third competing grant is rejected with BUDGET_EXCEEDED.
  expect(await f.execute(secondGrant)).toMatchObject({ expected: 2, confirmed: 1, pending: 0, settled: true });
  const thirdGrant = await f.approve();
  await expect(f.execute(thirdGrant)).rejects.toThrow('BUDGET_EXCEEDED');
  expect((await f.ledger.listExceptions(resourceScope)).filter(e => e.grantId === thirdGrant)).toEqual([]);
});
