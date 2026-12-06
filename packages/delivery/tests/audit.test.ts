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

  it('records a successful inspection with its session, targets and completion time', async () => {
    const { id } = await core.getOrCreateSession(randomInt(1, 2 ** 30), 1, 'Inspect');
    const started = new Date(Date.now() - 1000);
    await ledger.recordInspection(id, 'pre', ['host'], started);
    const [rows] = await pool.execute<RowDataPacket[]>('SELECT * FROM delivery_inspections WHERE session_id=?', [id]);
    expect(rows).toMatchObject([{ environment: 'pre', target_assets: ['host'], started_at: started }]);
    expect(rows[0].finished_at.getTime()).toBeGreaterThanOrEqual(started.getTime());
  });

  it('requires one post-deployment inspection covering every target in the current station', async () => {
    const { id } = await core.getOrCreateSession(randomInt(1, 2 ** 30), 1, 'Deploy');
    const other = await core.getOrCreateSession(randomInt(1, 2 ** 30), 2, 'Other');
    const finished = new Date(Date.now() - 2000);
    const assets = ['host-a', 'host-b'];
    const accepted = () => ledger.hasDeploymentInspection(id, 'pre', finished, assets);
    await ledger.recordInspection(other.id, 'pre', assets, finished);
    await ledger.recordInspection(id, 'dev', assets, finished);
    await ledger.recordInspection(id, 'pre', assets, new Date(finished.getTime() - 1));
    await ledger.recordInspection(id, 'pre', [assets[0]], finished);
    await ledger.recordInspection(id, 'pre', [assets[1]], finished);
    expect(await accepted()).toBe(false);
    await ledger.recordInspection(id, undefined, [...assets, 'host-c'], finished);
    expect(await accepted()).toBe(true);
    expect(await ledger.hasDeploymentInspection(id, 'pre', finished, [])).toBe(false);
    await ledger.recordInspection(id, 'pre', assets, new Date(finished.getTime() + 1));
    expect(await ledger.hasDeploymentInspection(id, 'pre', new Date(finished.getTime() + 1), assets)).toBe(true);
  });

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
