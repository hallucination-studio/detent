import type { EffectClearinghouse, Grant, Receipt } from '../clearinghouse/src/index.ts';
import type { ShrinkOnlyKillSwitch } from '../effects/src/kill-switch.ts';
import type { Partition } from '../channels/colleague.ts';
import { visible } from './connectors/types.ts';
import { crossed } from './connectors/deploy.ts';
import { plan, policy, type Registration } from './connectors/registry.ts';
import { baseline, evidence, snapshot, type Target } from './connectors/target.ts';
import { canonical, code, digest, Seals } from './seal.ts';
import { dispatch, grantFor, type Authority, type PreparedChange, type Result, type Thread, type Vote } from './change.ts';

type Ledger = Pick<EffectClearinghouse, 'issueGrant' | 'revokeGrant' | 'getGrant' | 'getAttempt' | 'activeAttempt' |
  'reserveAndAcquireEpoch' | 'markMayHaveApplied' | 'markAborted' | 'settleAttempt' | 'latestReceipt' | 'assertAvailable'>;
const blocked = (execution: Result['execution']): Result => ({ execution, delivery: 'blocked' });
const expired = (c: PreparedChange) => !(Date.parse(c.expiresAt) > Date.now());

export class Executor {
  private readonly registry = new Map<string, Registration>();

  constructor(private readonly seals: Seals, private readonly ledger: Ledger,
    private readonly stop: Pick<ShrinkOnlyKillSwitch, 'assertNotHeld'>, registrations: Registration[],
    private readonly verify: Authority) {
    for (const { policy: raw, endpoint, origin } of registrations) {
      const spec = policy.parse(raw);
      if (!origin || this.registry.has(spec.operation)) throw Error('DUPLICATE_OPERATION');
      this.registry.set(spec.operation, { policy: spec, endpoint, origin });
    }
  }

  available(owner: Partition) {
    return [...this.registry.values()].filter(({ policy: p }) => p.domain === owner.permissionDomain &&
      p.project === String(owner.projectId) && visible(p.level, owner.audience));
  }

  private resolve(owner: Partition, operation: string) {
    const reg = this.available(owner).find(r => r.policy.operation === operation);
    if (!reg) throw Error('OUT_OF_SCOPE');
    return reg;
  }

  async prepare(owner: Partition, operation: string, input: unknown) {
    owner = structuredClone(owner);
    const { policy: p, origin, endpoint } = this.resolve(owner, operation);
    const live = baseline.parse(await endpoint.read());
    const proposal = plan(p, input, live);
    if (Buffer.byteLength(canonical(proposal)) > 48 * 1024) throw Error('PREVIEW_LIMIT');
    const protectionEpoch = await this.stop.assertNotHeld(p.resourceScope);
    const payloadDigest = digest(proposal.payload);
    const { resourceScope, target, budgetKey } = p;
    const effectId = digest([resourceScope, target, operation, live.version, payloadDigest]);
    // The budget cohort belongs to the operator. Changing comments, payloads or grant IDs cannot reset it.
    const authorizedTargetsDigest = digest([resourceScope, target, budgetKey]);
    const frozen: PreparedChange = {
      ...proposal, id: code(), owner, operation, target, resourceScope, authorizedTargetsDigest, effectId,
      payloadDigest, protectionEpoch, expectedVersion: live.version, baselineDigest: snapshot(live),
      policyDigest: digest([p, origin]), stop: live.stop, unknowns: p.unknowns,
      expiresAt: new Date(Date.now() + p.ttlSeconds * 1000).toISOString(),
    };
    this.seals.put(frozen.id + '.change', frozen);
    return this.change(frozen.id);
  }

  change(id: string) {
    const c = this.seals.get<PreparedChange>(id + '.change');
    if (c.id !== id || digest(c.payload) !== c.payloadDigest) throw Error('CORRUPT_CHANGE');
    return c;
  }

  private current(c: PreparedChange) {
    const { policy, endpoint, origin } = this.resolve(c.owner, c.operation);
    if (c.policyDigest !== digest([policy, origin])) throw Error('POLICY_CHANGED');
    return endpoint;
  }

  bind(id: string, owner: Partition, thread: string, root: number) {
    const c = this.change(id);
    if (expired(c) || digest(c.owner) !== digest(owner) || !thread) throw Error('INVALID_BINDING');
    this.seals.put(id + '.thread', { id: thread, root, boundAt: Date.now() });
  }

  thread(id: string) { return this.seals.get<Thread>(id + '.thread'); }
  bound(id: string) { return this.seals.has(id + '.thread'); }
  voted(id: string) { return this.seals.has(id + '.vote'); }

  private async human(c: PreparedChange, source: string, mode?: 'redelivery') {
    const who = await this.verify(c, this.thread(c.id), source, mode);
    if (!this.resolve(c.owner, c.operation).policy.approvers.includes(who) ||
        (!mode && (expired(c) || this.seals.has(c.id + '.stale')))) throw Error('INELIGIBLE');
    return who;
  }

  async recordedStatus(id: string, source: string) {
    const vote = this.seals.get<Vote>(id + '.vote');
    if (vote.source !== source || vote.approver !== await this.human(this.change(id), source, 'redelivery'))
      throw Error('ALREADY_DECIDED');
    return this.status(id);
  }

  async authorize(id: string, source: string) {
    const c = this.change(id);
    this.current(c);
    if (this.voted(id)) throw Error('ALREADY_DECIDED');
    const approver = await this.human(c, source);
    const vote = { approver, source, authorizedAt: Date.now() };
    const grant = grantFor(c, this.thread(id), vote);
    this.seals.put(id + '.vote', vote);
    try { await this.ledger.issueGrant(grant); }
    catch (error) {
      this.seals.put(id + '.stale', true);
      throw error;
    }
    return grant.grantId;
  }

  private async preflight(c: PreparedChange, vote: Vote, grant: Grant, target: Target) {
    const active = await this.ledger.getGrant(grant.grantId);
    if (active.revoked || Object.entries(grant).some(([key, value]) => active[key as keyof Grant] !== value))
      throw Error('GRANT_MISMATCH');
    const live = await target.read();
    if (snapshot(live) !== c.baselineDigest || vote.approver !== await this.human(c, vote.source))
      throw Error('STALE');
    await this.stop.assertNotHeld(c.resourceScope, c.protectionEpoch);
    if (expired(c)) throw Error('EXPIRED');
    return !c.condition || crossed(c.condition, live.metrics, vote.authorizedAt, Date.now());
  }

  async commit(id: string, grantId: string): Promise<Result> {
    let c: PreparedChange, vote: Vote, grant: Grant, target: Target;
    try {
      c = this.change(id);
      vote = this.seals.get<Vote>(id + '.vote');
      grant = grantFor(c, this.thread(id), vote);
      if (grantId !== grant.grantId) return blocked('stale');
      target = this.current(c);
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
        { attemptId: id, effectId, targetDigest: digest([c.target, c.expectedVersion, c.payloadDigest]) });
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
      const a = await this.ledger.activeAttempt(effectId);
      if (!a) return blocked('unknown');
      const id = a.attemptId;
      const c = this.change(id);
      const vote = this.seals.get<Vote>(id + '.vote');
      if (c.effectId !== effectId || grantFor(c, this.thread(id), vote).grantId !== a.grantId)
        throw Error('BINDING_MISMATCH');
      if (a.state === 'PREPARED' && expired(c)) await this.ledger.markAborted(id, 'EXPIRED');
      if (a.state !== 'MAY_HAVE_APPLIED' && a.state !== 'PARTIAL') return this.status(id);
      const proof = evidence.parse(await this.current(c).lookup(effectId));
      if (proof.effectId !== effectId || proof.requestDigest !== digest(dispatch(c, vote, a.fencingEpoch)) ||
          (proof.result === 'applied') !== (proof.applied > 0) || proof.applied > c.units)
        throw Error('INVALID_PROOF');
      const outcome = !proof.applied ? 'PROVEN_NO_EFFECT' : proof.applied === c.units ? 'CONFIRMED' : 'PARTIAL';
      if (a.state === 'PARTIAL' && outcome !== 'CONFIRMED') return this.status(id);
      const receipt = await this.ledger.settleAttempt({ attemptId: id, totalCount: c.units, outcome,
        appliedCount: proof.applied, evidenceDigest: digest(proof), evidenceSummary: proof.result }, undefined, a);
      return await this.result(c, receipt);
    } catch { return blocked('unknown'); }
  }

  private async result(c: PreparedChange, receipt: Receipt): Promise<Result> {
    const execution = receipt.outcome === 'CONFIRMED' ? 'confirmed' : receipt.outcome === 'PROVEN_NO_EFFECT'
      ? receipt.evidenceSummary === 'stale' ? 'stale' : 'failed' : 'partial';
    const recovered = execution === 'confirmed' && await this.current(c)
      .healthy(c.effectId, this.seals.get<Vote>(c.id + '.vote').authorizedAt).catch(() => false);
    return { execution, delivery: recovered === true ? 'done' : 'blocked', receipt };
  }
}
