import { z } from 'zod';
import type { Attempt, EffectClearinghouse, Grant, Receipt } from '../clearinghouse/src/index.ts';
import type { ShrinkOnlyKillSwitch } from '../effects/src/kill-switch.ts';
import type { Partition } from '../channels/colleague.ts';
import type { ArtifactStore } from './artifact-store.ts';
import { ancestorScopes, visible } from './connectors/types.ts';
import { condition, crossed, type Condition } from './connectors/deploy.ts';
import { inspect, plan, policy, type Registration } from './connectors/registry.ts';
import { baseline, evidence, snapshot, type Evidence, type Target } from './connectors/target.ts';
import { canonical, changeLimit, code, digest, Seals, type SealLockLease } from './seal.ts';
import type { ExecutorService } from './service.ts';
import { dispatch, grantFor, targetDigest, type ApprovalLocation, type Authority,
  type PreparedChange, type Result, type Thread, type Vote } from './change.ts';

type Ledger = Pick<EffectClearinghouse, 'issueGrant' | 'revokeGrant' | 'getGrant' | 'getAttempt' | 'activeAttempt' |
  'reserveAndAcquireEpoch' | 'markMayHaveApplied' | 'markAborted' | 'settleAttempt' | 'latestReceipt' | 'assertAvailable'> &
  Partial<Pick<EffectClearinghouse, 'currentPolicyEpoch'>>;
type Options = {
  artifactStore?: ArtifactStore;
  policyEvaluator?: (c: PreparedChange) => Promise<
    { allowed: true; minApprovers: number; eligibleApprovers: readonly string[]; requiresHuman?: boolean } |
    { allowed: false; reason: string }>;
};
type VoteResult = { approvedCount: number; requiredCount: number } & ({ ready: false } | { ready: true; grantId: string });
const blocked = (execution: Result['execution']): Result => ({ execution, delivery: 'blocked' });
const expired = (c: PreparedChange) => !(Date.parse(c.expiresAt) > Date.now());
type Rollback = { readonly forwardChangeId: string; readonly condition: Condition };
type ReadMetrics = (rule: Readonly<Condition>, authorizedAt: number, now: number) => unknown;
const isRollback = (c: PreparedChange): c is PreparedChange & Rollback =>
  'forwardChangeId' in c && !!c.condition;

// The trusted executor evaluates the sealed rollback condition. Native adapters receive
// their ordinary fenced CAS request. Proofs must cover that exact wire representation.
function targetRequest(c: PreparedChange, vote: Vote, epoch: number) {
  return dispatch(isRollback(c) ? { ...c, condition: undefined } : c, vote, epoch);
}

const cohort = (changes: readonly PreparedChange[]) => {
  const minApprovers = Math.max(...changes.map(c => c.minApprovers ?? 1));
  const eligibleApprovers = [...new Set(changes[0].eligibleApprovers)].filter(id =>
    changes.every(c => c.eligibleApprovers?.includes(id)));
  if (!Number.isSafeInteger(minApprovers) || minApprovers < 1 || eligibleApprovers.length < minApprovers)
    throw Error('INSUFFICIENT_ELIGIBLE_APPROVERS');
  return { minApprovers, eligibleApprovers, requiresHuman: changes.some(c => c.requiresHuman) };
};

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
    const candidate = (c.payload as { candidate?: unknown })?.candidate;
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
    return cohort([await this.tighten(c)]);
  }

  private async assertScopesNotHeld(resourceScope: string, expectedEpoch?: number): Promise<number> {
    // Tighten-only: a hold on any parent scope (project or project:env) blocks finer resource scopes.
    for (const parent of ancestorScopes(resourceScope)) {
      await this.stop.assertNotHeld(parent);
    }
    return this.stop.assertNotHeld(resourceScope, expectedEpoch);
  }

  private async freeze(id: string, owner: Partition, operation: string, input: unknown, rollback?: Rollback): Promise<PreparedChange> {
    const { policy: p, origin, endpoint } = this.resolve(owner, operation);
    const scoped = endpoint.forCandidate?.(input) ?? endpoint;
    const live = baseline.parse(await scoped.read());
    const proposal = scoped.plan ? await scoped.plan(input, live) : plan(p, input, live);
    if (rollback && proposal.units !== 1) throw Error('UNITS_MISMATCH');
    if (Buffer.byteLength(canonical(proposal)) > (p.action.kind === 'git' || p.action.kind === 'adapter'
      ? changeLimit - 16384 : 48 * 1024)) throw Error('PREVIEW_LIMIT');
    const protectionEpoch = await this.assertScopesNotHeld(p.resourceScope);
    const payloadDigest = digest(proposal.payload);
    const { resourceScope, target, budgetKey } = p;
    const effectId = digest([resourceScope, target, operation, live.version, payloadDigest]);
    const authorizedTargetsDigest = digest([resourceScope, target, budgetKey,
      ...(p.callerProjects && !p.cumulativeBudget ? [id] : [])]);
    return this.tighten({
      ...proposal, ...rollback, id, owner, operation, target, resourceScope, authorizedTargetsDigest, effectId,
      payloadDigest, protectionEpoch, expectedVersion: live.version, baselineDigest: snapshot(live),
      policyDigest: digest([p, origin]), stop: live.stop, unknowns: p.unknowns,
      level: p.level, resourceKeys: p.resourceKeys, expiresAt: new Date(Date.now() + p.ttlSeconds * 1000).toISOString(),
    });
  }

  protected get artifactStore() { return this.options.artifactStore; }

  async prepare(owner: Partition, operation: string, input: unknown): Promise<PreparedChange> {
    const c = await this.freeze(code(), structuredClone(owner), operation, structuredClone(input));
    await this.seals.putAsync(c.id + '.change', c);
    return this.changeAsync(c.id);
  }

  async prepareRollback(owner: Partition, forwardChangeId: string, anchorCandidate: unknown, cond: Condition) {
    const rollback = { forwardChangeId, condition: condition.parse(cond) };
    const candidate = structuredClone(anchorCandidate);
    const forward = await this.changeAsync(forwardChangeId);
    if (digest(owner) !== digest(forward.owner)) throw Error('OUT_OF_SCOPE');
    const { action } = this.current(forward).policy;
    if (action.kind !== 'adapter' || action.effect !== 'write' || !action.rollbackOperation)
      throw Error('ROLLBACK_NOT_CONFIGURED');
    const { policy: p, origin } = this.resolve(forward.owner, action.rollbackOperation);
    if (p.action.kind !== 'adapter' || p.action.effect !== 'write' || p.resourceScope !== forward.resourceScope ||
        p.action.binding !== action.binding || p.action.resourceType !== action.resourceType ||
        action.rollbackAdapterId && p.action.adapterId !== action.rollbackAdapterId)
      throw Error('ADAPTER_BINDING_MISMATCH');
    if (p.action.units !== 1) throw Error('UNITS_MISMATCH');
    const c = await this.freeze(code(), forward.owner, action.rollbackOperation, candidate, rollback);
    if (c.policyDigest !== digest([p, origin])) throw Error('POLICY_CHANGED');
    await this.seals.putAsync(c.id + '.change', c);
    const sealed = await this.changeAsync(c.id);
    if (!isRollback(sealed)) throw Error('CORRUPT_CHANGE');
    return sealed;
  }

  private validateChange(id: string, c: PreparedChange) {
    if (c.id !== id || Object.hasOwn(c, 'steps') || digest(c.payload) !== c.payloadDigest)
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
      this.checkDelegation(c);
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
      closePartial: effectId => this.closePartial(effectId),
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

  private async issue(c: PreparedChange, vote: Vote, lease?: SealLockLease) {
    const epoch = (await this.ledger.currentPolicyEpoch?.())?.policyEpoch;
    if (epoch && epoch > 0) vote.policyEpoch = epoch;
    const grant = grantFor(c, await this.threadAsync(c.id), vote);
    lease?.assertHeld();
    await this.seals.putAsync(c.id + '.vote', vote);
    try {
      lease?.assertHeld();
      await this.ledger.issueGrant(grant);
    }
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
    return this.seals.voting(id, async lease => {
      const c = await this.changeAsync(id);
      const { eligibleApprovers, minApprovers } = await this.requirements(c);
      const approver = await this.human(c, source, eligibleApprovers);
      const prior = await this.votesAsync(id);
      if (prior.some(v => v.approver === approver || v.source === source)) throw Error('DUPLICATE_APPROVER');
      if (await this.votedAsync(id)) throw Error('ALREADY_DECIDED');
      for (const v of prior) if (v.approver !== await this.human(c, v.source, eligibleApprovers)) throw Error('INELIGIBLE');
      const votes = await this.seals.appendVoteAsync(id, { approver, source, authorizedAt: Date.now() }, lease);
      const count = { approvedCount: votes.length, requiredCount: minApprovers };
      if (votes.length < minApprovers) return { ready: false, ...count };
      const notes = votes.map(v => {
        try { return z.int().positive().parse(JSON.parse(v.source).id); }
        catch { return digest([id, v.source]); }
      }).sort();
      const grantId = await this.issue(c, { ...votes[0], authorizedAt: votes.at(-1)!.authorizedAt,
        approver: votes.map(v => v.approver).join(','), approvalNoteRef: digest([c.owner.permissionDomain, notes]) }, lease);
      return { ready: true, grantId, ...count };
    });
  }

  private async delegated(c: PreparedChange) {
    const { policy: p } = this.current(c);
    const rules = await this.tighten(c);
    if (!p.delegatedAutoApprove || rules.minApprovers !== 1 || rules.requiresHuman ||
        p.approvers.some(id => !rules.eligibleApprovers?.includes(id))) throw Error('POLICY_NOT_DELEGATED');
  }

  private checkDelegation(step: PreparedChange) {
    const state = step.payload as Record<string, unknown>;
    if (step.delegateReady === false || state.delegateReady === false) throw Error('MERGE_BLOCKED');
  }

  async authorizeByPolicy(id: string, policyRef: string) {
    return this.seals.voting(id, async lease => {
      const c = await this.changeAsync(id);
      if (await this.votedAsync(id) || (await this.votesAsync(id)).length || expired(c) ||
          await this.seals.hasAsync(id + '.stale') || !policyRef.trim() || Buffer.byteLength(policyRef) > 240)
        throw Error('INVALID_POLICY_GRANT');
      await this.delegated(c);
      const { endpoint } = this.current(c);
      if (snapshot(await endpoint.read()) !== c.baselineDigest) throw Error('STALE');
      this.checkDelegation(c);
      if (!await this.boundAsync(id)) {
        lease?.assertHeld();
        await this.bindAsync(id, c.owner, 'policy:' + policyRef, 0);
      }
      return this.issue(c, { policyRef, approver: 'policy:' + policyRef, source: policyRef, authorizedAt: Date.now() }, lease);
    });
  }

  private async preflight(c: PreparedChange, vote: Vote, grant: Grant, target: Target, readMetrics?: ReadMetrics) {
    const active = await this.ledger.getGrant(grant.grantId);
    const epoch = (await this.ledger.currentPolicyEpoch?.())?.policyEpoch;
    if (active.revoked || Object.entries(grant).some(([key, value]) => canonical(active[key as keyof Grant]) !== canonical(value)) ||
        (epoch || undefined) !== grant.policyEpoch)
      throw Error('GRANT_MISMATCH');
    if (vote.policyRef) {
      await this.delegated(c);
      this.checkDelegation(c);
    } else {
      const required = await this.requirements(c);
      const votes = await this.votesAsync(c.id);
      if (votes.length < required.minApprovers || vote.approver !== votes.map(v => v.approver).join(',')) throw Error('STALE');
      for (const v of votes) if (await this.human(c, v.source, required.eligibleApprovers) !== v.approver) throw Error('STALE');
    }
    let metrics: unknown;
    if (isRollback(c)) {
      this.current(await this.changeAsync(c.forwardChangeId));
      try { metrics = await readMetrics?.(c.condition, vote.authorizedAt, Date.now()); }
      catch { metrics = undefined; }
    }
    const live = await target.read();
    if (snapshot(live) !== c.baselineDigest) throw Error('STALE');
    await this.assertScopesNotHeld(c.resourceScope, c.protectionEpoch);
    if (expired(c)) throw Error('EXPIRED');
    return !c.condition || crossed(c.condition, isRollback(c) ? metrics : live.metrics, vote.authorizedAt, Date.now());
  }

  commit(id: string, grantId: string): Promise<Result> {
    return this.commitOnce(id, grantId);
  }

  // Poll again only on waiting. Both preflights require fresh, closed windows.
  static runPreAuthorizedRollback(executor: Executor, rollbackChangeId: string, grantId: string, readMetrics: ReadMetrics) {
    if (typeof readMetrics !== 'function') return Promise.resolve(blocked('waiting'));
    return executor.commitOnce(rollbackChangeId, grantId, readMetrics);
  }

  private async commitOnce(id: string, grantId: string, readMetrics?: ReadMetrics): Promise<Result> {
    let c: PreparedChange, vote: Vote, grant: Grant, target: Target;
    try {
      c = await this.changeAsync(id);
      if (readMetrics && !isRollback(c)) return blocked('stale');
      vote = await this.seals.getAsync<Vote>(id + '.vote');
      grant = grantFor(c, await this.threadAsync(id), vote);
      if (grantId !== grant.grantId) return blocked('stale');
      target = this.current(c).endpoint;
    } catch { return blocked('stale'); }
    const { resourceScope, effectId, units } = c;
    try {
      this.ledger.assertAvailable();
      if (await this.ledger.getAttempt(id)) return this.status(id);
      if (isRollback(c) && await this.seals.hasAsync(id + '.stale')) return this.status(id);
    } catch { return blocked('unknown'); }
    try {
      if (!await this.preflight(c, vote, grant, target, readMetrics)) return blocked('waiting');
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
          resourceKeys: c.resourceKeys, intentDigest: c.payloadDigest });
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
      if (digest(await this.changeAsync(id)) !== digest(c) || !await this.preflight(c, vote, grant, target, readMetrics))
        throw Error('DRIFT');
    } catch {
      try { await this.ledger.markAborted(id, 'DRIFT'); }
      catch { return blocked('unknown'); }
      return blocked('stale');
    }
    try {
      await this.ledger.markMayHaveApplied(id, epoch, binding);
      this.ledger.assertAvailable();
      await target.send(targetRequest(c, vote, epoch));
    } catch { return blocked('unknown'); }
    return this.reconcile(effectId);
  }

  async status(id: string): Promise<Result> {
    try {
      const c = await this.changeAsync(id);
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
    return this.reconcile(c.effectId);
  }

  async advanceAuthorized(id: string, grantId: string): Promise<Result> {
    return this.commit(id, grantId);
  }

  async lookupOnly(effectId: string): Promise<Result> {
    return this.lookup(effectId, false);
  }

  async reconcile(effectId: string): Promise<Result> {
    return this.lookup(effectId, true);
  }

  private async lookup(effectId: string, expirePrepared: boolean): Promise<Result> {
    try {
      const a = await this.ledger.activeAttempt(effectId);
      if (!a) return blocked('unknown');
      const id = a.attemptId;
      const c = await this.changeAsync(id);
      const vote = await this.seals.getAsync<Vote>(id + '.vote');
      if (c.effectId !== effectId || grantFor(c, await this.threadAsync(id), vote).grantId !== a.grantId)
        throw Error('BINDING_MISMATCH');
      if (expirePrepared && a.state === 'PREPARED' && expired(c)) await this.ledger.markAborted(id, 'EXPIRED');
      if (a.state !== 'MAY_HAVE_APPLIED' && a.state !== 'PARTIAL') return this.status(id);
      return await this.settle(c, vote, a);
    } catch { return blocked('unknown'); }
  }

  async closePartial(effectId: string): Promise<Result> {
    try {
      const a = await this.ledger.activeAttempt(effectId);
      if (!a || a.effectId !== effectId) return blocked('unknown');
      const c = await this.changeAsync(a.attemptId);
      const vote = await this.seals.getAsync<Vote>(c.id + '.vote');
      if (c.effectId !== effectId) return blocked('unknown');
      if (grantFor(c, await this.threadAsync(c.id), vote).grantId !== a.grantId) return blocked('unknown');
      if (a.state !== 'PARTIAL') return await this.status(c.id);

      const proof = await this.verifiedProof(c, vote, a);
      if (proof.applied < a.appliedCount) return blocked('unknown');
      const outcome = proof.applied === c.units ? 'CONFIRMED' : 'CLOSED_WITH_REMAINDER';
      const { receipt, output } = await this.recordSettlement(c, a, proof, outcome);
      return await this.result(c, receipt, { ...a, ...output });
    } catch { return blocked('unknown'); }
  }

  private async verifiedProof(c: PreparedChange, vote: Vote, a: Attempt) {
    const { effectId } = c;
    const proof = evidence.parse(await this.current(c).endpoint.lookup(effectId));
    if (proof.effectId !== effectId || proof.requestDigest !== digest(targetRequest(c, vote, a.fencingEpoch)) ||
        (proof.result === 'applied') !== (proof.applied > 0) || proof.applied > c.units)
      throw Error('INVALID_PROOF');
    return proof;
  }

  private async settle(c: PreparedChange, vote: Vote, a: Attempt): Promise<Result> {
    const proof = await this.verifiedProof(c, vote, a);
    const outcome = !proof.applied ? 'PROVEN_NO_EFFECT' : proof.applied === c.units ? 'CONFIRMED' : 'PARTIAL';
    if (a.state === 'PARTIAL' && outcome !== 'CONFIRMED') return this.status(c.id);
    const { receipt, output } = await this.recordSettlement(c, a, proof, outcome);
    return this.result(c, receipt, { ...a, ...output });
  }

  private async recordSettlement(c: PreparedChange, a: Attempt, proof: Evidence, outcome: Receipt['outcome']) {
    const { effectId } = c;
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
    return { receipt, output };
  }

  private async output(step: PreparedChange, a: Attempt, receipt: Receipt) {
    if (receipt.outcome !== 'CONFIRMED') return {};
    const key = step.effectId + '.output';
    const data = a.verifiedOutput && a.outputDigest ? a
      : await this.seals.hasAsync(key)
        ? await this.seals.getAsync<Pick<Result, 'verifiedOutput' | 'outputDigest'>>(key)
        : undefined;
    if (!data?.verifiedOutput || !data.outputDigest) {
      if (receipt.outputDigest || a.outputDigest || a.verifiedOutput) throw Error('MISSING_STEP_OUTPUT');
      return {};
    }
    const { verifiedOutput, outputDigest } = data;
    const vote = await this.seals.getAsync<Vote>(step.id + '.vote');
    if (receipt.outputDigest && receipt.outputDigest !== outputDigest ||
        digest({ effectId: step.effectId, requestDigest: digest(targetRequest(step, vote, a.fencingEpoch)),
          verifiedOutput, evidenceDigest: receipt.evidenceDigest }) !== outputDigest) throw Error('OUTPUT_MISMATCH');
    return { verifiedOutput, outputDigest };
  }

  private async result(c: PreparedChange, receipt: Receipt, attempt: Attempt): Promise<Result> {
    const execution = receipt.outcome === 'CONFIRMED' ? 'confirmed' : receipt.outcome === 'PROVEN_NO_EFFECT'
      ? receipt.evidenceSummary === 'stale' ? 'stale' : 'failed' : 'partial';
    if (receipt.evidenceSummary.startsWith('CONCURRENT_TARGET_ADVANCE:'))
      return { ...blocked('partial'), receipt };
    const recovered = execution === 'confirmed' && await this.current(c).endpoint
      .healthy(c.effectId, (await this.seals.getAsync<Vote>(c.id + '.vote')).authorizedAt).catch(() => false);
    return { execution, delivery: recovered === true ? 'done' : 'blocked', receipt, ...await this.output(c, attempt, receipt) };
  }
}

export const runPreAuthorizedRollback = Executor.runPreAuthorizedRollback;
