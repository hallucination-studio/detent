import type { ExecutionStatus } from '../types.js';
export type { ExecutionStatus } from '../types.js';

export interface ConflictLockSpec {
  key: string;
  mode: 'X' | 'IS';
}

export interface ExecutionRecord {
  id: string;
  hubScope: string;
  sessionId: string;
  approvalId: string;
  channel: string;
  providerVersion: string;
  idempotencyKey: string;
  targetEntityRef: string;
  externalRef: string;
  externalUrl: string;
  status: ExecutionStatus;
  payload: Record<string, unknown>;
  outputSummary: string | null;
  callbackPending: boolean;
  logRetriesLeft: number;
  nextPollAt: Date;
  dispatchOwner: string | null;
  dispatchLeaseUntil: Date | null;
  reconcileDeadlineAt: Date | null;
  settledReason: string | null;
  createdAt: Date;
  updatedAt: Date;
  finishedAt: Date | null;
}

export type ReconcileOutcome =
  | { kind: 'accepted'; externalRef: string; externalUrl?: string }
  | { kind: 'succeeded'; externalRef: string; summary: string; remoteVersion?: string }
  | { kind: 'failed'; externalRef?: string; summary: string }
  | { kind: 'precondition_permanently_invalid'; reason: string }
  | { kind: 'unknown'; reason: string };

export interface ExecutionChannelProvider<TInput, TResult> {
  readonly channel: string;
  readonly providerVersion: string;
  declareLocks(input: TInput, hubScope: string): ConflictLockSpec[];
  buildIdempotencyKey(approvalId: string, input: TInput): string;
  dispatch(input: TInput, ctx: { idempotencyKey: string; deadlineMs: number; signal: AbortSignal }): Promise<
    | { kind: 'succeeded'; externalRef: string; result: TResult }
    | { kind: 'accepted'; externalRef: string; externalUrl?: string; reconcileTimeoutMs: number }
    | { kind: 'failed'; summary: string }
  >;
  reconcile(row: ExecutionRecord, signal: AbortSignal): Promise<ReconcileOutcome>;
}

function lockKey(kind: string, ...parts: string[]) {
  if (parts.some(part => !part || part.trim() !== part)) throw Error('Invalid conflict lock identity');
  return [kind, ...parts].join(':');
}

export const envLockKey = (hubScope: string, env: string) => lockKey('env', hubScope, env);
export const assetLockKey = (hubScope: string, assetId: string) => lockKey('asset', hubScope, assetId);
export const refLockKey = (authority: string, repoKey: string, ref: string) => lockKey('ref', authority, repoKey, ref);

export function normalizeLocks(locks: readonly ConflictLockSpec[]): ConflictLockSpec[] {
  if (!locks.length) throw Error('Target write requires a conflict lock');
  const modes = new Map<string, ConflictLockSpec['mode']>();
  for (const { key, mode } of locks) {
    if (!key || key.trim() !== key || key.length > 255 || !['X','IS'].includes(mode)) throw Error('Invalid conflict lock');
    if (modes.get(key) !== 'X') modes.set(key, mode);
  }
  return [...modes.keys()].sort().map(key => ({ key, mode: modes.get(key)! }));
}
