import type { Grant, Receipt } from '../clearinghouse/src/index.ts';
import type { Partition } from '../channels/colleague.ts';
import type { Dispatch, Plan } from './connectors/target.ts';
import { digest } from './seal.ts';

export type PreparedChange = Readonly<Plan & {
  id: string; owner: Partition; operation: string; target: string; resourceScope: string;
  expectedVersion: string; payloadDigest: string; baselineDigest: string; policyDigest: string;
  protectionEpoch: number; stop: string; unknowns: string; expiresAt: string;
  effectId: string; authorizedTargetsDigest: string;
}>;

export type Thread = { id: string; root: number; boundAt: number };
export type Vote = { approver: string; source: string; authorizedAt: number };
export type Authority = (change: PreparedChange, thread: Thread, source: string, mode?: 'redelivery') => Promise<string>;
export type Result = {
  execution: 'waiting' | 'stale' | 'failed' | 'unknown' | 'partial' | 'confirmed';
  delivery: 'blocked' | 'done'; receipt?: Receipt;
};

export function grantFor(c: PreparedChange, thread: Thread, vote: Vote): Grant {
  const changeDigest = digest({ change: c, thread, vote });
  return { grantId: digest([c.id, changeDigest]), issueRef: c.id, singleUse: true, resourceScope: c.resourceScope,
    grantedBudget: c.units, authorizedTargetsDigest: c.authorizedTargetsDigest, changeDigest,
    authorization: c.owner.channel, approverId: vote.approver, expiresAt: c.expiresAt };
}

export function dispatch(c: PreparedChange, vote: Vote, fencingEpoch: number): Dispatch {
  const { target, operation, resourceScope, expectedVersion, baselineDigest, effectId, protectionEpoch,
    expiresAt, payload, units, condition } = c;
  return { target, operation, resourceScope, expectedVersion, baselineDigest, effectId, protectionEpoch,
    expiresAt, payload, units, condition, fencingEpoch, authorizedAt: vote.authorizedAt };
}
