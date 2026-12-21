import { createHash } from 'node:crypto';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';

export type TurnOutcome =
  | { readonly kind: 'completed'; readonly body: string }
  | { readonly kind: 'waiting'; readonly waitId: string; readonly waitKind: WaitSpec['kind']; readonly body: string }
  | { readonly kind: 'blocked'; readonly reason: string; readonly body?: string }
  | { readonly kind: 'interrupted'; readonly reason: string };

export interface WaitSpec {
  readonly waitId: string;
  readonly caseId: string;
  readonly kind: 'approval' | 'question' | 'event' | 'timer';
  readonly targetRef: string;
  readonly expiresAt: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/**
 * Credential-free checkpoint for cross-restart handoffs.
 * Never holds tokens, passwords, connections, or cached permission snapshots.
 */
export interface TaskCheckpoint {
  readonly taskId: string;
  readonly sessionId: string;
  readonly authorityRevision: number;
  readonly objective: { readonly ref: string; readonly summary: string };
  readonly baseline: readonly { readonly ref: string; readonly revision: string }[];
  readonly candidates: readonly { readonly changeId: string; readonly digest: string }[];
  readonly evidence: readonly { readonly checkId: string; readonly candidateDigest: string; readonly result: 'pass' | 'fail' | 'unknown' }[];
  readonly pendingEffects: readonly { readonly effectId: string; readonly state: string }[];
  readonly waits: readonly { readonly waitId: string; readonly kind: WaitSpec['kind']; readonly expiresAt: string }[];
  readonly nextIntent?: { readonly ref: string; readonly summary: string };
}

type PublicActivityPhase =
  | 'inspecting'
  | 'editing'
  | 'verifying'
  | 'awaiting-approval'
  | 'awaiting-event'
  | 'reconciling';

export interface PublicActivity {
  readonly phase: PublicActivityPhase;
  readonly completed: number;
  readonly total: number;
  readonly elapsedMs: number;
}

const TOOL_PHASE_MAP: Readonly<Record<string, PublicActivityPhase>> = {
  read: 'inspecting',
  grep: 'inspecting',
  rg: 'inspecting',
  glob: 'inspecting',
  observe_capabilities: 'inspecting',
  observe_http: 'inspecting',
  observe_git_read: 'inspecting',
  observe_resource: 'inspecting',
  observe_db: 'inspecting',
  observe_deploy: 'inspecting',
  run_observe_code: 'inspecting',
  write: 'editing',
  edit: 'editing',
  apply_patch: 'editing',
  str_replace_editor: 'editing',
  prepare_workspace: 'awaiting-approval',
  prepare: 'awaiting-approval',
  register_watch: 'awaiting-event',
  register_watches: 'awaiting-event',
  receipt_status: 'reconciling',
  delivery_status: 'reconciling',
  record_delivery_evidence: 'verifying',
};

/**
 * Pure event projection into bounded `PublicActivity`.
 * Never exposes chain-of-thought, tool arguments, commands, or raw outputs.
 */
export function projectPublicActivity(
  events: readonly { readonly type: string; readonly name?: string; readonly elapsedMs?: number }[],
  startedAtMs: number,
  nowMs = Date.now(),
): PublicActivity {
  let phase: PublicActivityPhase = 'inspecting';
  let completed = 0;
  let total = 0;
  for (const event of events) {
    if (event.type === 'tool/call') {
      total++;
      const name = (event.name ?? '').replace(/^mcp__observe__/, '');
      if (Object.hasOwn(TOOL_PHASE_MAP, name)) {
        phase = TOOL_PHASE_MAP[name];
      } else if (event.name?.startsWith('mcp__observe__')) {
        phase = 'inspecting';
      } else if (name === 'bash') {
        phase = 'verifying';
      }
    } else if (event.type === 'tool/result') {
      completed++;
    }
  }
  return {
    phase,
    completed: Math.min(completed, total),
    total,
    elapsedMs: Math.max(0, nowMs - startedAtMs),
  };
}

export function stableMessageId(sessionId: string, deliveryId: string): string {
  return createHash('sha256').update(sessionId + '\n' + deliveryId).digest('hex');
}

export function outcomeFromRunResult(
  result: RunResult,
  activeWait?: Pick<WaitSpec, 'waitId' | 'kind'>,
): TurnOutcome {
  if (activeWait) {
    return {
      kind: 'waiting',
      waitId: activeWait.waitId,
      waitKind: activeWait.kind,
      body: result.finalResponse.trim(),
    };
  }
  if (result.finishReason === 'aborted') {
    return { kind: 'interrupted', reason: 'aborted' };
  }
  if (result.finishReason !== 'completed') {
    return { kind: 'blocked', reason: String(result.finishReason) };
  }
  let body = result.finalResponse;
  if (!body.trim()) {
    const last = result.events.findLast(event => event.type === 'assistant/message');
    if (!last || last.data.interrupted || last.data.message.content.some(b => b.type === 'tool-call')) {
      return { kind: 'blocked', reason: 'NO_ANSWER' };
    }
    body = last.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('');
    if (!body.trim()) {
      return { kind: 'blocked', reason: 'NO_ANSWER' };
    }
  }
  return { kind: 'completed', body };
}

export interface ActiveSessionLease {
  readonly sessionKey: string;
  readonly writerOwner: string;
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

/**
 * Reliable admission protocol adapted for Detent's MySQL-authoritative control plane:
 *   1. Verify caller-held `activeLease` OR acquire monotonic `session_writer_epoch` lease
 *   2. Check existing session/inbox/spliced history for `dshMessageId` (dedup)
 *   3. Admit message with stable `dshMessageId` (bypassing random ID generation)
 *   4. Await `flushSession()` durability barrier
 *   5. Mark delivery row `ADMITTED` in MySQL
 *   6. Release lease ONLY when acquired by this call (never release caller-held `activeLease`)
 */
export class RuntimeBridge {
  constructor(
    private readonly writerOwner: string,
    private readonly leaseMs = 60_000,
  ) {}

  async admitWithFlush(
    deps: AdmissionDeps,
    input: {
      sessionKey: string;
      sessionId: string;
      deliveryId: string;
      payload: string;
      dshMessageId?: string;
      activeLease?: ActiveSessionLease;
    },
  ): Promise<{ admitted: boolean; deduplicated: boolean; dshMessageId: string; sessionWriterEpoch: number }> {
    const dshMessageId = input.dshMessageId ?? stableMessageId(input.sessionId, input.deliveryId);
    const active = input.activeLease;
    let sessionWriterEpoch: number;
    let ownsLease = false;
    if (active) {
      if (
        active.sessionKey !== input.sessionKey ||
        active.writerOwner !== this.writerOwner ||
        !Number.isSafeInteger(active.epoch) ||
        active.epoch <= 0
      ) {
        throw Error('STALE_SESSION_LEASE');
      }
      if (deps.verifySessionLease) {
        const valid = await deps.verifySessionLease(active.sessionKey, active.writerOwner, active.epoch);
        if (!valid) throw Error('STALE_SESSION_LEASE');
      }
      sessionWriterEpoch = active.epoch;
    } else {
      const lease = await deps.acquireSessionLease(input.sessionKey, this.writerOwner, this.leaseMs);
      sessionWriterEpoch = lease.sessionWriterEpoch;
      ownsLease = true;
    }
    try {
      const alreadyPresent = await deps.hasMessage(input.sessionId, dshMessageId);
      if (!alreadyPresent) {
        await deps.admitMessage(input.sessionId, dshMessageId, input.payload, sessionWriterEpoch);
        await deps.flushSession(input.sessionId);
      }
      await deps.markAdmitted();
      return {
        admitted: true,
        deduplicated: alreadyPresent,
        dshMessageId,
        sessionWriterEpoch,
      };
    } finally {
      if (ownsLease) {
        await deps.releaseSessionLease(input.sessionKey, this.writerOwner, sessionWriterEpoch);
      }
    }
  }

  /**
   * Register a durable wait atomically and re-check terminal state immediately after registration
   * to close the lost-wakeup race window between initial check and watch persistence.
   */
  async registerWaitWithRaceCheck(
    spec: WaitSpec,
    ops: {
      persistWait: (wait: WaitSpec) => Promise<void>;
      checkTerminal: (wait: WaitSpec) => Promise<{ terminal: boolean; summary: string; data?: unknown }>;
      cancelWait: (waitId: string) => Promise<void>;
    },
  ): Promise<{ waiting: true; wait: WaitSpec } | { waiting: false; summary: string; data?: unknown }> {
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

/**
 * Runtime guard asserting a `TaskCheckpoint` contains zero credential material.
 */
export function assertCleanCheckpoint(checkpoint: TaskCheckpoint): TaskCheckpoint {
  const serialized = JSON.stringify(checkpoint);
  if (/(?:token|password|secret|api_?key|authorization|private.?key|-----BEGIN)/i.test(serialized)) {
    throw Error('CHECKPOINT_CONTAINS_CREDENTIAL');
  }
  return checkpoint;
}
