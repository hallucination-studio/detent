import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { digest, EFFECTS_MIGRATIONS_DIR, fingerprints, ProtectedEffectGateway, ShrinkOnlyKillSwitch,
  validateExactApproval, type EffectBatch, type ResourceOwnerContract } from '../../../effects/src/index.js';
import { buildContainerReleaseBatch, evaluateCanaryProbe, HttpJumpServerTransport, JumpServerAdapter,
  probeCanary, triggerMechanicalRollback, type LiveProbeSnapshot, type ReleasePlan } from '../../../solutions/release/src/index.js';
import { createTestDatabase } from '../../../storage/tests/mysql-harness.js';
import { assertProbeBaselinesRestored, captureProbeBaselines, noRedirect, setTargetFault, type Environment } from '../environment.js';
import { check } from '../evidence.js';
import { independent, withTestLedger } from '../fixtures.js';

const policy = { requireReady: true, maxRestarts: 0, maxErrorRate: 0.01, maxP99Ms: 500 } as const;
const scope = 'orders/staging';
type Baseline = LiveProbeSnapshot & { gitSha: string; imageDigest: string };
function clean(probe: LiveProbeSnapshot): asserts probe is Baseline {
  check(probe.gitSha && probe.imageDigest && probe.ready && probe.errorRate === 0 && probe.restarts === 0 &&
    evaluateCanaryProbe(policy, probe).healthy, 'UNCLEAN_BASELINE');
}

function target(env: Environment, environment: Environment['faultEnv']) {
  return { ...env.jumpserver(environment), service: 'orders', environment, probeUrl: env.probes[environment],
    probeAuth: env.probeToken, settleWaitMs: 30_000, pollIntervalMs: 1000, fetch: noRedirect };
}

async function rollback(transport: HttpJumpServerTransport, baseline: Baseline) {
  const externalKey = digest(['rollback', randomUUID()]);
  const { gitSha, imageDigest } = baseline;
  const { taskId } = await transport.rollback({ externalKey, gitSha, imageDigest, rollbackSha: gitSha });
  return { externalKey, taskId };
}

// A fault reset alone can make the old SHA look healthy. Require completion of this specific rollback too.
async function restored(env: Environment, name: Environment['faultEnv'], baseline: Baseline,
  transport: HttpJumpServerTransport, job?: Awaited<ReturnType<typeof rollback>>) {
  const end = performance.now() + 45_000;
  const resourceScope = 'orders/' + name;
  while (performance.now() < end) {
    const remaining = () => Math.max(1, Math.ceil(end - performance.now()));
    const reality = job && await transport.readReality({ ...job, resourceScope, targetId: 'pointer/' + resourceScope,
      timeoutMs: remaining() }).catch(() => undefined);
    check(reality?.state !== 'failed', 'ROLLBACK_FAILED');
    if (!job || reality?.state === 'succeeded') {
      const p = await probeCanary(env.probes[name], { auth: env.probeToken, fetch: noRedirect,
        timeoutMs: Math.min(5000, remaining()) }).catch(() => undefined);
      if (p?.ready && p.restarts === 0 && p.errorRate === 0 && p.gitSha === baseline.gitSha &&
          p.imageDigest === baseline.imageDigest && p.stepPercent === baseline.stepPercent) return;
    }
    await delay(Math.min(1000, remaining()));
  }
  check(false, 'ROLLBACK_TIMEOUT');
}

async function canaryFault(env: Environment, baseline: Baseline, config: ReturnType<typeof target>) {
  const name = env.faultEnv;
  const resourceScope = 'orders/' + name;
  const transport = new HttpJumpServerTransport(config);
  const url = env.probes[name], auth = env.probeToken;
  const db = await createTestDatabase([{ domain: 'effects', dir: EFFECTS_MIGRATIONS_DIR }], { isolated: true });
  try {
    const killSwitch = new ShrinkOnlyKillSwitch(db.client, { [resourceScope]: ['degrade_readonly'] });
    let job: Awaited<ReturnType<typeof rollback>> | undefined;
    try {
      await setTargetFault(url, auth, { ready: false, restarts: 3, error_rate: 0.45, p99_ms: 1500 });
      const probe = await probeCanary(url, { auth, fetch: noRedirect });
      const result = evaluateCanaryProbe(policy, probe);
      check(probe.gitSha === baseline.gitSha && probe.imageDigest === baseline.imageDigest && !result.healthy &&
        result.action === 'mechanical_rollback' && ['NOT_READY', 'ERROR_RATE', 'P99_LATENCY', 'RESTARTS']
          .every(reason => result.breachReasons.includes(reason)), 'FAULT_NOT_DETECTED');
      await triggerMechanicalRollback({ resourceScope, killSwitch, rollbackSha: baseline.gitSha,
        async switchPointer(sha, epoch) {
          check(sha === baseline.gitSha && epoch === 1, 'INVALID_ROLLBACK_ANCHOR');
          job = await rollback(transport, baseline);
        } });
      check(job, 'ROLLBACK_NOT_SUBMITTED');
    } finally {
      await setTargetFault(url, auth, {});
      await restored(env, name, baseline, transport, job);
    }
    const protectionEpoch = await killSwitch.protectionEpoch(resourceScope);
    check(protectionEpoch === 1, 'MISSING_PROTECTION');
    await assert.rejects(killSwitch.assertNotHeld(resourceScope), { message: 'PROTECTION_HELD' });
    return protectionEpoch;
  } finally { await db.close(); }
}

function owner(plan: ReleasePlan): ResourceOwnerContract {
  return {
    resourceScope: scope, owner: 'e2e', riskTier: 'T3-B', dataClassification: 'internal',
    destinationMaxClassification: 'internal', authoritySensitiveKeys: ['serviceAccount'], invariants: ['traffic CAS'],
    baseline: plan.currentSha, recovery: plan.rollbackSha!, indirectEffects: ['traffic'], unknowns: [],
    families: {
      'artifact.publish': { namespaces: ['orders'], visibility: ['private'], allowAutoConsumption: false },
      'pointer.switch': { keys: [scope], maxTtlSeconds: 300, currentVersion: plan.currentSha,
        currentStepPercent: plan.currentStepPercent, maxStepPercent: plan.stepPercent, recoveryAnchor: plan.rollbackSha! },
    },
  };
}

// Independent wire expectation for this one-service staging fixture, including the original rollback anchor.
function expected(plan: ReleasePlan): EffectBatch {
  const { issueRef, resourceScope, currentSha, currentStepPercent, stepPercent, attestation } = plan;
  const { gitSha, imageDigest } = attestation;
  const identity = [scope, scope, gitSha, imageDigest];
  const graph = [{ service: 'orders', env: 'staging', requires: [], dependencies: [] }];
  const groupId = digest({ artifact: attestation, graph, sqlDiff: [] });
  return { issueRef, resourceScope, items: [
    { family: 'artifact.publish', targetId: 'artifact/' + scope, recipientId: 'orders', groupId,
      effectId: digest(['artifact.publish', ...identity]), payload: { namespace: 'orders', visibility: 'private',
        sha256: imageDigest.slice(7), overwrite: false, autoConsumed: false } },
    { family: 'pointer.switch', targetId: 'pointer/' + scope, recipientId: scope, groupId,
      effectId: digest(['pointer.switch', ...identity, currentSha, currentStepPercent, stepPercent]),
      payload: { key: scope, expectedCurrentVersion: currentSha, targetVersion: gitSha, ttlSeconds: 300,
        currentStepPercent, stepPercent, recoveryAnchor: plan.rollbackSha! } },
  ] };
}

async function waves(env: Environment, baseline: Baseline, config: ReturnType<typeof target>) {
  const seed = [baseline.gitSha, baseline.imageDigest, baseline.publishedDigests?.toSorted()];
  const gitSha = env.targetSha ?? digest(['revision', seed]).slice(0, 40);
  const imageDigest = env.targetImageDigest ?? 'sha256:' + digest(['image', seed, gitSha]);
  check(gitSha !== baseline.gitSha && imageDigest !== baseline.imageDigest, 'UNCHANGED_TARGET');
  const restore = new HttpJumpServerTransport(config);
  return withTestLedger(async (clearinghouse, killSwitch) => {
    const coverage = [];
    let publishes = 0;
    try {
      for (const [currentStepPercent, stepPercent] of [[100, 5], [5, 30], [30, 100]]) {
        const plan: ReleasePlan = {
          issueRef: 'wave-4-e2e', resourceScope: scope, targets: [{ service: 'orders', env: 'staging' }],
          targetEnv: 'staging', currentSha: stepPercent === 5 ? baseline.gitSha : gitSha, rollbackSha: baseline.gitSha,
          currentStepPercent, stepPercent, ttlSeconds: 300, sqlDiff: [],
          attestation: { service: 'orders', protectedDefaultBranch: true, gitSha, imageDigest,
            buildUrl: 'https://e2e.invalid/staging/' + gitSha },
        };
        const frozen = expected(plan);
        const verifier = independent(frozen, 'V2');
        const batch = buildContainerReleaseBatch(plan);
        let calls = 0;
        const transport = new HttpJumpServerTransport({ ...config, action: 'wave-0', rollbackSha: baseline.gitSha,
          targetDigests: new Map(frozen.items.map(item => [item.effectId, digest(item)])),
          expectedArtifacts: new Map(frozen.items.map(item => [item.effectId, imageDigest])),
          fetch(url, init) {
            calls++;
            if (init?.method === 'POST' && JSON.parse(String(init.body)).parameters.jms_action === 'wave-0') publishes++;
            return noRedirect(url, init);
          },
        });
        const contract = owner(plan);
        const blocked = new JumpServerAdapter(plan, transport, { windows: [{ name: 'always', timezone: 'UTC',
          cron: '* * * * *', durationMinutes: 2, allowEmergency: false }] });
        assert.throws(() => blocked.executionContract(contract), { message: 'RELEASE_FROZEN' });
        check(calls === 0, 'FROZEN_TRANSPORT_USED');
        const adapter = new JumpServerAdapter(plan, transport, { windows: [] });
        const gateway = new ProtectedEffectGateway({ clearinghouse, killSwitch, adapter, verifier,
          contract: adapter.executionContract(contract), issueAudienceMaxClassification: 'internal' });
        const grant = validateExactApproval({ ...fingerprints(frozen), tier: 'T3-B',
          approvers: [{ id: 'e2e-staging-fixture', isBot: false, independent: true }],
          expiresAt: new Date(Date.now() + 300_000).toISOString() }, batch);
        await clearinghouse.issueGrant(grant);
        const receipt = await gateway.executeGrant({ grantId: grant.grantId, batch });
        const c = receipt.coverage;
        const prior = stepPercent === 5 ? 0 : 1;
        check(receipt.settled && c?.complete && c.expected === 2 && c.confirmedHere === 2 - prior &&
          c.verifiedPrior === prior && publishes === 1, 'WAVE_COVERAGE_FAILED');
        const p = await probeCanary(config.probeUrl, { auth: config.probeAuth, fetch: noRedirect });
        check(p.gitSha === gitSha && p.imageDigest === imageDigest && p.stepPercent === stepPercent &&
          evaluateCanaryProbe(policy, p).healthy, 'WAVE_PROBE_FAILED');
        coverage.push({ stepPercent, confirmedHere: c.confirmedHere, verifiedPrior: c.verifiedPrior, complete: c.complete });
      }
      return { waves: coverage, publishes, freezeCalls: 0 };
    } finally {
      const job = await rollback(restore, baseline);
      await restored(env, 'staging', baseline, restore, job);
    }
  });
}

export async function release(env: Environment) {
  // Bind both templates before injecting a fault or submitting any rollback.
  const canary = target(env, env.faultEnv);
  const staging = target(env, 'staging');
  const before = await captureProbeBaselines(env.probes, env.probeToken);
  const fault = before[env.faultEnv];
  clean(fault);
  clean(before.staging);
  check(before.staging.stepPercent === 100, 'STAGING_NOT_AT_BASELINE');
  const start = performance.now();
  const protectionEpoch = await canaryFault(env, fault, canary);
  const switched = performance.now();
  const result = await waves(env, before.staging, staging);
  const wavesMs = Math.ceil(performance.now() - switched);
  assertProbeBaselinesRestored(before, await captureProbeBaselines(env.probes, env.probeToken));
  return { protectionEpoch, ...result, restored: true, canaryMs: Math.ceil(switched - start), wavesMs };
}
