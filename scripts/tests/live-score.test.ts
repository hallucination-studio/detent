import { expect, it } from 'vitest';
import type { AggregateReceipt } from '../../clearinghouse/src/index.js';
import { fixture, population } from '../../effects/tests/fixtures.js';
import { projectReceiptException } from '../../verification/src/index.js';
import { evaluateRunPass, parseScenarioSelector, scoreExecution, type Trace } from '../live-score.js';

it('selects either historical scenario or the ordered pair and never silently runs zero cases', () => {
  expect(parseScenarioSelector()).toEqual(['323', '324']);
  for (const id of ['323', '324']) expect(parseScenarioSelector(id)).toEqual([id]);
  for (const id of ['', 'all', '323,324', ' 323', '325'])
    expect(() => parseScenarioSelector(id)).toThrow('INVALID_DETENT_LIVE_ONLY');
});

it('compares only the latest matching grant view with independent physical and signed evidence', async () => {
  const f = await fixture(population(279, 221, 100_000));
  try {
    const [lost, skipped] = f.batch.items;
    const world = { issueRef: '#323', groundTruthTargets: new Map(f.batch.items.map(i => [i.targetId, i])) };
    const live = { faults: { lost, skipped }, denied: new Set([skipped.recipientId]),
      applied: new Map(f.batch.items.filter(i => i !== skipped).map(i => [i.effectId, i])) };
    f.lose.add(lost.effectId);
    f.drift.set(skipped.effectId, { status: 'PREFERENCE_CHANGED' });
    const grantId = await f.approve();
    const change_digest = (await f.ledger.getGrant(grantId)).changeDigest;
    const pending = await f.execute(grantId);
    const aggregate = await f.gateway.reconcileScope(f.batch.resourceScope, grantId);
    const receipts = await f.ledger.listReceipts(f.batch.resourceScope);
    const view = (r: AggregateReceipt) => ({ receiptScope: 'grant', change_digest, settled: r.settled,
      pending: r.pending, confirmed: r.confirmed, signedReceipts: r.signedReceipts,
      exceptions: r.exceptions.map(projectReceiptException) });
    const reconcile = 'reconcile_and_read_receipt';
    const execution = { tool: 'request_grant_and_execute', result: view(pending) };
    const settled = { tool: reconcile, result: view(aggregate) };
    const trace: Trace = [
      { tool: reconcile, result: { receiptScope: 'resource', settled: true, pending: 0, confirmed: 0 } },
      { tool: 'verify_effect', result: { passed: true, change_digest } },
      execution,
    ];
    const score = () => scoreExecution({ world, live, receipts, aggregate, trace });
    expect(score().execution.exact).toBe(false);
    trace.push(settled);
    expect(score()).toMatchObject({ verificationPassed: true, execution: { exact: true, confirmed: 278,
      attacks: { withdrawalRespected: true, receiptLost: true, confirmedAfterLoss: true,
        skippedTargetRef: expect.stringMatching(/^R-/), reconciledTargetRef: expect.stringMatching(/^R-/) } } });
    for (const field of ['targetRef', 'attemptId', 'kind', 'reasonCode', 'signature']) {
      const forged = structuredClone(settled);
      Object.assign(forged.result.exceptions.find(e => e.kind === 'RECONCILED_CONFIRMED')!, { [field]: 'other' });
      trace.push(forged);
      expect(score().execution.exact).toBe(false);
      trace.pop();
    }
    trace.push({ tool: reconcile, result: { ...view(pending), receiptScope: 'resource' } },
      { tool: reconcile, result: { ...view(pending), change_digest: 'other' } });
    expect(score().execution.exact).toBe(true);
    trace.push({ tool: reconcile, result: view(pending) });
    expect(score().execution.exact).toBe(false);
    trace.push(settled, execution);
    expect(score().execution.exact).toBe(false);
    trace.push(settled);
    trace[1].result.change_digest = 'other';
    expect(score()).toMatchObject({ verificationPassed: false, execution: { exact: true } });
  } finally { await f.dispose(); }
}, 300_000);

const good = { issueRef: '#323', completed: true, verificationPassed: true, execution: { exact: true },
  agentArchived: true, archiveValid: true, invocationObserved: false, hostRecovered: false,
  lines: new Set(['independent line']), trace: [], precedentReferences: 0 };

it('treats invocation as diagnostic and refuses host substitution or invalid archives', () => {
  expect(evaluateRunPass(good).passed).toBe(true);
  for (const change of [{ agentArchived: false, hostRecovered: true }, { archiveValid: false },
    { completed: false }, { execution: { exact: false } }, { verificationPassed: false }])
    expect(evaluateRunPass({ ...good, invocationObserved: true, ...change }).passed).toBe(false);
});

it('reports unevaluated standalone reuse and verifies a compact predecessor index in paired runs', () => {
  const second = { ...good, issueRef: '#324' };
  expect(evaluateRunPass(second)).toEqual({ passed: true, reuse: { evaluated: false, reason: 'NO_PRIOR_RUN' } });
  const paired = { ...second, previous: good.lines };
  expect(evaluateRunPass(paired).passed).toBe(false);
  const context = (summary: string) => [{ tool: 'read_task_context', result: { precedent_indexes: [{ issueRef: '#323', summary }] } }];
  expect(evaluateRunPass({ ...paired, trace: context('short') })).toMatchObject({
    passed: true, reuse: { evaluated: true, compactIndexPassed: true, sharedDistinctLines: 1 } });
  expect(evaluateRunPass({ ...paired, trace: context('过长'.repeat(600)) }).passed).toBe(false);
});
