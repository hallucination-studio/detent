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
}
