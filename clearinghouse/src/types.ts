export interface GrantStep {
  readonly stepOrdinal: number;
  readonly effectId: string;
  readonly targetDigest: string;
  readonly dependsOnStepOrdinal?: number;
  readonly resourceKeys?: readonly string[];
}

export interface PolicyEpochState {
  readonly policyEpoch: number;
  readonly policyDigest: string | null;
}

export interface Grant {
  grantId: string;
  issueRef: string;
  resourceScope: string;
  changeDigest: string;
  authorizedTargetsDigest: string;
  grantedBudget: number;
  expiresAt: string;
  approverId: string;
  authorization?: string;
  singleUse?: boolean;
  policyEpoch?: number;
  approvalNoteRef?: string;
  steps?: readonly GrantStep[];
  resourceKeys?: readonly string[];
}

export interface Reservation {
  reservationId: string;
  grantId: string;
  resourceScope: string;
  requestedBudget: number;
  fencingEpoch: number;
  consumed: number;
  released: number;
  free: number;
  state: 'RESERVED' | 'RELEASED';
}

export interface Preparation extends Pick<Reservation, 'grantId' | 'resourceScope' | 'reservationId' | 'fencingEpoch'> {
  attemptId: string;
  effectId: string;
  targetDigest: string;
  totalCount?: number;
  stepOrdinal?: number;
  businessKey?: string;
  intentDigest?: string;
  resourceKeys?: readonly string[];
}

export type Outcome = 'CONFIRMED' | 'PROVEN_NO_EFFECT' | 'PARTIAL' | 'CLOSED_WITH_REMAINDER';
export type AttemptState = 'RESERVED' | 'PREPARED' | 'MAY_HAVE_APPLIED' | Outcome | 'ABORTED' | 'RELEASED';
export interface Attempt extends Preparation {
  totalCount: number;
  state: AttemptState;
  dispatchedAt?: string;
  verifiedOutput?: Record<string, unknown>;
  outputDigest?: string;
  appliedCount: number;
}
export interface Settlement {
  attemptId: string;
  outcome: Outcome;
  appliedCount: number;
  totalCount: number;
  evidenceDigest: string;
  evidenceSummary: string;
  verifiedOutput?: Record<string, unknown>;
  outputDigest?: string;
}
export type Signed<T> = T & { signature: string };
export type Receipt = Signed<Omit<Settlement, 'verifiedOutput'> & {
  seq: number;
  grantId: string;
  resourceScope: string;
  reservationId: string;
  effectId: string;
  targetDigest: string;
  fencingEpoch: number;
  changeDigest: string;
  authorizedTargetsDigest: string;
}>;
export interface Anchor {
  sequence: number;
  previousCheckpointDigest: string | null;
  receiptCount: number;
  receiptChainDigest: string;
  exceptionCount: number;
  exceptionChainDigest: string;
}

export type ExceptionKind = 'SKIPPED' | 'UNCERTAIN' | 'RECONCILED_CONFIRMED' | 'RECONCILED_NO_EFFECT'
  | 'PARTIAL' | 'FAILED';

export interface ExceptionInput {
  grantId: string;
  attemptId: string;
  effectId: string;
  targetDigest: string;
  kind: ExceptionKind;
  reasonCode: string;
  detail: string;
}

export type ItemException = Signed<Omit<ExceptionInput, 'targetDigest'> & {
  resourceScope: string;
  seq: number;
  targetRef: string;
}>;

export interface CoverageTarget {
  effectId: string;
  targetDigest: string;
}

export interface CoverageRequirement {
  changeDigest: string;
  authorizedTargetsDigest: string;
  targets: readonly CoverageTarget[];
  liveVerifiedPriorEffectIds?: readonly string[];
}

export interface ChangeCoverage {
  changeDigest: string;
  authorizedTargetsDigest: string;
  expected: number;
  confirmedHere: number;
  verifiedPrior: number;
  pending: number;
  remainder: number;
  uncovered: number;
  complete: boolean;
  evidenceDigest: string;
  checkpointDigest: string;
  signature: string;
}

export interface AggregateReceipt {
  coverage?: ChangeCoverage;
  resourceScope: string;
  expected: number;
  confirmed: number;
  pending: number;
  settled: boolean;
  signedReceipts: { count: number; confirmed: number; digest: string };
  exceptions: ItemException[];
  checkpointDigest: string;
  checkpointSignature: string;
  sequence: number;
  signature: string;
}
