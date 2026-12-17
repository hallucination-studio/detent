import { z } from 'zod';
import type { Attempt, EffectClearinghouse, Grant, Receipt } from '../clearinghouse/src/index.ts';
import type { ShrinkOnlyKillSwitch } from '../effects/src/kill-switch.ts';
import type { Partition } from '../channels/colleague.ts';
import { classification, visible } from './connectors/types.ts';
import { crossed } from './connectors/deploy.ts';
import { plan, policy, type Registration } from './connectors/registry.ts';
import { baseline, evidence, snapshot, type Target } from './connectors/target.ts';
import { canonical, changeLimit, code, digest, Seals } from './seal.ts';
import { dispatch, grantFor, targetDigest, type ApprovalLocation, type Authority, type CompositePreparedStep,
  type PreparedChange, type Result, type Thread, type Vote } from './change.ts';

type Ledger = Pick<EffectClearinghouse, 'issueGrant' | 'revokeGrant' | 'getGrant' | 'getAttempt' | 'activeAttempt' |
  'reserveAndAcquireEpoch' | 'markMayHaveApplied' | 'markAborted' | 'settleAttempt' | 'latestReceipt' | 'assertAvailable'> &
  Partial<Pick<EffectClearinghouse, 'currentPolicyEpoch' | 'prepareAttempt' | 'getReservation' | 'releaseReservation'>>;
type Options = { policyEvaluator?: (c: PreparedChange) => Promise<
  { allowed: true; minApprovers: number; eligibleApprovers: readonly string[]; requiresHuman?: boolean } |
  { allowed: false; reason: string }> };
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
    // A GitLab proposal may require a separate, narrower approval audience. Never expose its read endpoint to the Lab.
    const regs = owner.channel === 'gitlab' ? this.scoped(owner) : this.available(owner);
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
    return cohort(await Promise.all(parts(c).map(step => this.tighten(step))));
  }

  private async freeze(id: string, owner: Partition, operation: string, input: unknown): Promise<PreparedChange> {
    const { policy: p, origin, endpoint } = this.resolve(owner, operation);
    const live = baseline.parse(await (endpoint.forCandidate?.(input) ?? endpoint).read());
    const proposal = plan(p, input, live);
    if (Buffer.byteLength(canonical(proposal)) > (p.action.kind === 'git' || p.action.kind === 'gitlab_ops'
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

  async prepare(owner: Partition, operation: string, input: unknown): Promise<PreparedChange> {
    if (operation === 'composite') return this.prepareComposite(owner, input);
    const c = await this.freeze(code(), structuredClone(owner), operation, structuredClone(input));
    this.seals.put(c.id + '.change', c);
    return this.change(c.id);
  }

  async prepareComposite(owner: Partition, input: unknown) {
    const { steps: specs, businessKey } = composite.parse(structuredClone(input));
    owner = structuredClone(owner);
    const id = code();
    const changes: PreparedChange[] = [];
    for (const { operation, candidate } of specs) {
      if (operation === 'composite') throw Error('NESTED_COMPOSITE');
      changes.push(await this.freeze(id, owner, operation, candidate));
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
    this.seals.put(id + '.change', c);
    return this.change(id);
  }

  change(id: string) {
    const c = this.seals.get<PreparedChange>(id + '.change');
    if (c.id !== id || digest(c.payload) !== c.payloadDigest || c.steps?.some(s => digest(s.payload) !== s.payloadDigest))
      throw Error('CORRUPT_CHANGE');
    return c;
  }

  bind(id: string, owner: Partition, thread: string, root: number, approvalLocation?: ApprovalLocation) {
    const c = this.change(id);
    if (expired(c) || digest(c.owner) !== digest(owner) || !thread) throw Error('INVALID_BINDING');
    this.seals.put(id + '.thread', { id: thread, root, boundAt: Date.now(), approvalLocation });
  }

  thread(id: string) { return this.seals.get<Thread>(id + '.thread'); }
  bound(id: string) { return this.seals.has(id + '.thread'); }
  voted(id: string) { return this.seals.has(id + '.vote'); }
  votes(id: string): readonly Vote[] {
    if (this.seals.has(id + '.votes')) return this.seals.get(id + '.votes');
    if (!this.voted(id)) return [];
    const v = this.seals.get<Vote>(id + '.vote');
    return v.policyRef ? [] : [v];
  }

  private async human(c: PreparedChange, source: string, eligible: readonly string[], mode?: 'redelivery') {
    const who = await this.verify(c, this.thread(c.id), source, mode);
    if (!eligible.includes(who) || (!mode && (expired(c) || this.seals.has(c.id + '.stale')))) throw Error('INELIGIBLE');
    return who;
  }

  async recordedStatus(id: string, source: string) {
    const c = this.change(id);
    const vote = this.votes(id).find(v => v.source === source);
    if (!vote || vote.approver !== await this.human(c, source, (await this.requirements(c)).eligibleApprovers, 'redelivery'))
      throw Error('ALREADY_DECIDED');
    return this.status(id);
  }

  private async issue(c: PreparedChange, vote: Vote) {
    const epoch = (await this.ledger.currentPolicyEpoch?.())?.policyEpoch;
    if (epoch && epoch > 0) vote.policyEpoch = epoch;
    const grant = grantFor(c, this.thread(c.id), vote);
    this.seals.put(c.id + '.vote', vote);
    try { await this.ledger.issueGrant(grant); }
    catch (error) {
      this.seals.put(c.id + '.stale', true);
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
      const c = this.change(id);
      const { eligibleApprovers, minApprovers } = await this.requirements(c);
      const approver = await this.human(c, source, eligibleApprovers);
      const prior = this.votes(id);
      if (prior.some(v => v.approver === approver || v.source === source)) throw Error('DUPLICATE_APPROVER');
      if (this.voted(id)) throw Error('ALREADY_DECIDED');
      for (const v of prior) if (v.approver !== await this.human(c, v.source, eligibleApprovers)) throw Error('INELIGIBLE');
      const votes = this.seals.appendVote(id, { approver, source, authorizedAt: Date.now() });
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

  async authorizeByPolicy(id: string, policyRef: string) {
    return this.seals.voting(id, async () => {
      const c = this.change(id);
      if (this.voted(id) || this.votes(id).length || expired(c) || this.seals.has(id + '.stale') ||
          !policyRef.trim() || Buffer.byteLength(policyRef) > 240) throw Error('INVALID_POLICY_GRANT');
      await this.delegated(c);
      for (const step of parts(c)) {
        const { endpoint, policy: p } = this.current(step);
        if (snapshot(await endpoint.read()) !== step.baselineDigest) throw Error('STALE');
        const state = step.payload as Record<string, unknown>;
        const action = p.action;
        if (action.kind === 'gitlab_ops' && action.op === 'merge_mr' && (!state.opened || !state.conflictFree ||
            state.draft || action.sourceBranch && action.sourceBranch !== state.sourceBranch ||
            action.targetBranch && action.targetBranch !== state.targetBranch ||
            !state.allRequiredJobsGreen && action.requireGreenPipeline !== false)) throw Error('MERGE_BLOCKED');
      }
      if (!this.bound(id)) this.bind(id, c.owner, 'policy:' + policyRef, 0);
      return this.issue(c, { policyRef, approver: 'policy:' + policyRef, source: policyRef, authorizedAt: Date.now() });
    });
  }

  private async preflight(c: PreparedChange, vote: Vote, grant: Grant, target: Target, step = c) {
    const active = await this.ledger.getGrant(grant.grantId);
    const epoch = (await this.ledger.currentPolicyEpoch?.())?.policyEpoch;
    if (active.revoked || Object.entries(grant).some(([key, value]) => canonical(active[key as keyof Grant]) !== canonical(value)) ||
        (epoch || undefined) !== grant.policyEpoch)
      throw Error('GRANT_MISMATCH');
    if (vote.policyRef) await this.delegated(c);
    else {
      const required = await this.requirements(c);
      const votes = this.votes(c.id);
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
      c = this.change(id);
      vote = this.seals.get<Vote>(id + '.vote');
      grant = grantFor(c, this.thread(id), vote);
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
      if (!this.seals.has(id + '.stale')) this.seals.put(id + '.stale', true);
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
      if (error instanceof Error && ['BUDGET_EXCEEDED', 'DUPLICATE_EFFECT', 'PENDING_RECONCILE'].includes(error.message)) {
        if (!this.seals.has(id + '.stale')) this.seals.put(id + '.stale', 'denied');
        await this.ledger.revokeGrant(grantId).catch(() => undefined);
        return blocked('failed');
      }
      return error instanceof Error && error.message === 'GRANT_SPENT' ? this.status(id) : blocked('unknown');
    }
    try {
      if (digest(this.change(id)) !== digest(c) || !await this.preflight(c, vote, grant, target))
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
      const c = this.change(id);
      if (c.steps) return this.compositeStatus(c);
      const attempt = await this.ledger.getAttempt(id);
      if (!attempt) {
        if (this.seals.has(id + '.stale')) return blocked(this.seals.get(id + '.stale') === 'denied' ? 'failed' : 'stale');
        if (expired(c)) return blocked('stale');
        if (this.voted(id)) {
          const vote = this.seals.get<Vote>(id + '.vote');
          await this.ledger.getGrant(grantFor(c, this.thread(id), vote).grantId);
          if (!c.condition) return blocked('unknown');
        }
        return blocked('waiting');
      }
      if (attempt.state === 'ABORTED') return blocked('stale');
      const receipt = await this.ledger.latestReceipt(id);
      if (!receipt || receipt.attemptId !== id || receipt.resourceScope !== c.resourceScope ||
          receipt.effectId !== c.effectId || receipt.grantId !== attempt.grantId || receipt.outcome !== attempt.state)
        return blocked('unknown');
      return await this.result(c, receipt);
    } catch { return blocked('unknown'); }
  }

  async reconcile(effectId: string): Promise<Result> {
    try {
      if (this.seals.has(effectId + '.composite')) {
        const { id, grantId } = this.seals.get<{ id: string; grantId: string }>(effectId + '.composite');
        if (this.change(id).effectId !== effectId) throw Error('BINDING_MISMATCH');
        return this.commit(id, grantId);
      }
      const a = await this.ledger.activeAttempt(effectId);
      if (!a) return blocked('unknown');
      if (a.attemptId.includes(':step:')) {
        const c = this.change(a.reservationId);
        if (!c.steps?.some(s => s.effectId === effectId && a.attemptId === c.id + ':step:' + s.stepOrdinal))
          throw Error('BINDING_MISMATCH');
        return this.commit(c.id, a.grantId);
      }
      const id = a.attemptId;
      const c = this.change(id);
      const vote = this.seals.get<Vote>(id + '.vote');
      if (c.effectId !== effectId || grantFor(c, this.thread(id), vote).grantId !== a.grantId)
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
    const receipt = await this.ledger.settleAttempt({ attemptId: a.attemptId, totalCount: c.units, outcome,
      appliedCount: proof.applied, evidenceDigest: digest(proof), evidenceSummary }, undefined, a);
    return this.result(c, receipt);
  }

  private async compositeStatus(c: PreparedChange): Promise<Result> {
    const id = c.id;
    let last: Result | undefined;
    for (const [i, step] of parts(c).entries()) {
      const attemptId = id + ':step:' + i;
      const a = await this.ledger.getAttempt(attemptId);
      if (!a) {
        if (this.seals.has(id + '.stale') || expired(c)) return blocked('stale');
        return blocked(this.voted(id) ? 'unknown' : 'waiting');
      }
      if (a.state === 'ABORTED') return blocked('stale');
      const r = await this.ledger.latestReceipt(attemptId);
      if (!r || r.attemptId !== attemptId || r.effectId !== step.effectId || r.grantId !== a.grantId ||
          r.resourceScope !== c.resourceScope || r.outcome !== a.state) return blocked('unknown');
      if (advanced(r)) return { ...blocked('partial'), receipt: r };
      last = await this.result(step, r);
      if (last.execution !== 'confirmed') return last;
    }
    return last ?? blocked('unknown');
  }

  private async runComposite(c: PreparedChange, vote: Vote, grant: Grant): Promise<Result> {
    const { id, resourceScope } = c;
    const binding = { reservationId: id, grantId: grant.grantId, resourceScope };
    let epoch: number | undefined;
    let last: Result | undefined;
    const halt = async (result: Result) => {
      if (!this.seals.has(id + '.stale')) this.seals.put(id + '.stale', true);
      await this.ledger.revokeGrant(grant.grantId).catch(() => undefined);
      if (epoch) await this.ledger.releaseReservation?.(id, { onlyIfSettled: true });
      return result;
    };
    try {
      this.ledger.assertAvailable();
      if (!this.ledger.prepareAttempt) throw Error('COMPOSITE_LEDGER_REQUIRED');
      if (!this.seals.has(c.effectId + '.composite')) this.seals.put(c.effectId + '.composite', { id, grantId: grant.grantId });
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
            if (i === c.steps!.length - 1) last = await this.result(step, receipt);
            continue;
          }
          if (a.state === 'MAY_HAVE_APPLIED' || a.state === 'PARTIAL') {
            last = await this.settle(step, vote, a);
            if (last.execution !== 'confirmed') return last;
            if (advanced(last.receipt!)) return halt({ ...blocked('partial'), receipt: last.receipt });
            continue;
          }
          if (a.state !== 'PREPARED') return this.status(id);
        }
        if (this.seals.has(id + '.stale')) return blocked('stale');
        let target: Target;
        try {
          target = this.current(step).endpoint;
          if (!await this.preflight(c, vote, grant, target, step)) return blocked('waiting');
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
          if (digest(this.change(id)) !== digest(c) || !await this.preflight(c, vote, grant, target, step)) throw Error('DRIFT');
        } catch {
          await this.ledger.markAborted(attemptId, 'DRIFT');
          return halt(blocked('stale'));
        }
        await this.ledger.markMayHaveApplied(attemptId, epoch, binding);
        this.ledger.assertAvailable();
        await target.send(dispatch(step, vote, epoch));
        const sent = await this.ledger.getAttempt(attemptId);
        if (!sent || sent.state !== 'MAY_HAVE_APPLIED') return blocked('unknown');
        last = await this.settle(step, vote, sent);
        if (last.execution !== 'confirmed') return last;
        if (advanced(last.receipt!)) return halt({ ...blocked('partial'), receipt: last.receipt });
      }
      return last ?? blocked('unknown');
    } catch (error) {
      if (error instanceof Error && ['BUDGET_EXCEEDED', 'DUPLICATE_EFFECT', 'BUSINESS_KEY_CONFLICT',
        'PENDING_RECONCILE', 'RESOURCE_KEY_BUSY'].includes(error.message)) return halt(blocked('failed'));
      return blocked('unknown');
    }
  }

  private async result(c: PreparedChange, receipt: Receipt): Promise<Result> {
    const execution = receipt.outcome === 'CONFIRMED' ? 'confirmed' : receipt.outcome === 'PROVEN_NO_EFFECT'
      ? receipt.evidenceSummary === 'stale' ? 'stale' : 'failed' : 'partial';
    const recovered = execution === 'confirmed' && await this.current(c).endpoint
      .healthy(c.effectId, this.seals.get<Vote>(c.id + '.vote').authorizedAt).catch(() => false);
    return { execution, delivery: recovered === true ? 'done' : 'blocked', receipt };
  }
}
