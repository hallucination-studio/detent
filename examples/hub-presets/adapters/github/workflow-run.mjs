import { common, unknown, workflow } from './adapter.mjs';

export const meta = { ...common, id: 'github.workflow-run', effect: 'read', input: { runId: { type: 'integer', min: 1 } } };
export const reads = ({ resource }) => [workflow(resource)];

export function interpret({ response, input }) {
  if (!response || input?.runId !== undefined && response.id !== input.runId) return unknown;
  const { status, conclusion } = response;
  if (status === 'completed') {
    if (conclusion === 'success') return { state: 'applied' };
    if (['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale', 'skipped', 'neutral']
      .includes(conclusion)) return { state: 'rejected' };
  }
  return ['queued', 'in_progress', 'pending', 'requested', 'waiting'].includes(status) ? { state: 'pending' } : unknown;
}
