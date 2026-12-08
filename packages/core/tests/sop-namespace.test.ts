import { expect, it, onTestFinished, vi } from 'vitest';
import * as checks from '../../../scripts/e2e/scenario-checks.js';
import { runScenario } from '../../../scripts/e2e/sop-scenarios.js';

it.each([['sop7', 'demo-e2e'], ['sop9', 'order-e2e']] as const)(
  '%s waits for namespace removal after the scenario stops', async (sop, namespace) => {
    let stopped = false;
    const target = vi.spyOn(checks, 'targetCommand').mockImplementation(async (_host, _kubectl, verb) => {
      if (verb === 'get') stopped = true;
      return '';
    });
    onTestFinished(() => target.mockRestore());
    const ctx = { gitlab: { getFile: async () => 'chart conventions', upsertFile: vi.fn(), lookupProject: async () => null },
      stack: { targetContainerName: 'target' }, helm: { id: 2 }, groupPath: 'fixture', timeoutMs: 1000,
      sopDeadline: performance.now() + 1000, checkRunning() { if (stopped) throw Error('scenario stopped'); },
    } as unknown as Parameters<typeof runScenario>[1];
    await expect(runScenario(sop, ctx)).rejects.toThrow('scenario stopped');
    expect(target.mock.lastCall).toEqual(['target', 'kubectl', 'delete', 'namespace', namespace, '--ignore-not-found', '--timeout=75s']);
  },
);
