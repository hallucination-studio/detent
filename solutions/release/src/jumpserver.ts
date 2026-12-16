import { z } from 'zod';
import { digest, fingerprints, type EffectExecutionAdapter, type EffectEnvelope, type ExecutionContext,
  type ExactApproval, type LiveRealityCheck, type LiveReference, type ResourceOwnerContract } from '../../../effects/src/index.js';
import { buildContainerReleaseBatch, type ReleasePlan } from './batch.js';
import { scanSqlDiff } from './ddl-scanner.js';
import { isInsideFreezeWindow, type FreezeWindow } from './freeze.js';

const jobRef = z.union([z.uuid(), z.object({ id: z.uuid(), name: z.string().optional() })]).transform(
  job => typeof job === 'string' ? job : job.id);
export const JumpServerExecutionReceipt = z.object({
  job: jobRef.optional(), task_id: z.uuid().optional(), taskId: z.uuid().optional(),
}).refine(v => !!(v.job || v.task_id || v.taskId) && (!v.task_id || !v.taskId || v.task_id === v.taskId))
  .transform(({ job, task_id, taskId }) => {
    const task = task_id ?? taskId;
    return { ...(job ? { job } : {}), ...(task ? { taskId: task } : {}) };
  });

export interface JumpServerReality {
  externalKey: string;
  state: 'absent' | 'running' | 'succeeded' | 'failed' | 'proven_no_effect';
  targetDigest?: string;
  gitSha?: string;
  stepPercent?: number;
  imageDigest?: string;
  evidenceDigest?: string;
}

// Provided by the protected target. Reads combine task history with independent registry/cluster observations.
export interface JumpServerTransport {
  execute(input: { externalKey: string; item: EffectEnvelope; context: ExecutionContext;
    gitSha: string; imageDigest: string }): Promise<unknown>;
  readReality(input: { externalKey: string; resourceScope: string; targetId: string; taskId?: string; timeoutMs?: number }): Promise<JumpServerReality>;
}

export interface ReleaseControls {
  windows: FreezeWindow[];
  emergencyApproved?: boolean;
  // Protected, identity-checked evidence for the same frozen change. Never read from the candidate.
  ddlReview?: ExactApproval & {
    dbaId: string; techLeadId: string; irreversibleAccepted?: boolean;
  };
}

export class JumpServerAdapter implements EffectExecutionAdapter {
  readonly #batch;
  readonly #hashes;
  readonly #artifact;
  readonly #pointer;
  readonly #currentStepPercent;
  readonly #requiresT4;
  readonly #irreversible;
  readonly #controls;
  constructor(plan: ReleasePlan, private readonly transport: JumpServerTransport, controls: ReleaseControls) {
    this.#batch = buildContainerReleaseBatch(plan);
    this.#hashes = fingerprints(this.#batch);
    const [artifact, pointer] = this.#batch.items;
    if (artifact.family !== 'artifact.publish' || pointer.family !== 'pointer.switch') throw Error('INVALID_PLAN');
    this.#artifact = artifact;
    this.#pointer = pointer;
    this.#currentStepPercent = pointer.payload.currentStepPercent;
    const ddl = scanSqlDiff(plan.sqlDiff);
    this.#irreversible = ddl.contractDdl.length > 0;
    this.#requiresT4 = ddl.expandDdl || this.#irreversible;
    this.#controls = structuredClone(controls);
  }

  // Pass the stricter contract into ProtectedEffectGateway for execution. This never issues a grant.
  executionContract(owner: ResourceOwnerContract): ResourceOwnerContract {
    if (owner.resourceScope !== this.#batch.resourceScope) throw Error('SCOPE_MISMATCH');
    this.assertAdmissible();
    return this.#requiresT4 ? { ...owner, riskTier: 'T4' } : owner;
  }

  // Reconciliation stays available during a freeze.
  assertAdmissible(nowIso = new Date().toISOString()) {
    const { windows, emergencyApproved, ddlReview: review } = this.#controls;
    const freeze = isInsideFreezeWindow(windows, nowIso);
    if (freeze.frozen && !(freeze.allowEmergency && emergencyApproved === true)) throw Error('RELEASE_FROZEN');
    if (!this.#requiresT4) return;
    const independent = new Set(review?.approvers.filter(a => a.isBot === false && a.independent === true)
      .map(a => a.id.trim()).filter(Boolean));
    if (review?.tier !== 'T4' || review.changeDigest !== this.#hashes.changeDigest ||
        review.authorizedTargetsDigest !== this.#hashes.authorizedTargetsDigest ||
        !(Date.parse(review.expiresAt) > Date.parse(nowIso)) || review.dbaId === review.techLeadId ||
        !independent.has(review.dbaId) || !independent.has(review.techLeadId)) throw Error('DDL_T4_REQUIRED');
    if (this.#irreversible && review.irreversibleAccepted !== true)
      throw Error('IRREVERSIBLE_ACCEPTANCE_REQUIRED');
  }

  #bound(ref: LiveReference) {
    const item = this.#batch.items.find(i => i.effectId === ref.effectId);
    if (!item || ref.resourceScope !== this.#batch.resourceScope || ref.targetDigest !== digest(item))
      throw Error('TARGET_SET_MISMATCH');
    return item;
  }

  async #observe(item: EffectEnvelope): Promise<LiveRealityCheck> {
    const { resourceScope } = this.#batch;
    const live = await this.transport.readReality({ externalKey: item.effectId, resourceScope, targetId: item.targetId });
    if (live.externalKey !== item.effectId) return { status: 'UNKNOWN' };
    const targetDigest = digest(item);
    const switching = item.family === 'pointer.switch';
    const matches = (sha: string, step?: number) => live.gitSha === sha &&
      (this.#currentStepPercent === undefined || live.stepPercent === step);
    const baseline = switching ? matches(this.#pointer.payload.expectedCurrentVersion, this.#currentStepPercent)
      : live.imageDigest === undefined;
    if (live.state === 'absent' && baseline) {
      // Gateway batches can continue after an uncertain item. Never switch to an unverified artifact.
      if (switching && (await this.#observe(this.#artifact)).status !== 'APPLIED') return { status: 'UNKNOWN' };
      return { status: 'ABSENT' };
    }
    if (live.targetDigest !== targetDigest) return { status: 'UNKNOWN' };
    if (live.state === 'proven_no_effect' && baseline && live.evidenceDigest)
      return { status: 'PROVEN_NO_EFFECT', targetDigest, evidenceDigest: live.evidenceDigest };
    if (live.state === 'succeeded' && live.imageDigest === 'sha256:' + this.#artifact.payload.sha256 &&
        (!switching || matches(this.#pointer.payload.targetVersion, this.#pointer.payload.stepPercent)))
      return { status: 'APPLIED', targetDigest, evidenceDigest: digest(live) };
    return { status: 'UNKNOWN' };
  }

  queryLiveReality(ref: LiveReference) {
    return this.#observe(this.#bound(ref));
  }

  async invoke(item: EffectEnvelope, context: ExecutionContext) {
    const expected = this.#bound(context);
    if (digest(item) !== digest(expected) || context.idempotencyKey !== expected.effectId ||
        context.authorizedTargetsDigest !== this.#hashes.authorizedTargetsDigest)
      throw Error('TARGET_SET_MISMATCH');
    if (expected.family === 'pointer.switch') {
      // A wave can drift between the gateway's initial lookup and submission.
      const status = this.#currentStepPercent === undefined ? undefined : (await this.#observe(expected)).status;
      if (status && status !== 'ABSENT' && status !== 'PROVEN_NO_EFFECT') throw Error('POINTER_CAS_REJECTED');
      // ABSENT already includes the independent artifact check in #observe.
      if (status !== 'ABSENT' && (await this.#observe(this.#artifact)).status !== 'APPLIED')
        throw Error('ARTIFACT_NOT_CONFIRMED');
    }
    this.assertAdmissible();
    const receipt = await this.transport.execute({ externalKey: expected.effectId, item: structuredClone(expected), context,
      gitSha: this.#pointer.payload.targetVersion, imageDigest: 'sha256:' + this.#artifact.payload.sha256 });
    JumpServerExecutionReceipt.parse(receipt);
  }
}
