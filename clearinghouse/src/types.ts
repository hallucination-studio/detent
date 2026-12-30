interface Change { changeDigest: string; authorizedTargetsDigest: string }
interface Target { effectId: string; targetDigest: string }
interface Binding { reservationId: string; grantId: string; resourceScope: string; fencingEpoch: number }

export interface Grant extends Change {
  grantId: string; issueRef: string; resourceScope: string; grantedBudget: number; expiresAt: string;
  approverId: string; authorization?: string; singleUse?: boolean; approvalNoteRef?: string;
}
export interface Reservation extends Binding {
  requestedBudget: number; consumed: number; released: number; free: number; state: 'RESERVED' | 'RELEASED';
}
export interface Preparation extends Binding, Target { attemptId: string; totalCount?: number }
export type Outcome = 'CONFIRMED' | 'PROVEN_NO_EFFECT' | 'PARTIAL' | 'CLOSED_WITH_REMAINDER';
export interface Attempt extends Preparation {
  totalCount: number; appliedCount: number; dispatchedAt?: string;
  state: 'PREPARED' | 'MAY_HAVE_APPLIED' | Outcome | 'ABORTED';
}
export interface Settlement {
  attemptId: string; outcome: Outcome; appliedCount: number; totalCount: number;
  evidenceDigest: string; evidenceSummary: string;
}
export type Signed<T> = T & { signature: string };
export type Receipt = Signed<Settlement & Binding & Target & Change & { seq: number }>;
export interface Anchor {
  sequence: number; previousCheckpointDigest: string | null;
  receiptCount: number; receiptChainDigest: string; exceptionCount: number; exceptionChainDigest: string;
}
export interface ExceptionInput extends Target {
  grantId: string; attemptId: string; reasonCode: string; detail: string;
  kind: 'SKIPPED' | 'UNCERTAIN' | 'RECONCILED_CONFIRMED' | 'RECONCILED_NO_EFFECT' | 'PARTIAL' | 'FAILED';
}
export type ItemException = Signed<Omit<ExceptionInput, 'targetDigest'> & {
  resourceScope: string; seq: number; targetRef: string;
}>;
export interface CoverageRequirement extends Change {
  targets: readonly Target[]; liveVerifiedPriorEffectIds?: readonly string[];
}
export interface ChangeCoverage extends Change {
  expected: number; confirmedHere: number; verifiedPrior: number; pending: number; remainder: number;
  uncovered: number; complete: boolean; evidenceDigest: string; checkpointDigest: string; signature: string;
}
export interface AggregateReceipt {
  coverage?: ChangeCoverage; resourceScope: string; expected: number; confirmed: number; pending: number; settled: boolean;
  signedReceipts: { count: number; confirmed: number; digest: string }; exceptions: ItemException[];
  checkpointDigest: string; checkpointSignature: string; sequence: number; signature: string;
}
