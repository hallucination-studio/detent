import { expect, it } from 'vitest';
import { evaluateRunPass, parseScenarioSelector } from '../live-score.js';

it('selects either historical scenario or the ordered pair and never silently runs zero cases', () => {
  expect(parseScenarioSelector()).toEqual(['323', '324']);
  for (const id of ['323', '324']) expect(parseScenarioSelector(id)).toEqual([id]);
  for (const id of ['', 'all', '323,324', ' 323', '325'])
    expect(() => parseScenarioSelector(id)).toThrow('INVALID_DETENT_LIVE_ONLY');
});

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
