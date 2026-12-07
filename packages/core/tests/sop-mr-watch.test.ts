import type { RowDataPacket } from 'mysql2/promise';
import { expect, it, vi } from 'vitest';
import { Scenario } from '../../../scripts/e2e/sop-scenarios.js';

const session = { id: 's' } as Parameters<Scenario['mrWatch']>[0];
const mr = { target_project_id: 2, iid: 7 } as Parameters<Scenario['mrWatch']>[1];
it('accepts canceled audit history, requires a unique active MR watch and a consumed merge wake', async () => {
  const scenario = new Scenario({} as Scenario['ctx']);
  const rows = vi.spyOn(scenario, 'rows');
  const history = { status: 'CANCELED' };
  const pending = { id: 'active', status: 'PENDING' };
  const resolved = { status: 'RESOLVED', result_summary: '2!7 · merged', woke: 1 };
  for (const [state, records, success] of [
    ['PENDING', [history, pending], true], ['PENDING', [pending, pending], false],
    ['RESOLVED', [history, resolved, resolved], true], ['RESOLVED', [resolved, pending], false],
    ['RESOLVED', [history], false], ['RESOLVED', [{ ...resolved, woke: 0 }], false],
    ['RESOLVED', [{ ...resolved, result_summary: '2!7 · opened' }], false],
  ] as const) {
    rows.mockResolvedValueOnce([...records] as RowDataPacket[]);
    const result = scenario.mrWatch(session, mr, state);
    if (success) await expect(result).resolves.toHaveProperty('status', state);
    else await expect(result).rejects.toThrow();
  }
});
