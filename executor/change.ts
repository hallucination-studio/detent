import type { Grant, Receipt } from '../clearinghouse/src/index.ts';
import type { Partition } from '../channels/colleague.ts';
import type { Classification, Topic } from '../gitlab/src/index.ts';
import type { Dispatch, Plan } from './connectors/target.ts';
import { digest } from './seal.ts';

type Frozen = Readonly<Plan & {
  operation: string; target: string; resourceScope: string;
  expectedVersion: string; payloadDigest: string; baselineDigest: string; policyDigest: string;
  protectionEpoch: number; stop: string; unknowns: string; expiresAt: string;
  effectId: string; authorizedTargetsDigest: string;
  level?: Classification; minApprovers?: number; eligibleApprovers?: readonly string[]; requiresHuman?: boolean;
  resourceKeys?: readonly string[];
}>;
export type CompositePreparedStep = Frozen & { readonly stepOrdinal: number };
export type PreparedChange = Frozen & {
  readonly id: string; readonly owner: Partition; readonly businessKey?: string;
  readonly steps?: readonly CompositePreparedStep[];
};

export type ApprovalLocation = { projectId: number; topic: Topic };
export type Thread = { id: string; root: number; boundAt: number; approvalLocation?: ApprovalLocation };
export type Vote = { approver: string; source: string; authorizedAt: number; policyEpoch?: number;
  approvalNoteRef?: string; policyRef?: string };
export type Authority = (change: PreparedChange, thread: Thread, source: string, mode?: 'redelivery') => Promise<string>;
export type Result = {
  execution: 'waiting' | 'stale' | 'failed' | 'unknown' | 'partial' | 'confirmed';
  delivery: 'blocked' | 'done'; receipt?: Receipt;
};

export const targetDigest = (step: Frozen) => digest([step.target, step.expectedVersion, step.payloadDigest]);

export function grantFor(c: PreparedChange, thread: Thread, vote: Vote): Grant {
  const changeDigest = digest({ change: c, thread, vote });
  return { grantId: digest([c.id, changeDigest]), issueRef: c.id, singleUse: true, resourceScope: c.resourceScope,
    grantedBudget: c.units, authorizedTargetsDigest: c.authorizedTargetsDigest, changeDigest,
    authorization: vote.policyRef ? 'policy' : c.owner.channel, approverId: vote.approver, expiresAt: c.expiresAt,
    ...(vote.policyEpoch && { policyEpoch: vote.policyEpoch }),
    ...(vote.approvalNoteRef && { approvalNoteRef: vote.approvalNoteRef }),
    ...(c.steps && { resourceKeys: c.resourceKeys, steps: c.steps.map((step, i) => ({ stepOrdinal: i, effectId: step.effectId, targetDigest: targetDigest(step), resourceKeys: step.resourceKeys ?? [],
      ...(i > 0 && { dependsOnStepOrdinal: i - 1 }) })) }) };
}

export function dispatch(c: Frozen, vote: Vote, fencingEpoch: number): Dispatch {
  const { target, operation, resourceScope, expectedVersion, baselineDigest, effectId, protectionEpoch,
    expiresAt, payload, units, condition } = c;
  return { target, operation, resourceScope, expectedVersion, baselineDigest, effectId, protectionEpoch,
    expiresAt, payload, units, condition, fencingEpoch, authorizedAt: vote.authorizedAt };
}
