import { z } from 'zod';
import type { Attempt, EffectClearinghouse, Grant, Receipt } from '../clearinghouse/src/index.ts';
import type { ShrinkOnlyKillSwitch } from '../effects/src/kill-switch.ts';
import type { Partition } from '../channels/colleague.ts';
import type { ArtifactStore } from './artifact-store.ts';
import { classification, visible } from './connectors/types.ts';
import { crossed } from './connectors/deploy.ts';
import { inspect, plan, policy, type Registration } from './connectors/registry.ts';
import { baseline, evidence, snapshot, type Target } from './connectors/target.ts';
import { containsValueBindings, resolveValueBindings, type PriorStepFact } from './plan.ts';
import { canonical, changeLimit, code, digest, Seals } from './seal.ts';
import type { ExecutorService } from './service.ts';
import { dispatch, grantFor, targetDigest, type ApprovalLocation, type Authority, type CompositePreparedStep,
  type PreparedChange, type Result, type Thread, type Vote } from './change.ts';

type Ledger = Pick<EffectClearinghouse, 'issueGrant' | 'revokeGrant' | 'getGrant' | 'getAttempt' | 'activeAttempt' |
  'reserveAndAcquireEpoch' | 'markMayHaveApplied' | 'markAborted' | 'settleAttempt' | 'latestReceipt' | 'assertAvailable'> &
  Partial<Pick<EffectClearinghouse, 'currentPolicyEpoch' | 'prepareAttempt' | 'getReservation' | 'releaseReservation'>>;
type Options = {
  artifactStore?: ArtifactStore;
  policyEvaluator?: (c: PreparedChange) => Promise<
    { allowed: true; minApprovers: number; eligibleApprovers: readonly string[]; requiresHuman?: boolean } |
    { allowed: false; reason: string }>;
};
type VoteResult = { approvedCount: number; requiredCount: number } & ({ ready: false } | { ready: true; grantId: string });
const blocked = (execution: Result['execution']): Result => ({ execution, delivery: 'blocked' });
const expired = (c: PreparedChange) => !(Date.parse(c.expiresAt) > Date.now());
const composite = z.strictObject({
  steps: z.array(z.strictObject({ operation: z.string().min(1), candidate: z.unknown() })).min(2).max(6),
  businessKey: z.string().trim().min(1).refine(key => Buffer.byteLength(key) <= 512).optional(),
});
const advanced = (r: Receipt) => r.evidenceSummary.startsWith('CONCURRENT_TARGET_ADVANCE:');
const cohort = (changes: readonly PreparedChange[]) => {
  const minApprovers = Math.max(...changes.map(c => c.minApprovers ?? 1));
  const eligibleApprovers = [...new Set(changes[0].eligibleApprovers)].filter(id =>
    changes.every(c => c.eligibleApprovers?.includes(id)));
  if (!Number.isSafeInteger(minApprovers) || minApprovers < 1 || eligibleApprovers.length < minApprovers)
    throw Error('INSUFFICIENT_ELIGIBLE_APPROVERS');
  return { minApprovers, eligibleApprovers, requiresHuman: changes.some(c => c.requiresHuman) };
};
function parts(c: PreparedChange): PreparedChange[] {
  return c.steps?.map(step => ({ ...step, id: c.id, owner: c.owner, expiresAt: c.expiresAt })) ?? [c];
}

export class Executor {
  private readonly registry = new Map<string, Registration>();

  constructor(private readonly seals: Seals, private readonly ledger: Ledger,
    private readonly stop: Pick<ShrinkOnlyKillSwitch, 'assertNotHeld'>, registrations: Registration[],
    private readonly verify: Authority, private readonly options: Options = {}) {
    for (const { policy: raw, endpoint, origin } of registrations) {
      const spec = policy.parse(raw);
      if (!origin || this.registry.has(spec.operation)) throw Error('DUPLICATE_OPERATION');
      this.registry.set(spec.operation, { policy: spec, endpoint, origin });
    }
  }

  protected registered() { return [...this.registry.values()]; }

  private scoped(owner: Partition) {
    return this.registered().filter(({ policy: p }) => p.domain === owner.permissionDomain &&
      (p.project === String(owner.projectId) || p.callerProjects?.includes(String(owner.projectId))));
  }

  available(owner: Partition) {
    return this.scoped(owner).filter(({ policy: p }) => visible(p.level, owner.audience));
  }

  private resolve(owner: Partition, operation: string) {
    // A channel proposal may require a separate, narrower approval audience. Never expose its read endpoint to the Lab.
    const regs = owner.channel !== 'cli' ? this.scoped(owner) : this.available(owner);
    const reg = regs.find(r => r.policy.operation === operation);
    if (!reg) throw Error('OUT_OF_SCOPE');
    return reg;
  }

  private current(c: PreparedChange) {
    const { policy, endpoint, origin } = this.resolve(c.owner, c.operation);
    if (c.policyDigest !== digest([policy, origin])) throw Error('POLICY_CHANGED');
    const candidate = (c.payload as { candidate?: unknown })?.candidate ?? c.resolvedCandidate;
    if (c.hasBindings && !c.lateBound) return { policy, endpoint };
    return { policy, endpoint: endpoint.forCandidate?.(candidate) ?? endpoint };
  }

  private async tighten(c: PreparedChange): Promise<PreparedChange> {
    const { policy: p } = this.current(c);
    const base = { ...c, minApprovers: Math.max(p.minApprovers ?? 1, c.minApprovers ?? 1),
      eligibleApprovers: p.approvers.filter(id => !c.eligibleApprovers || c.eligibleApprovers.includes(id)) };
    const res = await this.options.policyEvaluator?.(structuredClone(base));
    if (res && !res.allowed) throw Error(res.reason);
    return { ...c, ...cohort(res ? [base, { ...c, ...res }] : [base]) };
  }

  private async requirements(c: PreparedChange) {
    return cohort(await Promise.all(parts(c).map(step => this.tighten(step))));
  }

  private async freeze(id: string, owner: Partition, operation: string, input: unknown): Promise<PreparedChange> {
    const { policy: p, origin, endpoint } = this.resolve(owner, operation);
    const scoped = endpoint.forCandidate?.(input) ?? endpoint;
    const live = baseline.parse(await scoped.read());
    const proposal = scoped.plan ? await scoped.plan(input, live) : plan(p, input, live);
    if (Buffer.byteLength(canonical(proposal)) > (p.action.kind === 'git' || p.action.kind === 'adapter'
      ? changeLimit - 16384 : 48 * 1024)) throw Error('PREVIEW_LIMIT');
    const protectionEpoch = await this.stop.assertNotHeld(p.resourceScope);
    const payloadDigest = digest(proposal.payload);
    const { resourceScope, target, budgetKey } = p;
    const effectId = digest([resourceScope, target, operation, live.version, payloadDigest]);
    const authorizedTargetsDigest = digest([resourceScope, target, budgetKey, ...(p.callerProjects ? [live.version] : [])]);
    return this.tighten({
      ...proposal, id, owner, operation, target, resourceScope, authorizedTargetsDigest, effectId,
      payloadDigest, protectionEpoch, expectedVersion: live.version, baselineDigest: snapshot(live),
      policyDigest: digest([p, origin]), stop: live.stop, unknowns: p.unknowns,
      level: p.level, resourceKeys: p.resourceKeys, expiresAt: new Date(Date.now() + p.ttlSeconds * 1000).toISOString(),
    });
  }

  protected get artifactStore() { return this.options.artifactStore; }

  async prepare(owner: Partition, operation: string, input: unknown): Promise<PreparedChange> {
    if (operation === 'composite') return this.prepareComposite(owner, input);
    const c = await this.freeze(code(), structuredClone(owner), operation, structuredClone(input));
    await this.seals.putAsync(c.id + '.change', c);
    return this.changeAsync(c.id);
  }

  async prepareComposite(owner: Partition, input: unknown) {
    const { steps: specs, businessKey } = composite.parse(structuredClone(input));
    owner = structuredClone(owner);
    const id = code();
    const changes: PreparedChange[] = [];
    for (const [i, { operation, candidate }] of specs.entries()) {
      if (operation === 'composite') throw Error('NESTED_COMPOSITE');
      if (!containsValueBindings(candidate, i)) {
        changes.push(await this.freeze(id, owner, operation, candidate));
        continue;
      }
      const { policy: p, origin } = this.resolve(owner, operation);
      const { target, resourceScope, budgetKey } = p;
      // Identical templates recur across releases. Bind their seals to the approved causal prefix, never to a grant ID.
      const payload = { $template: candidate, priorEffects: changes.map(step => step.effectId) };
      const expectedVersion = 'late-bound:' + i;
      const payloadDigest = digest(payload);
      changes.push(await this.tighten({
        id, owner, operation, target, resourceScope, expectedVersion, payload, payloadDigest,
        candidateTemplate: candidate, hasBindings: true,
        effectId: digest([resourceScope, target, operation, expectedVersion, payloadDigest]),
        units: p.action.kind === 'adapter' ? p.action.units : 1,
        protectionEpoch: await this.stop.assertNotHeld(resourceScope),
        baselineDigest: digest({ operation, target, expectedVersion }), policyDigest: digest([p, origin]),
        authorizedTargetsDigest: digest([resourceScope, target, budgetKey, expectedVersion]),
        impact: '仅使用前序步骤已核实的结果和执行记录。', stop: '前提不符就停止。', unknowns: p.unknowns,
        level: p.level, resourceKeys: p.resourceKeys, expiresAt: new Date(Date.now() + p.ttlSeconds * 1000).toISOString(),
      }));
    }
    const steps: CompositePreparedStep[] = changes.map(({ id, owner, ...step }, stepOrdinal) => ({ ...step, stepOrdinal }));
    if (new Set(steps.map(s => s.effectId)).size !== steps.length) throw Error('DUPLICATE_EFFECT');
    const payload = steps.map(s => ({ operation: s.operation, payloadDigest: s.payloadDigest }));
    const resourceScope = steps.every(s => s.resourceScope === steps[0].resourceScope) ? steps[0].resourceScope :
      'composite:' + owner.permissionDomain;
    const c: PreparedChange = {
      id, owner, steps, businessKey, operation: 'composite', target: '组合变更', resourceScope, ...cohort(changes),
      protectionEpoch: await this.stop.assertNotHeld(resourceScope),
      level: classification.options.findLast(level => steps.some(s => s.level === level)),
      units: steps.reduce((n, s) => s.units + n, 0), resourceKeys: [...new Set(steps.flatMap(s => s.resourceKeys ?? []))],
      expiresAt: steps.map(s => s.expiresAt).sort()[0], effectId: digest([id, steps.map(s => s.effectId)]),
      payload, payloadDigest: digest(payload), expectedVersion: digest(steps.map(s => s.expectedVersion)),
      baselineDigest: digest(steps.map(s => s.baselineDigest)), policyDigest: digest(steps.map(s => s.policyDigest)),
      authorizedTargetsDigest: digest(steps.map(s => s.authorizedTargetsDigest)),
      impact: '依次执行，任一步未确认就停止。', stop: [...new Set(steps.map(s => s.stop))].join('、'),
      unknowns: [...new Set(steps.map(s => s.unknowns))].join('、'),
    };
    await this.seals.putAsync(id + '.change', c);
    return this.changeAsync(id);
  }

  private validateChange(id: string, c: PreparedChange) {
    if (c.id !== id || digest(c.payload) !== c.payloadDigest || c.steps?.some(s => digest(s.payload) !== s.payloadDigest))
      throw Error('CORRUPT_CHANGE');
    return c;
  }

  change(id: string) {
    return this.validateChange(id, this.seals.get<PreparedChange>(id + '.change'));
  }

  async changeAsync(id: string) {
    return this.validateChange(id, await this.seals.getAsync<PreparedChange>(id + '.change'));
  }

  bind(id: string, owner: Partition, thread: string, root: number, approvalLocation?: ApprovalLocation) {
    const c = this.change(id);
    if (expired(c) || digest(c.owner) !== digest(owner) || !thread) throw Error('INVALID_BINDING');
    this.seals.put(id + '.thread', { id: thread, root, boundAt: Date.now(), approvalLocation });
  }

  async bindAsync(id: string, owner: Partition, thread: string, root: number, approvalLocation?: ApprovalLocation) {
    const c = await this.changeAsync(id);
    if (expired(c) || digest(c.owner) !== digest(owner) || !thread) throw Error('INVALID_BINDING');
    await this.seals.putAsync(id + '.thread', { id: thread, root, boundAt: Date.now(), approvalLocation });
  }

  thread(id: string) { return this.seals.get<Thread>(id + '.thread'); }
  threadAsync(id: string) { return this.seals.getAsync<Thread>(id + '.thread'); }
  bound(id: string) { return this.seals.has(id + '.thread'); }
  boundAsync(id: string) { return this.seals.hasAsync(id + '.thread'); }
  voted(id: string) { return this.seals.has(id + '.vote'); }
  votedAsync(id: string) { return this.seals.hasAsync(id + '.vote'); }
  votes(id: string): readonly Vote[] {
    if (this.seals.has(id + '.votes')) return this.seals.get(id + '.votes');
    if (!this.voted(id)) return [];
    const v = this.seals.get<Vote>(id + '.vote');
    return v.policyRef ? [] : [v];
  }
  async votesAsync(id: string): Promise<readonly Vote[]> {
    if (await this.seals.hasAsync(id + '.votes')) return this.seals.getAsync(id + '.votes');
    if (!await this.votedAsync(id)) return [];
    const v = await this.seals.getAsync<Vote>(id + '.vote');
    return v.policyRef ? [] : [v];
  }

  async canAutoApprove(id: string): Promise<boolean> {
    try {
      const c = await this.changeAsync(id);
      await this.delegated(c);
      return true;
    } catch { return false; }
  }

  /**
   * Returns an async `ExecutorService` view that works identically on both
   * local filesystem `Seals` and async `SealBackend` (e.g. `MysqlSealStore`).
   */
  asService(): ExecutorService {
    return {
      available: owner => this.available(owner),
      inspect: (owner, kind, operation, limits) => {
        const reg = this.available(owner).find(r => r.policy.operation === operation);
        if (!reg) throw Error('OUT_OF_SCOPE');
        return inspect(reg, kind, limits);
      },
      prepare: (owner, operation, input) => this.prepare(owner, operation, input),
      change: id => this.changeAsync(id),
      bind: (id, owner, thread, root, location) => this.bindAsync(id, owner, thread, root, location),
      thread: id => this.threadAsync(id),
      bound: id => this.boundAsync(id),
      voted: id => this.votedAsync(id),
      recordedStatus: (id, source) => this.recordedStatus(id, source),
      votes: id => this.votesAsync(id),
      authorizeVote: (id, source) => this.authorizeVote(id, source),
      authorizeByPolicy: (id, policyRef) => this.authorizeByPolicy(id, policyRef),
      authorize: (id, source) => this.authorize(id, source),
      canAutoApprove: id => this.canAutoApprove(id),
      commit: (id, grantId) => this.commit(id, grantId),
      status: id => this.status(id),
      advance: id => this.advance(id),
      reconcile: effectId => this.reconcile(effectId),
      lookupOnly: effectId => this.lookupOnly(effectId),
    };
  }

  private async human(c: PreparedChange, source: string, eligible: readonly string[], mode?: 'redelivery') {
    const who = await this.verify(c, await this.threadAsync(c.id), source, mode);
    if (!eligible.includes(who) || (!mode && (expired(c) || await this.seals.hasAsync(c.id + '.stale')))) throw Error('INELIGIBLE');
    return who;
  }

  async recordedStatus(id: string, source: string) {
    const c = await this.changeAsync(id);
    const vote = (await this.votesAsync(id)).find(v => v.source === source);
    if (!vote || vote.approver !== await this.human(c, source, (await this.requirements(c)).eligibleApprovers, 'redelivery'))
      throw Error('ALREADY_DECIDED');
    return this.status(id);
  }

  private async putIfAbsent(id: string, data: unknown) {
    if (await this.seals.hasAsync(id)) return;
    try {
      await this.seals.putAsync(id, data);
    } catch (err) {
      const errnoCode = (err as NodeJS.ErrnoException)?.code;
      const errno = (err as { errno?: number })?.errno;
      if (errnoCode === 'EEXIST' || errnoCode === 'ER_DUP_ENTRY' || errno === 1062) return;
      throw err;
    }
  }

  private async issue(c: PreparedChange, vote: Vote) {
    const epoch = (await this.ledger.currentPolicyEpoch?.())?.policyEpoch;
    if (epoch && epoch > 0) vote.policyEpoch = epoch;
    const grant = grantFor(c, await this.threadAsync(c.id), vote);
    await this.seals.putAsync(c.id + '.vote', vote);
    try { await this.ledger.issueGrant(grant); }
    catch (error) {
      await this.putIfAbsent(c.id + '.stale', true);
      throw error;
    }
    return grant.grantId;
  }

  async authorize(id: string, source: string) {
    const result = await this.authorizeVote(id, source);
    if (!result.ready) throw Error('MORE_APPROVERS_REQUIRED');
    return result.grantId;
  }

  async authorizeVote(id: string, source: string): Promise<VoteResult> {
    return this.seals.voting(id, async () => {
      const c = await this.changeAsync(id);
      const { eligibleApprovers, minApprovers } = await this.requirements(c);
      const approver = await this.human(c, source, eligibleApprovers);
      const prior = await this.votesAsync(id);
      if (prior.some(v => v.approver === approver || v.source === source)) throw Error('DUPLICATE_APPROVER');
      if (await this.votedAsync(id)) throw Error('ALREADY_DECIDED');
      for (const v of prior) if (v.approver !== await this.human(c, v.source, eligibleApprovers)) throw Error('INELIGIBLE');
      const votes = await this.seals.appendVoteAsync(id, { approver, source, authorizedAt: Date.now() });
      const count = { approvedCount: votes.length, requiredCount: minApprovers };
      if (votes.length < minApprovers) return { ready: false, ...count };
      const notes = votes.map(v => {
        try { return z.int().positive().parse(JSON.parse(v.source).id); }
        catch { return digest([id, v.source]); }
      }).sort();
      const grantId = await this.issue(c, { ...votes[0], authorizedAt: votes.at(-1)!.authorizedAt,
        approver: votes.map(v => v.approver).join(','), approvalNoteRef: digest(notes) });
      return { ready: true, grantId, ...count };
    });
  }

  private async delegated(c: PreparedChange) {
    for (const step of parts(c)) {
      const { policy: p } = this.current(step);
      const rules = await this.tighten(step);
      if (!p.delegatedAutoApprove || rules.minApprovers !== 1 || rules.requiresHuman ||
          p.approvers.some(id => !rules.eligibleApprovers?.includes(id))) throw Error('POLICY_NOT_DELEGATED');
    }
  }

  private checkDelegation(step: PreparedChange) {
    const state = step.payload as Record<string, unknown>;
    if (step.delegateReady === false || state.delegateReady === false) throw Error('MERGE_BLOCKED');
  }

  async authorizeByPolicy(id: string, policyRef: string) {
    return this.seals.voting(id, async () => {
      const c = await this.changeAsync(id);
      if (await this.votedAsync(id) || (await this.votesAsync(id)).length || expired(c) ||
          await this.seals.hasAsync(id + '.stale') || !policyRef.trim() || Buffer.byteLength(policyRef) > 240)
        throw Error('INVALID_POLICY_GRANT');
      await this.delegated(c);
      for (const step of parts(c)) {
        const { endpoint } = this.current(step);
        if (step.hasBindings) continue;
        if (snapshot(await endpoint.read()) !== step.baselineDigest) throw Error('STALE');
        this.checkDelegation(step);
      }
      if (!await this.boundAsync(id)) await this.bindAsync(id, c.owner, 'policy:' + policyRef, 0);
      return this.issue(c, { policyRef, approver: 'policy:' + policyRef, source: policyRef, authorizedAt: Date.now() });
    });
  }

  private async preflight(c: PreparedChange, vote: Vote, grant: Grant, target: Target, step = c) {
    const active = await this.ledger.getGrant(grant.grantId);
    const epoch = (await this.ledger.currentPolicyEpoch?.())?.policyEpoch;
    if (active.revoked || Object.entries(grant).some(([key, value]) => canonical(active[key as keyof Grant]) !== canonical(value)) ||
        (epoch || undefined) !== grant.policyEpoch)
      throw Error('GRANT_MISMATCH');
    if (vote.policyRef) {
      await this.delegated(c);
      if (step.lateBound) await this.delegated(step);
      this.checkDelegation(step);
    } else {
      const required = step.lateBound ? cohort([{ ...c, ...await this.requirements(c) }, await this.tighten(step)]) :
        await this.requirements(c);
      const votes = await this.votesAsync(c.id);
      if (votes.length < required.minApprovers || vote.approver !== votes.map(v => v.approver).join(',')) throw Error('STALE');
      for (const v of votes) if (await this.human(c, v.source, required.eligibleApprovers, c.steps ? 'redelivery' : undefined) !== v.approver) throw Error('STALE');
    }
    const live = await target.read();
    if (snapshot(live) !== step.baselineDigest) throw Error('STALE');
    await this.stop.assertNotHeld(step.resourceScope, step.protectionEpoch);
    if (step.resourceScope !== c.resourceScope) await this.stop.assertNotHeld(c.resourceScope, c.protectionEpoch);
    if (expired(c)) throw Error('EXPIRED');
    return !step.condition || crossed(step.condition, live.metrics, vote.authorizedAt, Date.now());
  }

  async commit(id: string, grantId: string): Promise<Result> {
    let c: PreparedChange, vote: Vote, grant: Grant, target: Target;
    try {
      c = await this.changeAsync(id);
      vote = await this.seals.getAsync<Vote>(id + '.vote');
      grant = grantFor(c, await this.threadAsync(id), vote);
      if (grantId !== grant.grantId) return blocked('stale');
      if (c.steps) return this.runComposite(c, vote, grant);
      target = this.current(c).endpoint;
    } catch { return blocked('stale'); }
    const { resourceScope, effectId, units } = c;
    try {
      this.ledger.assertAvailable();
      if (await this.ledger.getAttempt(id)) return this.status(id);
    } catch { return blocked('unknown'); }
    try {
      if (!await this.preflight(c, vote, grant, target)) return blocked('waiting');
    } catch {
      await this.putIfAbsent(id + '.stale', true);
      await this.ledger.revokeGrant(grantId).catch(() => undefined);
      return blocked('stale');
    }

    const binding = { resourceScope, grantId, reservationId: id };
    let epoch: number;
    try {
      epoch = await this.ledger.reserveAndAcquireEpoch({ ...binding, requestedBudget: units },
        { attemptId: id, effectId, targetDigest: targetDigest(c),
          resourceKeys: c.resourceKeys, businessKey: c.businessKey, intentDigest: c.payloadDigest });
    } catch (error) {
      // Another caller may own the attempt. Only that caller can abort or send.
      if (error instanceof Error && ['BUDGET_EXCEEDED', 'DUPLICATE_EFFECT', 'BUSINESS_KEY_CONFLICT',
        'PENDING_RECONCILE', 'RESOURCE_KEY_BUSY'].includes(error.message)) {
        await this.putIfAbsent(id + '.stale', 'denied');
        await this.ledger.revokeGrant(grantId).catch(() => undefined);
        return blocked('failed');
      }
      return error instanceof Error && error.message === 'GRANT_SPENT' ? this.status(id) : blocked('unknown');
    }
    try {
      if (digest(await this.changeAsync(id)) !== digest(c) || !await this.preflight(c, vote, grant, target))
        throw Error('DRIFT');
    } catch {
      try { await this.ledger.markAborted(id, 'DRIFT'); }
      catch { return blocked('unknown'); }
      return blocked('stale');
    }
    try {
      await this.ledger.markMayHaveApplied(id, epoch, binding);
      this.ledger.assertAvailable();
      await target.send(dispatch(c, vote, epoch));
    } catch { return blocked('unknown'); }
    return this.reconcile(effectId);
  }

  async status(id: string): Promise<Result> {
    try {
      const c = await this.changeAsync(id);
      if (c.steps) return this.compositeStatus(c);
      const attempt = await this.ledger.getAttempt(id);
      if (!attempt) {
        if (await this.seals.hasAsync(id + '.stale'))
          return blocked(await this.seals.getAsync(id + '.stale') === 'denied' ? 'failed' : 'stale');
        if (expired(c)) return blocked('stale');
        if (await this.votedAsync(id)) {
          const vote = await this.seals.getAsync<Vote>(id + '.vote');
          await this.ledger.getGrant(grantFor(c, await this.threadAsync(id), vote).grantId);
          if (!c.condition) return blocked('unknown');
        }
        return blocked('waiting');
      }
      if (attempt.state === 'ABORTED') return blocked('stale');
      const receipt = await this.ledger.latestReceipt(id);
      if (!receipt || receipt.attemptId !== id || receipt.resourceScope !== c.resourceScope ||
          receipt.effectId !== c.effectId || receipt.grantId !== attempt.grantId || receipt.outcome !== attempt.state)
        return blocked('unknown');
      return await this.result(c, receipt, attempt);
    } catch { return blocked('unknown'); }
  }

  async advance(id: string): Promise<Result> {
    const c = await this.changeAsync(id);
    if (!await this.votedAsync(id)) return this.status(id);
    if (c.steps) {
      const thread = await this.threadAsync(id);
      const vote = await this.seals.getAsync<Vote>(id + '.vote');
      return this.runComposite(c, vote, grantFor(c, thread, vote));
    }
    return this.reconcile(c.effectId);
  }

  async advanceAuthorized(id: string, grantId: string): Promise<Result> {
    return this.commit(id, grantId);
  }

  async lookupOnly(effectId: string): Promise<Result> {
    try {
      if (await this.seals.hasAsync(effectId + '.composite')) {
        const { id } = await this.seals.getAsync<{ id: string; grantId: string }>(effectId + '.composite');
        const c = await this.changeAsync(id);
        if (c.effectId !== effectId) throw Error('BINDING_MISMATCH');
        if (c.steps && await this.votedAsync(id)) {
          const vote = await this.seals.getAsync<Vote>(id + '.vote');
          for (const [i, step] of parts(c).entries()) {
            const a = await this.ledger.getAttempt(id + ':step:' + i);
            if (!a) break;
            if (a.state === 'MAY_HAVE_APPLIED' || a.state === 'PARTIAL') {
              await this.settle(await this.savedStep(step), vote, a);
              break;
            }
          }
        }
        return this.status(id);
      }
      const a = await this.ledger.activeAttempt(effectId);
      if (!a) return blocked('unknown');
      if (a.attemptId.includes(':step:')) {
        const c = await this.changeAsync(a.reservationId);
        const step = parts(c).find((s, i) => s.effectId === effectId && a.attemptId === c.id + ':step:' + i);
        if (!step) throw Error('BINDING_MISMATCH');
        const vote = await this.seals.getAsync<Vote>(c.id + '.vote');
        if (a.state === 'MAY_HAVE_APPLIED' || a.state === 'PARTIAL') {
          await this.settle(await this.savedStep(step), vote, a);
        }
        return this.status(c.id);
      }
      const id = a.attemptId;
      const c = await this.changeAsync(id);
      const vote = await this.seals.getAsync<Vote>(id + '.vote');
      if (c.effectId !== effectId || grantFor(c, await this.threadAsync(id), vote).grantId !== a.grantId)
        throw Error('BINDING_MISMATCH');
      if (a.state !== 'MAY_HAVE_APPLIED' && a.state !== 'PARTIAL') return this.status(id);
      return await this.settle(c, vote, a);
    } catch { return blocked('unknown'); }
  }

  async reconcile(effectId: string): Promise<Result> {
    try {
      if (await this.seals.hasAsync(effectId + '.composite')) {
        const { id, grantId } = await this.seals.getAsync<{ id: string; grantId: string }>(effectId + '.composite');
        if ((await this.changeAsync(id)).effectId !== effectId) throw Error('BINDING_MISMATCH');
        return this.commit(id, grantId);
      }
      const a = await this.ledger.activeAttempt(effectId);
      if (!a) return blocked('unknown');
      if (a.attemptId.includes(':step:')) {
        const c = await this.changeAsync(a.reservationId);
        if (!c.steps?.some(s => s.effectId === effectId && a.attemptId === c.id + ':step:' + s.stepOrdinal))
          throw Error('BINDING_MISMATCH');
        return this.commit(c.id, a.grantId);
      }
      const id = a.attemptId;
      const c = await this.changeAsync(id);
      const vote = await this.seals.getAsync<Vote>(id + '.vote');
      if (c.effectId !== effectId || grantFor(c, await this.threadAsync(id), vote).grantId !== a.grantId)
        throw Error('BINDING_MISMATCH');
      if (a.state === 'PREPARED' && expired(c)) await this.ledger.markAborted(id, 'EXPIRED');
      if (a.state !== 'MAY_HAVE_APPLIED' && a.state !== 'PARTIAL') return this.status(id);
      return await this.settle(c, vote, a);
    } catch { return blocked('unknown'); }
  }

  private async settle(c: PreparedChange, vote: Vote, a: Attempt): Promise<Result> {
    const { effectId } = c;
    const proof = evidence.parse(await this.current(c).endpoint.lookup(effectId));
    if (proof.effectId !== effectId || proof.requestDigest !== digest(dispatch(c, vote, a.fencingEpoch)) ||
        (proof.result === 'applied') !== (proof.applied > 0) || proof.applied > c.units)
      throw Error('INVALID_PROOF');
    const outcome = !proof.applied ? 'PROVEN_NO_EFFECT' : proof.applied === c.units ? 'CONFIRMED' : 'PARTIAL';
    if (a.state === 'PARTIAL' && outcome !== 'CONFIRMED') return this.status(c.id);
    const detail = proof.detail;
    const evidenceSummary = proof.result === 'applied' && detail &&
      (detail === 'PARTIAL_HOSTS' || /^CONCURRENT_TARGET_ADVANCE:[\w.-]{1,128}$/.test(detail)) ? detail : proof.result;
    const evidenceDigest = digest(proof);
    const output = outcome === 'CONFIRMED' && proof.verifiedOutput !== undefined ? {
      verifiedOutput: proof.verifiedOutput, outputDigest: digest({ effectId, requestDigest: proof.requestDigest,
        verifiedOutput: proof.verifiedOutput, evidenceDigest }),
    } : undefined;
    const receipt = await this.ledger.settleAttempt({ attemptId: a.attemptId, totalCount: c.units, outcome,
      appliedCount: proof.applied, evidenceDigest, evidenceSummary, ...output }, undefined, a);
    if (output) await this.putIfAbsent(effectId + '.output', output);
    return this.result(c, receipt, { ...a, ...output });
  }

  private async compositeStatus(c: PreparedChange): Promise<Result> {
    const id = c.id;
    let last: Result | undefined;
    for (const [i, step] of parts(c).entries()) {
      const attemptId = id + ':step:' + i;
      const a = await this.ledger.getAttempt(attemptId);
      if (!a) {
        if (await this.seals.hasAsync(id + '.stale') || expired(c)) return blocked('stale');
        return blocked(await this.votedAsync(id) ? 'unknown' : 'waiting');
      }
      if (a.state === 'ABORTED') return blocked('stale');
      const r = await this.ledger.latestReceipt(attemptId);
      if (!r || r.attemptId !== attemptId || r.effectId !== step.effectId || r.grantId !== a.grantId ||
          r.resourceScope !== c.resourceScope || r.outcome !== a.state) return blocked('unknown');
      if (advanced(r)) return { ...blocked('partial'), receipt: r };
      last = await this.result(await this.savedStep(step), r, a);
      if (last.execution !== 'confirmed') return last;
    }
    return last ?? blocked('unknown');
  }

  private async savedStep(step: PreparedChange): Promise<PreparedChange> {
    if (!step.hasBindings) return step;
    const data = await this.seals.getAsync<Pick<PreparedChange, 'payload' | 'payloadDigest' | 'expectedVersion' | 'baselineDigest' |
      'lateBound' | 'resolvedCandidate' | 'condition' | 'delegateReady'> & { changeId: string }>(step.effectId + '.resolved');
    if (data.changeId !== step.id || data.lateBound?.templateEffectId !== step.effectId ||
        data.lateBound.templatePayloadDigest !== step.payloadDigest || digest(data.payload) !== data.payloadDigest)
      throw Error('BINDING_MISMATCH');
    return { ...step, ...data };
  }

  private async materializeStep(step: PreparedChange, prior: ReadonlyMap<number, PriorStepFact>) {
    const key = step.effectId + '.resolved';
    if (!step.hasBindings || await this.seals.hasAsync(key)) return this.savedStep(step);
    const { resolved, priorOutputDigests } = resolveValueBindings(step.candidateTemplate, prior);
    const { policy: p, endpoint } = this.current(step);
    const target = endpoint.forCandidate?.(resolved) ?? endpoint;
    const live = baseline.parse(await target.read());
    const proposal = target.plan ? await target.plan(resolved, live) : plan(p, resolved, live);
    if (proposal.units !== step.units) throw Error('UNITS_MISMATCH');
    const lateBound = { templateEffectId: step.effectId, templatePayloadDigest: step.payloadDigest,
      templateVersion: step.expectedVersion, priorOutputDigests };
    await this.seals.putAsync(key, { changeId: step.id, payload: proposal.payload, payloadDigest: digest(proposal.payload),
      expectedVersion: live.version, baselineDigest: snapshot(live), lateBound, resolvedCandidate: resolved,
      condition: proposal.condition, delegateReady: proposal.delegateReady });
    return this.savedStep(step);
  }

  private async output(step: PreparedChange, a: Attempt, receipt: Receipt) {
    if (receipt.outcome !== 'CONFIRMED') return {};
    const key = step.effectId + '.output';
    const data = a.verifiedOutput && a.outputDigest ? a
      : await this.seals.hasAsync(key)
        ? await this.seals.getAsync<Pick<PriorStepFact, 'verifiedOutput' | 'outputDigest'>>(key)
        : undefined;
    if (!data?.verifiedOutput || !data.outputDigest) {
      if (receipt.outputDigest || a.outputDigest || a.verifiedOutput) throw Error('MISSING_STEP_OUTPUT');
      return {};
    }
    const { verifiedOutput, outputDigest } = data;
    const vote = await this.seals.getAsync<Vote>(step.id + '.vote');
    if (receipt.outputDigest && receipt.outputDigest !== outputDigest ||
        digest({ effectId: step.effectId, requestDigest: digest(dispatch(step, vote, a.fencingEpoch)),
          verifiedOutput, evidenceDigest: receipt.evidenceDigest }) !== outputDigest) throw Error('OUTPUT_MISMATCH');
    return { verifiedOutput, outputDigest };
  }

  private async runComposite(c: PreparedChange, vote: Vote, grant: Grant): Promise<Result> {
    const { id, resourceScope } = c;
    const binding = { reservationId: id, grantId: grant.grantId, resourceScope };
    const prior = new Map<number, PriorStepFact>();
    // A compatibility clock for ledgers without the timestamp column. Never replace a materialized request.
    const clockKey = (step: PreparedChange) => (step.hasBindings ? digest([step.effectId, 'dispatch']) : step.effectId) + '.resolved';
    const recordPrior = async (i: number, step: PreparedChange, a: Attempt, receipt: Receipt) => {
      const key = clockKey(step);
      const dispatchedAt = a.dispatchedAt ?? (await this.seals.hasAsync(key)
        ? (await this.seals.getAsync<PriorStepFact>(key)).dispatchedAt : undefined);
      prior.set(i, { effectId: step.effectId, dispatchedAt, ...await this.output(step, a, receipt) });
    };
    let epoch: number | undefined;
    let last: Result | undefined;
    const halt = async (result: Result) => {
      await this.putIfAbsent(id + '.stale', true);
      await this.ledger.revokeGrant(grant.grantId).catch(() => undefined);
      if (epoch) await this.ledger.releaseReservation?.(id, { onlyIfSettled: true });
      return result;
    };
    try {
      this.ledger.assertAvailable();
      if (!this.ledger.prepareAttempt) throw Error('COMPOSITE_LEDGER_REQUIRED');
      await this.putIfAbsent(c.effectId + '.composite', { id, grantId: grant.grantId });
      for (const [i, step] of parts(c).entries()) {
        const attemptId = id + ':step:' + i;
        const a = await this.ledger.getAttempt(attemptId);
        if (a) {
          if (a.grantId !== grant.grantId || a.effectId !== step.effectId || a.reservationId !== id ||
              a.resourceScope !== resourceScope || a.targetDigest !== targetDigest(step) || a.stepOrdinal !== i ||
              a.totalCount !== step.units || epoch && epoch !== a.fencingEpoch) throw Error('BINDING_MISMATCH');
          epoch = a.fencingEpoch;
          if (a.state === 'CONFIRMED') {
            const receipt = await this.ledger.latestReceipt(attemptId);
            if (!receipt || receipt.effectId !== step.effectId || receipt.attemptId !== attemptId ||
                receipt.grantId !== grant.grantId || receipt.outcome !== a.state || receipt.resourceScope !== resourceScope)
              return blocked('unknown');
            if (advanced(receipt)) return { ...blocked('partial'), receipt };
            const saved = await this.savedStep(step);
            await recordPrior(i, saved, a, receipt);
            if (i === c.steps!.length - 1) last = await this.result(saved, receipt, a);
            continue;
          }
          if (a.state === 'MAY_HAVE_APPLIED' || a.state === 'PARTIAL') {
            const saved = await this.savedStep(step);
            last = await this.settle(saved, vote, a);
            if (last.execution !== 'confirmed') return last;
            if (advanced(last.receipt!)) return halt({ ...blocked('partial'), receipt: last.receipt });
            await recordPrior(i, saved, a, last.receipt!);
            continue;
          }
          if (a.state !== 'PREPARED') return this.status(id);
        }
        if (await this.seals.hasAsync(id + '.stale')) return blocked('stale');
        let target: Target, materialized: PreparedChange;
        try {
          materialized = a ? await this.savedStep(step) : await this.materializeStep(step, prior);
          target = this.current(materialized).endpoint;
          if (!await this.preflight(c, vote, grant, target, materialized)) return blocked('waiting');
        } catch {
          if (a) await this.ledger.markAborted(attemptId, 'DRIFT');
          return halt(blocked('stale'));
        }
        if (!epoch) {
          try { epoch = await this.ledger.reserveAndAcquireEpoch({ ...binding, requestedBudget: c.units }); }
          catch (error) {
            if (!(error instanceof Error && error.message === 'GRANT_SPENT' && this.ledger.getReservation)) throw error;
            const r = await this.ledger.getReservation(id);
            if (r.grantId !== grant.grantId || r.resourceScope !== resourceScope || r.requestedBudget !== c.units ||
                r.state !== 'RESERVED') throw Error('BINDING_MISMATCH');
            epoch = r.fencingEpoch;
          }
        }
        if (!a) await this.ledger.prepareAttempt({ ...binding, attemptId, fencingEpoch: epoch, stepOrdinal: i,
          targetDigest: targetDigest(step), effectId: step.effectId, totalCount: step.units, resourceKeys: step.resourceKeys,
          businessKey: i === 0 ? c.businessKey : undefined, intentDigest: c.payloadDigest });
        try {
          if (digest(await this.changeAsync(id)) !== digest(c) || !await this.preflight(c, vote, grant, target, materialized)) throw Error('DRIFT');
        } catch {
          await this.ledger.markAborted(attemptId, 'DRIFT');
          return halt(blocked('stale'));
        }
        await this.ledger.markMayHaveApplied(attemptId, epoch, binding);
        this.ledger.assertAvailable();
        const sent = await this.ledger.getAttempt(attemptId);
        if (!sent || sent.state !== 'MAY_HAVE_APPLIED') return blocked('unknown');
        if (!sent.dispatchedAt) await this.putIfAbsent(clockKey(step), { dispatchedAt: new Date().toISOString() });
        this.ledger.assertAvailable();
        await target.send(dispatch(materialized, vote, epoch));
        last = await this.settle(materialized, vote, sent);
        if (last.execution !== 'confirmed') return last;
        if (advanced(last.receipt!)) return halt({ ...blocked('partial'), receipt: last.receipt });
        await recordPrior(i, materialized, sent, last.receipt!);
      }
      return last ?? blocked('unknown');
    } catch (error) {
      if (error instanceof Error && ['BUDGET_EXCEEDED', 'DUPLICATE_EFFECT', 'BUSINESS_KEY_CONFLICT',
        'PENDING_RECONCILE', 'RESOURCE_KEY_BUSY'].includes(error.message)) return halt(blocked('failed'));
      return blocked('unknown');
    }
  }

  private async result(c: PreparedChange, receipt: Receipt, attempt: Attempt): Promise<Result> {
    const execution = receipt.outcome === 'CONFIRMED' ? 'confirmed' : receipt.outcome === 'PROVEN_NO_EFFECT'
      ? receipt.evidenceSummary === 'stale' ? 'stale' : 'failed' : 'partial';
    const recovered = execution === 'confirmed' && await this.current(c).endpoint
      .healthy(c.effectId, (await this.seals.getAsync<Vote>(c.id + '.vote')).authorizedAt).catch(() => false);
    return { execution, delivery: recovered === true ? 'done' : 'blocked', receipt, ...await this.output(c, attempt, receipt) };
  }
}
