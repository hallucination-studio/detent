import type { NewSessionWatch } from '../src/db/repository.js';

export function pipelineTarget(sessionId: string, targetProjectId: number, resourceIid: number | null, refName: string): NewSessionWatch {
  return { sessionId, targetProjectId, resourceIid, refName, watchKind: 'pipeline', waitMode: 'any', groupId: null,
    targetStates: ['success', 'failed', 'canceled', 'skipped'], reason: 'Verify the pipeline result', expiresAt: null, nextCheckAt: null };
}
