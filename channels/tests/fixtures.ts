import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import type { ActionProposal, ExecutionReceipt, Partition } from '../../executor/contracts.ts';

const cleanup: (() => unknown)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

export function scratch() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'detent-channel-')));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function using<T extends { close(): unknown }>(item: T): T {
  cleanup.push(() => item.close());
  return item;
}

export const owner: Partition = { channel: 'gitlab', permissionDomain: 'ops', projectId: 1, topic: 'issue/2',
  threadScope: 'timeline', speakerId: '7', audience: 'internal', internal: false };

export function proposal(overrides: Partial<ActionProposal> = {}): ActionProposal {
  return { id: 'D-12ABFF34', owner, project: 'app', effectId: 'a'.repeat(64), requestDigest: 'b'.repeat(64),
    policyDigest: 'c'.repeat(64), resourceScope: 'app:job', protectionEpoch: 1, carrier: 'http', serviceId: 'api',
    summary: 'run job', frozenRequest: { carrier: 'http', serviceId: 'api', method: 'POST', path: '/jobs', responseMode: 'json' },
    unknowns: 'health', minApprovers: 1, eligibleApprovers: ['gitlab:12'], autoApproveEligible: false, level: 'internal',
    expiresAt: new Date(Date.now() + 60000).toISOString(), createdAt: new Date().toISOString(), ...overrides };
}

export function receipt(p: ActionProposal, status: ExecutionReceipt['status'] = 'confirmed'): ExecutionReceipt {
  return { proposalId: p.id, effectId: p.effectId, requestDigest: p.requestDigest, status, appliedCount: 1,
    totalCount: 1, httpStatus: 201, summary: 'mechanical receipt', output: { jobId: '1234' },
    executedAt: new Date().toISOString(), ledgerSeq: 777, signature: 'signed' };
}
