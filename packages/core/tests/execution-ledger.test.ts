import { describe, expect, it } from 'vitest';
import { assetLockKey, envLockKey, normalizeLocks, refLockKey } from '../src/seams/execution.js';
import { InMemoryDetentRepository } from './memory-repository.js';

describe('execution locks', () => {
  it('preserves scope, target identity, strongest mode and acquisition order', () => {
    const env = envLockKey('hub', 'pre'), asset = assetLockKey('hub', 'h1');
    expect([env, asset, refLockKey('gitlab:one', 'g/app', 'refs/heads/main')]).toEqual([
      'env:hub:pre', 'asset:hub:h1', 'ref:gitlab:one:g/app:refs/heads/main',
    ]);
    expect(normalizeLocks([{ key: env, mode: 'IS' }, { key: asset, mode: 'X' }, { key: env, mode: 'X' }]))
      .toEqual([{ key: asset, mode: 'X' }, { key: env, mode: 'X' }]);
    expect(() => normalizeLocks([])).toThrow();
  });

  it('requires a leased session and approved tool permit; unknown retains the target', async () => {
    const repo = new InMemoryDetentRepository();
    const session = await repo.getOrCreateSession(3, 4, 'Deploy');
    await repo.acquireSessionLease(session.id, 'worker', 60);
    const approvalId = await repo.recordAutoApproval(session.id, 'deploy', {}, 'auto');
    const input = { sessionId: session.id, approvalId, dispatchOwner: 'worker', leaseMs: 10000, hubScope: 'hub',
      channel: 'deploy', toolName: 'deploy', providerVersion: '1', idempotencyKey: approvalId, targetEntityRef: 'pre',
      payload: {}, locks: [{ key: envLockKey('hub', 'pre'), mode: 'X' as const }] };
    await expect(repo.executionLedger.reserveExecution({ ...input, dispatchOwner: 'other' })).rejects.toThrow();
    await expect(repo.executionLedger.reserveExecution({ ...input, toolName: 'other' })).rejects.toThrow();
    const row = await repo.executionLedger.reserveExecution(input);
    expect(row.status).toBe('INTENT');
    expect(await repo.executionLedger.markUnconfirmed(row, 'lost reply')).toBe(true);
    expect(await repo.executionLedger.hasPendingExecution(session.id)).toBe(true);
    expect(await repo.executionLedger.abandonExecutionByHuman(session.id, row.id, 'reviewer verified target')).toBe(true);
    expect(await repo.executionLedger.hasUnconfirmedExecution(session.id)).toBe(false);
    await expect(repo.executionLedger.reserveExecution(input)).rejects.toThrow();
  });
});
