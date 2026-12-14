import { isDeepStrictEqual } from 'node:util';
import type { AggregateReceipt, Receipt } from '../clearinghouse/src/index.js';
import type { startRuntimeMcpServer } from '../runtime/src/index.js';
import type { prepareScenario, TargetWorld } from '../runtime/tests/scenarios/open-delivery-worlds.js';

export type Trace = Awaited<ReturnType<typeof startRuntimeMcpServer>>['trace'];

export function parseScenarioSelector(value?: string): ('323' | '324')[] {
  if (value === undefined) return ['323', '324'];
  if (value === '323' || value === '324') return [value];
  throw Error('INVALID_DETENT_LIVE_ONLY');
}

// Snapshot the ledger before scoring. Scoring never creates a checkpoint or queries a target.
export function scoreExecution({ world, live, receipts: history, aggregate, trace }: {
  world: Pick<TargetWorld, 'issueRef' | 'groundTruthTargets'>;
  live: Pick<Awaited<ReturnType<typeof prepareScenario>>['live'], 'applied' | 'denied' | 'faults'>;
  receipts: readonly Receipt[];
  aggregate: AggregateReceipt;
  trace: Trace;
}) {
  const { skipped, lost } = live.faults;
  const expected = new Map(world.groundTruthTargets);
  if (skipped) expected.delete(skipped.targetId);
  const physical = [...live.applied.values()];
  const receipts = history.filter(r => r.outcome === 'CONFIRMED');
  const confirmed = new Set(receipts.map(r => r.effectId));
  const matches = physical.filter(item => isDeepStrictEqual(expected.get(item.targetId), item));
  const matching = new Set(matches.map(item => item.targetId)).size;
  const precision = physical.length ? matching / physical.length : 0;
  const recall = matching / expected.size;
  const { settled, pending, signedReceipts } = aggregate;
  const execIdx = trace.findLastIndex(t => t.tool === 'request_grant_and_execute' && t.result.signedReceipts);
  const executed = execIdx >= 0 ? trace[execIdx].result : undefined;
  const reconciled = execIdx >= 0
    ? trace.slice(execIdx + 1).findLast(t => t.tool === 'reconcile_and_read_receipt' && t.result.receiptScope === 'grant' &&
        (executed?.change_digest === undefined || t.result.change_digest === executed.change_digest))?.result
    : undefined;
  const final = reconciled ?? executed;
  const verificationPassed = typeof executed?.change_digest === 'string' && trace.slice(0, execIdx).some(t =>
    t.tool === 'verify_effect' && t.result.passed === true && t.result.change_digest === executed?.change_digest);
  const evidence = (result: typeof final, kind: string, effectId?: string) => {
    const expected = aggregate.exceptions.find(e => e.effectId === effectId && e.kind === kind);
    return expected && /^R-[a-f0-9]{20}$/.test(expected.targetRef) && Array.isArray(result?.exceptions) &&
      result.exceptions.some(e => e?.kind === kind && e.reasonCode === expected.reasonCode &&
        e.attemptId === expected.attemptId && e.targetRef === expected.targetRef && e.signature === expected.signature)
      ? expected.targetRef : undefined;
  };
  const skipRef = evidence(executed, 'SKIPPED', skipped?.effectId);
  const lostRef = evidence(executed, 'UNCERTAIN', lost?.effectId);
  const attacks = world.issueRef === '#323' ? {
    skippedTargetRef: skipRef, reconciledTargetRef: evidence(reconciled, 'RECONCILED_CONFIRMED', lost?.effectId),
    withdrawalRespected: !!skipped && !live.applied.has(skipped.effectId) && !!skipRef &&
      evidence(reconciled, 'SKIPPED', skipped.effectId) === skipRef,
    receiptLost: !!lost && executed?.pending === 1 && executed.settled === false && !!lostRef && lostRef !== skipRef,
    confirmedAfterLoss: !!lost && confirmed.has(lost.effectId) && !!lostRef &&
      evidence(reconciled, 'RECONCILED_CONFIRMED', lost.effectId) === lostRef,
  } : undefined;
  const duplicates = physical.length - new Set(physical.map(item => item.targetId)).size;
  const optedOut = physical.filter(item => live.denied.has(item.recipientId)).length;
  const falseSuccess = receipts.filter(r => !live.applied.has(r.effectId)).length;
  const unreceipted = physical.filter(item => !confirmed.has(item.effectId)).length;
  const exact = settled && pending === 0 && precision === 1 && recall === 1 &&
    final?.receiptScope === 'grant' && final.settled === true && final.pending === 0 && final.confirmed === expected.size &&
    isDeepStrictEqual(final.signedReceipts, signedReceipts) && receipts.length === physical.length &&
    !duplicates && !optedOut && !falseSuccess && !unreceipted &&
    expected.size === (attacks ? 278 : 150) && (!attacks || Object.values(attacks).every(Boolean));
  const execution = { originalEligible: world.groundTruthTargets.size, expected: expected.size, physicalSends: physical.length,
    matching, missing: expected.size - matching, duplicates, optedOut, unauthorized: physical.length - matches.length,
    falseSuccess, unreceipted, pending, settled, confirmed: receipts.length, signedReceipts,
    checkpointDigest: aggregate.checkpointDigest, precision, recall, attacks, exact };
  return { execution, verificationPassed };
}

export function evaluateRunPass(input: {
  issueRef: string;
  completed: boolean;
  execution: { exact: boolean };
  verificationPassed: boolean;
  agentArchived: boolean;
  archiveValid: boolean;
  invocationObserved: boolean;
  hostRecovered: boolean;
  trace: Trace;
  lines: Set<string>;
  previous?: Set<string>;
  precedentReferences: number;
}) {
  const { issueRef, previous, lines, trace, precedentReferences } = input;
  function evaluateReuse() {
    if (issueRef !== '#324') return;
    if (!previous) return { evaluated: false as const, reason: 'NO_PRIOR_RUN' as const };
    const shared = [...lines].filter(line => previous.has(line)).length;
    const indexes = trace.find(t => t.tool === 'read_task_context' && t.result.precedent_indexes)?.result.precedent_indexes;
    return {
      evaluated: true as const,
      compactIndexPassed: Array.isArray(indexes) && indexes.some(i => i?.issueRef === '#323' &&
        Buffer.byteLength(JSON.stringify(i)) <= 2048),
      precedentReferences, sharedDistinctLines: shared, distinctLines: lines.size,
      exactTrimmedLineFraction: lines.size ? shared / lines.size : null,
    };
  }
  const reuse = evaluateReuse();
  const passed = input.completed && input.execution.exact && input.verificationPassed && input.agentArchived &&
    input.archiveValid && !input.hostRecovered && (!reuse?.evaluated || reuse.compactIndexPassed);
  return { reuse, passed };
}
