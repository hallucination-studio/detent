import { createHash } from 'node:crypto';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';

export type TurnOutcome =
  | { readonly kind: 'completed'; readonly body: string }
  | { readonly kind: 'waiting'; readonly waitId: string; readonly waitKind: WaitSpec['kind']; readonly body: string }
  | { readonly kind: 'blocked'; readonly reason: string; readonly body?: string }
  | { readonly kind: 'interrupted'; readonly reason: string };

export interface WaitSpec {
  readonly waitId: string; readonly caseId: string;
  readonly kind: 'approval' | 'question' | 'event' | 'timer';
  readonly targetRef: string;
  readonly expiresAt: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

type PublicActivityPhase = 'inspecting' | 'editing' | 'verifying' | 'awaiting-approval' | 'awaiting-event' | 'reconciling';

export interface PublicActivity {
  readonly phase: PublicActivityPhase; readonly completed: number;
  readonly total: number;
  readonly elapsedMs: number;
}

const TOOL_PHASE_MAP: Readonly<Record<string, PublicActivityPhase>> = {
  read: 'inspecting', grep: 'inspecting', rg: 'inspecting', glob: 'inspecting',
  detent_services: 'inspecting', detent_sql: 'inspecting',
  write: 'editing', edit: 'editing', apply_patch: 'editing', str_replace_editor: 'editing',
  bash: 'verifying', detent_http: 'verifying', detent_git: 'verifying', detent_ssh: 'verifying', detent_cli: 'verifying',
  detent_proposal: 'reconciling', detent_watch: 'awaiting-event',
};

// Project counts and phase only. Tool arguments and outputs stay private.
export function projectPublicActivity(
  events: readonly { readonly type: string; readonly name?: string; readonly elapsedMs?: number }[],
  startedAtMs: number,
  nowMs = Date.now(),
): PublicActivity {
  let phase: PublicActivityPhase = 'inspecting';
  let completed = 0, total = 0;
  for (const { type, name = '' } of events) {
    if (type === 'tool/result') completed++;
    if (type !== 'tool/call') continue;
    total++;
    if (Object.hasOwn(TOOL_PHASE_MAP, name)) phase = TOOL_PHASE_MAP[name];
  }
  return { phase, completed: Math.min(completed, total), total, elapsedMs: Math.max(0, nowMs - startedAtMs) };
}

export function stableMessageId(sessionId: string, deliveryId: string): string {
  return createHash('sha256').update(sessionId + '\n' + deliveryId).digest('hex');
}

export function outcomeFromRunResult(
  result: RunResult,
  activeWait?: Pick<WaitSpec, 'waitId' | 'kind'>,
): TurnOutcome {
  if (activeWait) return { kind: 'waiting', waitId: activeWait.waitId, waitKind: activeWait.kind, body: result.finalResponse.trim() };
  if (result.finishReason === 'aborted') return { kind: 'interrupted', reason: 'aborted' };
  if (result.finishReason !== 'completed') return { kind: 'blocked', reason: String(result.finishReason) };
  if (result.finalResponse.trim()) return { kind: 'completed', body: result.finalResponse };

  const last = result.events.findLast(event => event.type === 'assistant/message')?.data;
  if (last && !last.interrupted && !last.message.content.some(b => b.type === 'tool-call')) {
    const body = last.message.content.filter(b => b.type === 'text').map(b => b.text).join('');
    if (body.trim()) return { kind: 'completed', body };
  }
  return { kind: 'blocked', reason: 'NO_ANSWER' };
}

export interface ActiveSessionLease {
  readonly sessionKey: string; readonly writerOwner: string;
  readonly epoch: number;
}

export interface AdmissionDeps {
  readonly acquireSessionLease: (sessionKey: string, writerOwner: string, leaseMs: number) => Promise<{ sessionWriterEpoch: number }>;
  readonly verifySessionLease?: (sessionKey: string, writerOwner: string, epoch: number) => Promise<boolean>;
  readonly releaseSessionLease: (sessionKey: string, writerOwner: string, epoch: number) => Promise<void>;
  readonly hasMessage: (sessionId: string, dshMessageId: string) => Promise<boolean>;
  readonly admitMessage: (sessionId: string, dshMessageId: string, payload: string, sessionWriterEpoch: number) => Promise<void>;
  readonly flushSession: (sessionId: string) => Promise<void>;
  readonly markAdmitted: () => Promise<void>;
}

export class RuntimeBridge {
  constructor(private readonly writerOwner: string, private readonly leaseMs = 60_000) {}

  async admitWithFlush(deps: AdmissionDeps, input: {
    sessionKey: string; sessionId: string; deliveryId: string; payload: string;
    dshMessageId?: string; activeLease?: ActiveSessionLease;
  }): Promise<{ admitted: boolean; deduplicated: boolean; dshMessageId: string; sessionWriterEpoch: number }> {
    const { sessionKey, sessionId, activeLease: active } = input;
    const dshMessageId = input.dshMessageId ?? stableMessageId(sessionId, input.deliveryId);
    const owner = this.writerOwner;
    if (active && (active.sessionKey !== sessionKey || active.writerOwner !== owner ||
        !Number.isSafeInteger(active.epoch) || active.epoch <= 0 ||
        (deps.verifySessionLease && !await deps.verifySessionLease(sessionKey, owner, active.epoch))))
      throw Error('STALE_SESSION_LEASE');

    const sessionWriterEpoch = active ? active.epoch : (await deps.acquireSessionLease(sessionKey, owner, this.leaseMs)).sessionWriterEpoch;
    try {
      const deduplicated = await deps.hasMessage(sessionId, dshMessageId);
      if (!deduplicated) {
        await deps.admitMessage(sessionId, dshMessageId, input.payload, sessionWriterEpoch);
        await deps.flushSession(sessionId);
      }
      await deps.markAdmitted();
      return { admitted: true, deduplicated, dshMessageId, sessionWriterEpoch };
    } finally {
      if (!active) await deps.releaseSessionLease(sessionKey, owner, sessionWriterEpoch);
    }
  }

  async registerWaitWithRaceCheck(spec: WaitSpec, ops: {
    persistWait: (wait: WaitSpec) => Promise<void>;
    checkTerminal: (wait: WaitSpec) => Promise<{ terminal: boolean; summary: string; data?: unknown }>;
    cancelWait: (waitId: string) => Promise<void>;
  }): Promise<{ waiting: true; wait: WaitSpec } | { waiting: false; summary: string; data?: unknown }> {
    // Recheck after persistence so a concurrent completion cannot lose its wakeup.
    const initial = await ops.checkTerminal(spec);
    if (initial.terminal) {
      return { waiting: false, summary: initial.summary, data: initial.data };
    }
    await ops.persistWait(spec);
    const recheck = await ops.checkTerminal(spec);
    if (recheck.terminal) {
      await ops.cancelWait(spec.waitId);
      return { waiting: false, summary: recheck.summary, data: recheck.data };
    }
    return { waiting: true, wait: spec };
  }
}
