import { randomInt, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { loadConfig } from '@detent/core';
import { createMySqlPool, initMySqlSchema } from '../../core/src/db/mysql.js';
import { MySqlDetentRepository } from '../../core/src/db/repository.js';
import { MySqlDeliveryAuditRepository, formatDeliveryExecutionsStatus } from '../src/index.js';

describe.runIf(process.env.DETENT_TEST_MYSQL === '1')('MySQL 8 delivery ledger', () => {
  let pool: Pool;
  let core: MySqlDetentRepository;
  const ledger = new MySqlDeliveryAuditRepository();
  beforeAll(async () => {
    pool = createMySqlPool(loadConfig(process.env));
    await initMySqlSchema(pool);
    core = new MySqlDetentRepository(pool);
    await ledger.init(pool);
  }, 120000);
  afterAll(async () => { await pool?.end(); });

  it('reserves each approved operation once, rotates due jobs, and preserves an unacknowledged terminal callback', async () => {
    const { id } = await core.getOrCreateSession(randomInt(1, 2 ** 30), 1, 'Release');
    const owner = randomUUID();
    await core.acquireSessionLease(id, owner, 120);
    const card = await core.createApprovalRequest(id, 'TOOL_USE', 'jms_job', {}, true, undefined, undefined, owner);
    const record = { sessionId: id, mrId: null, approvalId: card.id, agentProfile: 'env-rollout',
      jumpserverJobId: 'job:' + card.id, jumpserverJobUrl: '', playbookPath: 'site.yml', commitSha: 'a'.repeat(40),
      targetAssets: ['host'], status: 'UNCONFIRMED' as const };
    const attempts = await Promise.allSettled([ledger.recordExecution(record), ledger.recordExecution(record)]);
    expect(attempts.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(formatDeliveryExecutionsStatus(await ledger.listSessionExecutions(id))).toContain('待核对');
    const job = { jobId: randomUUID(), jobUrl: 'https://jms.test/job', status: 'PENDING' };
    await ledger.confirmSubmission(id, card.id, job);
    expect(await ledger.hasSessionJob(id, job.jobId)).toBe(true);
    expect(await ledger.listPendingExecutions()).toContainEqual(expect.objectContaining({ approvalId: card.id }));
    expect(await ledger.listPendingExecutions()).not.toContainEqual(expect.objectContaining({ approvalId: card.id }));
    for (const [age, delay] of [[1, 2], [16, 5], [120, 7], [7200, 120]]) {
      await pool.execute('UPDATE delivery_executions SET created_at=TIMESTAMPADD(SECOND,?,NOW(3)),next_poll_at=NOW(3) WHERE approval_id=?', [-age, card.id]);
      const claims = await Promise.all([ledger.listPendingExecutions(), ledger.listPendingExecutions()]);
      expect(claims.flat().filter(row => row.approvalId === card.id)).toHaveLength(1);
      const [rows] = await pool.execute<RowDataPacket[]>('SELECT TIMESTAMPDIFF(SECOND,created_at,next_poll_at) AS due_age FROM delivery_executions WHERE approval_id=?', [card.id]);
      expect(rows[0].due_age).toBe(age + delay);
    }
    expect(await ledger.completeExecution(id, job.jobId, 'SUCCESS', 'log unavailable', true)).toBe(true);
    expect(await ledger.completeExecution(id, job.jobId, 'FAILED', 'stale')).toBe(false);
    const [completed] = await ledger.listSessionExecutions(id);
    expect(completed).toMatchObject({ status: 'SUCCESS', logRetriesLeft: 3, callbackPending: 1 });
    expect((await Promise.all([ledger.claimLogAttempt(completed), ledger.claimLogAttempt(completed)])).sort()).toEqual([false, true]);
    await ledger.storeJobLog(completed.id, 'healthy');
    expect((await ledger.listSessionExecutions(id))[0]).toMatchObject({ outputSummary: 'healthy', logRetriesLeft: 0 });
    await ledger.acknowledgeCallback(id, job.jobId);
    expect((await ledger.listSessionExecutions(id))[0].callbackPending).toBeFalsy();
    await core.releaseSessionLease(id, owner);
  });
});
