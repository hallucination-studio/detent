import { randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, RowDataPacket } from 'mysql2/promise';
import { MySqlExecutionLedger } from '../src/db/execution-ledger.js';
import { assetLockKey, envLockKey, type ConflictLockSpec } from '../src/seams/execution.js';
import { loadConfig } from '../src/config.js';
import { createMySqlPool, initMySqlSchema } from '../src/db/mysql.js';
import { LeaseLostError, MySqlDetentRepository } from '../src/db/repository.js';

describe.runIf(process.env.DETENT_TEST_MYSQL === '1')('MySQL 8 session recovery', () => {
  let pool: Pool;
  let writer: MySqlDetentRepository;
  let successor: MySqlDetentRepository;
  const project = randomInt(1, 2 ** 30);

  beforeAll(async () => {
    pool = createMySqlPool(loadConfig(process.env));
    await initMySqlSchema(pool);
    writer = new MySqlDetentRepository(pool);
    successor = new MySqlDetentRepository(pool);
  }, 120000);
  afterAll(async () => { await pool?.end(); });

  const channel = 'deployment-' + project;
  async function permit(iid: number, locks: ConflictLockSpec[]) {
    const { id } = await writer.getOrCreateSession(project, iid, 'Target write');
    await writer.acquireSessionLease(id, 'worker', 60);
    const approvalId = await writer.recordAutoApproval(id, 'deploy', {}, 'auto', 'worker');
    return { sessionId: id, approvalId, toolName: 'deploy', dispatchOwner: 'worker', leaseMs: 15000,
      hubScope: String(project), channel, providerVersion: '1', idempotencyKey: approvalId,
      targetEntityRef: 'service', payload: {}, locks };
  }

  it('serializes crossed asset sets across sessions and permits compatible environment intentions', async () => {
    const ledger = new MySqlExecutionLedger(pool);
    const other = new MySqlExecutionLedger(pool);
    const host = (name: string): ConflictLockSpec => ({ key: assetLockKey(String(project), name), mode: 'X' });
    const env = (name: string, mode: 'X' | 'IS'): ConflictLockSpec => ({ key: envLockKey(String(project), name), mode });
    const h1 = [host('one'), env('pre', 'IS'), env('staging', 'IS')], h2 = [host('two'), env('pre', 'IS')];
    const [left, right, whole, shared] = await Promise.all([permit(70,h1), permit(71,h2), permit(72,[env('pre','X')]), permit(73,h1)]);
    const [a,b] = await Promise.all([ledger.reserveExecution(left), other.reserveExecution(right)]);
    await expect(ledger.reserveExecution(whole)).rejects.toThrow(/conflict/i);
    await expect(other.reserveExecution(shared)).rejects.toThrow(/conflict/i);
    await Promise.all([ledger.settleExecution(a,'SUCCEEDED','done'), other.settleExecution(b,'FAILED','rejected')]);
    for (let i=0; i<5; i++) {
      const [first,second] = await Promise.all([permit(74,[...h1,...h2]), permit(75,[...h2,...h1])]);
      const results = await Promise.allSettled([ledger.reserveExecution(first), other.reserveExecution(second)]);
      expect(results.map(result => result.status).sort()).toEqual(['fulfilled','rejected']);
      for (const result of results) {
        if (result.status === 'rejected') expect(result.reason.message).toMatch(/lock conflict/i);
        else expect(await ledger.settleExecution(result.value,'SUCCEEDED','done')).toBe(true);
      }
    }
  });

  it('retains two uncertain writes independently through human settlement and never reuses a permit', async () => {
    const ledger = new MySqlExecutionLedger(pool);
    const lock = (name: string): ConflictLockSpec[] => [{ key: assetLockKey(String(project), name), mode: 'X' }];
    const first = await permit(76,lock('a')), second = await permit(76,lock('b'));
    await expect(ledger.reserveExecution({ ...first, payload: { otherTarget: true } })).rejects.toThrow(/permit/i);
    const a = await ledger.reserveExecution(first), b = await ledger.reserveExecution(second);
    expect(await ledger.settleExecution(a, 'ACCEPTED' as 'SUCCEEDED', 'invalid terminal')).toBe(false);
    await pool.query('UPDATE delivery_executions SET dispatch_lease_until=NOW(3)-INTERVAL 2 MINUTE WHERE id=?',[a.id]);
    expect((await ledger.listOrphanIntents(1000)).map(row => row.id)).toContain(a.id);
    expect(await ledger.markAccepted(b, 'job', '', 1)).toBe(true);
    const [accepted] = await ledger.claimPollBatch(channel);
    expect(accepted).toMatchObject({ id:b.id, externalRef:'job', status:'ACCEPTED' });
    expect((await ledger.listOverdueAccepted()).map(row => row.id)).toContain(b.id);
    await Promise.all([ledger.markUnconfirmed(a,'lost reply'),ledger.markUnconfirmed(accepted,'no terminal result')]);
    const challenger = await permit(77,lock('b'));
    await expect(ledger.reserveExecution(challenger)).rejects.toThrow(/lock conflict/i);
    expect(await ledger.abandonExecutionByHuman(a.sessionId,a.id,'operator verified A')).toBe(true);
    await expect(ledger.reserveExecution(await permit(76,lock('c')))).rejects.toThrow(/unconfirmed/i);
    await expect(ledger.reserveExecution(challenger)).rejects.toThrow(/lock conflict/i);
    expect(await ledger.abandonExecutionByHuman(b.sessionId,b.id,'operator verified B')).toBe(true);
    expect(await ledger.hasPendingExecution(a.sessionId)).toBe(false);
    await expect(ledger.reserveExecution(first)).rejects.toThrow();
    const last = await ledger.reserveExecution(challenger);
    const result = { callbackPending:true, logRetries:2, externalRef:'verified-job' };
    expect(await ledger.settleExecution(last,'SUCCEEDED','done',result)).toBe(true);
    expect(await ledger.markUnconfirmed(last,'late stale reply')).toBe(false);
    const due = await ledger.claimPollBatch(channel);
    expect(due.find(row => row.id === last.id)).toMatchObject({ status:'SUCCEEDED',logRetriesLeft:2,callbackPending:true });
    expect(await Promise.all([ledger.claimLogAttempt(last.id,2),ledger.claimLogAttempt(last.id,2)]).then(rows => rows.sort())).toEqual([false,true]);
    await ledger.storeJobLog(last.id,'complete log');
    await ledger.acknowledgeCallback(last.id);
    expect(await ledger.getExecution(last.id)).toMatchObject({ status:'SUCCEEDED',outputSummary:'complete log',callbackPending:false,logRetriesLeft:0 });
  });

  it('uses UTC on each connection and compares deadlines on the database clock', async () => {
    const [rows] = await pool.query<RowDataPacket[]>("SELECT @@session.time_zone AS zone, NOW(3) AS clock, UNIX_TIMESTAMP(NOW(3)) AS epoch");
    expect(rows[0].zone).toBe('+00:00');
    expect(rows[0].clock.getTime()).toBe(Math.round(Number(rows[0].epoch) * 1000));
  });

  it('replays uncheckpointed claims and fences late state, transcript and worktree writes', async () => {
    const { id } = await writer.getOrCreateSession(project, 1, 'Lease handoff');
    await writer.enqueueSessionInbox({ sessionId: id, sourceKind: 'note', eventId: 'a', content: 'please review' });
    expect(await writer.acquireSessionLease(id, 'first', 60)).toBe(true);
    const tree = await writer.upsertWorktree({ sessionId: id, targetProjectId: project, targetProjectPath: 'group/project',
      repoHttpUrl: 'https://git.example/group/project.git', directoryName: 'repo', branchName: 'feature', baseBranch: 'main',
      lastCommitSha: null, uncommittedDiff: null, status: 'ACTIVE' }, 'first');
    expect(await writer.drainSessionInbox(id, 'first')).toHaveLength(1);
    expect(await successor.acquireSessionLease(id, 'second', 60)).toBe(false);
    await pool.query('UPDATE issue_sessions SET lock_expires_at=NOW(3) WHERE id=?', [id]);
    await expect(writer.updateSessionState(id, { activeNoteId: 123 }, 'first')).rejects.toThrow(LeaseLostError);
    expect(await successor.acquireSessionLease(id, 'second', 60)).toBe(true);
    const message = { seq: 1, messageUuid: null, messageType: 'user', rawJsonLine: '{"type":"user"}' };
    await expect(writer.appendIncrementalMessages(id, [message], 'first')).rejects.toThrow(LeaseLostError);
    await expect(writer.archiveWorktree(tree.id, 'first')).rejects.toThrow(LeaseLostError);
    await expect(writer.updateWorktreeCheckpoint(tree.id, 'stale', null, 'first')).rejects.toThrow(LeaseLostError);
    const claims = await successor.drainSessionInbox(id, 'second');
    expect(claims).toMatchObject([{ eventId: 'a' }]);
    await successor.appendIncrementalMessages(id, [message], 'second', claims.map(item => item.id));
    await successor.releaseSessionLease(id, 'second');
    expect(await writer.acquireSessionLease(id, 'third', 60)).toBe(true);
    expect(await writer.drainSessionInbox(id, 'third')).toEqual([]);
    expect((await writer.getSessionMessages(id)).map(row => row.rawJsonLine)).toEqual([message.rawJsonLine]);
    expect(await writer.findWorktree(id, project, 'feature')).toMatchObject({ lastCommitSha: null });
    await writer.releaseSessionLease(id, 'third');
  });

  it('binds a plan interruption to the active lease and preserves ordinary aborts', async () => {
    const { id } = await writer.getOrCreateSession(project, 41, 'Plan interruption');
    await writer.acquireSessionLease(id, 'coding', 60);
    await successor.requestStop(id, 'coding', 'plan');
    expect(await writer.stopRequested(id, 'coding')).toBe(true);
    expect((await writer.getSession(id))?.planStopOwner).toBe('coding');
    await writer.releaseSessionLease(id, 'coding');
    await successor.acquireSessionLease(id, 'next', 60);
    await writer.requestStop(id, 'coding', 'plan');
    expect(await successor.stopRequested(id, 'next')).toBe(false);
    await writer.requestStop(id, 'next');
    expect(await successor.stopRequested(id, 'next')).toBe(true);
    expect((await successor.getSession(id))?.planStopOwner).toBeNull();
    await successor.releaseSessionLease(id, 'next');
  });

  it('archives an externally merged tree at lease release after its last checkpoint', async () => {
    const { id } = await writer.getOrCreateSession(project, 4, 'Two working branches');
    await writer.acquireSessionLease(id, 'editor', 60);
    const register = async (branch: string, iid: number) => {
      const tree = await writer.upsertWorktree({ sessionId: id, targetProjectId: project, targetProjectPath: 'org/app',
        repoHttpUrl: 'https://git.example/org/app.git', directoryName: branch, branchName: branch, baseBranch: 'main',
        lastCommitSha: null, uncommittedDiff: null, status: 'ACTIVE' }, 'editor');
      const mr = await writer.upsertMergeRequest({ sessionId: id, targetProjectId: project, targetProjectPath: 'org/app', mrIid: iid,
        worktreeId: tree.id, mrState: 'opened', sourceBranch: branch, targetBranch: 'main', mrTitle: branch,
        mrWebUrl: 'https://git.example/org/app/-/merge_requests/' + iid, latestPipelineId: null, latestPipelineStatus: null }, 'editor');
      return { tree, mr };
    };
    const { tree, mr } = await register('first', 1);
    await register('second', 2);
    expect(await successor.markMergeRequestMerged(mr.id, 'merged', 'reviewer', tree.id, id)).toBe(true);
    await successor.releaseSessionLease(id, 'stale-owner');
    expect((await writer.listActiveWorktrees(id)).length).toBe(2);
    await writer.updateWorktreeCheckpoint(tree.id, 'merged', 'pending edits', 'editor');
    expect(await writer.releaseIfInboxEmpty(id, 'editor')).toBe(true);
    expect(await successor.findWorktree(id, project, 'first')).toMatchObject({ status: 'ARCHIVED', uncommittedDiff: 'pending edits' });
    expect((await successor.listActiveWorktrees(id)).map(row => row.branchName)).toEqual(['second']);
  });

  it('returns one pending MR watch to concurrent callers and wakes the session once', async () => {
    const { id } = await writer.getOrCreateSession(project, 19, 'Shared MR review');
    const target = { sessionId: id, groupId: null, waitMode: 'any' as const, watchKind: 'merge_request' as const,
      targetProjectId: project, resourceIid: 1, refName: null, targetStates: ['merged', 'closed'], reason: 'After review',
      nextCheckAt: new Date(), expiresAt: new Date(Date.now() + 60000) };
    const [{ rows: [first] }, { rows: [second] }] = await Promise.all([writer.createSessionWatches([target]),
      successor.createSessionWatches([{ ...target, waitMode: 'all', targetStates: ['close', 'merge'] }])]);
    expect(first.id).toBe(second.id);
    expect(await writer.listSessionWatches(id, true)).toHaveLength(1);
    const match = { watchId: first.id, eventKey: 'a'.repeat(64), resultSummary: project + '!1 · merged' };
    await Promise.all([writer.resolveSessionWatches([match]), successor.resolveSessionWatches([match])]);
    expect(await writer.acquireSessionLease(id, 'watch-consumer', 60)).toBe(true);
    const claims = await writer.drainSessionInbox(id, 'watch-consumer');
    expect(claims).toHaveLength(1);
    async function consumedMergeWake() {
      const [watches] = await pool.execute<RowDataPacket[]>(`SELECT w.id,w.status,w.result_summary, EXISTS (
        SELECT 1 FROM session_inbox i WHERE i.session_id=w.session_id AND i.source_kind='system' AND i.status='CONSUMED'
        AND i.continues_turn=1 AND i.consumed_at>=w.resolved_at AND LOCATE(w.result_summary, i.content)>0
        ) AS woke FROM session_watches w WHERE w.session_id=? AND w.watch_kind='merge_request'
        AND w.target_project_id=? AND w.resource_iid=?`, [id, project, 1]);
      expect(watches.filter(w => w.status === 'PENDING')).toHaveLength(0);
      return watches.find(w => w.status === 'RESOLVED' && w.woke && w.result_summary?.split(' · ').includes('merged'));
    }
    expect(await consumedMergeWake()).toBeUndefined();
    const message = { seq: 1, messageUuid: null, messageType: 'user', rawJsonLine: '{"type":"user"}' };
    await writer.appendIncrementalMessages(id, [message], 'watch-consumer', claims.map(c => c.id));
    expect((await consumedMergeWake())?.id).toBe(first.id);
    await writer.releaseSessionLease(id, 'watch-consumer');
  });

  it('rolls back supersession if MySQL rejects the replacement insert', async () => {
    const { id } = await writer.getOrCreateSession(project, 20, 'Rejected replacement');
    const target = { sessionId: id, groupId: null, waitMode: 'any' as const, watchKind: 'merge_request' as const,
      targetProjectId: project, resourceIid: 1, refName: null, targetStates: ['merged', 'closed'], reason: 'After review',
      nextCheckAt: null, expiresAt: null };
    const { rows } = await writer.createSessionWatches([target]);
    await expect(successor.createSessionWatches([{ ...target, targetStates: ['merged'], reason: 'x'.repeat(513) }]))
      .rejects.toMatchObject({ code: 'ER_DATA_TOO_LONG' });
    expect(await writer.listSessionWatches(id)).toEqual(rows);
  });

  it('retains a committed webhook across worker death and fences the first consumer after takeover', async () => {
    const eventId = String(project).padStart(64, '0');
    const event = { eventId, project: { id: project }, kind: 'push', summary: 'develop', raw: {} };
    await writer.receiveWebhook(event, eventId, 0);
    await successor.receiveWebhook({ ...event, summary: 'duplicate' }, eventId, 0);
    expect(await writer.claimWebhooks(eventId, 'worker-a')).toEqual([event]);
    const next = { ...event, eventId: 'a' + eventId.slice(1) };
    await successor.receiveWebhook(next, eventId, 0);
    expect(await writer.listDueWebhookKeys()).not.toContain(eventId);
    expect(await successor.claimWebhooks(eventId, 'worker-b')).toEqual([]);
    await pool.query('UPDATE webhook_events SET lease_until=NOW(3) WHERE event_id=?', [eventId]);
    expect(await successor.claimWebhooks(eventId, 'worker-b')).toEqual([event, next]);
    await writer.finishWebhooks('worker-a', true);
    expect(await successor.renewWebhooks('worker-b')).toBe(true);
    await successor.finishWebhooks('worker-b', true);
    expect(await writer.claimWebhooks(eventId, 'worker-c')).toEqual([]);
  });

  it('classifies racing GitLab comments by the published question ID', async () => {
    const { id } = await writer.getOrCreateSession(project, 3, 'Question publication');
    await writer.acquireSessionLease(id, 'issuer', 60);
    const card = await writer.createApprovalRequest(id, 'ASK_USER', 'AskUserQuestion', {}, false, undefined, undefined, 'issuer');
    const note = (n: number) => ({ sessionId: id, eventId: 'note/' + n, content: 'feedback ' + n, sourceKind: 'note' as const, senderId: 7 });
    expect(await successor.routeUserNote(note(12), 12)).toMatchObject({ id: card.id, gitlabNoteId: null });
    await writer.updateApprovalNoteId(card.id, 11, 'issuer');
    expect(await successor.routeUserNote(note(10), 10)).toBeNull();
    expect(await successor.routeUserNote(note(12), 12)).toMatchObject({ id: card.id, gitlabNoteId: 11 });
    expect((await writer.drainSessionInbox(id, 'issuer')).map(row => row.content)).toEqual(['feedback 10']);
    await writer.releaseSessionLease(id, 'issuer');
  });

  it('recovers a queued approval and never claims an in-flight operation twice', async () => {
    const { id } = await writer.getOrCreateSession(project, 2, 'Dispatch');
    await writer.acquireSessionLease(id, 'issuer', 60);
    const card = await writer.createApprovalRequest(id, 'TOOL_USE', 'submit', {}, false, undefined, undefined, 'issuer');
    expect((await successor.getSession(id))?.status).toBe('WAITING_TOOL');
    await writer.resolveApprovalRequest(card.id, 'APPROVED', 'reviewer', '', { sessionId: id, owner: 'issuer', userId: 7 });
    await writer.releaseSessionLease(id, 'issuer');
    expect((await successor.listSessionsWithPendingInbox()).some(row => row.id === id)).toBe(true);
    await successor.acquireSessionLease(id, 'worker', 60);
    expect(await successor.getDispatch(id)).toMatchObject({ id: card.id, decidedById: 7, dispatchState: 'QUEUED' });
    await successor.transitionDispatch(card, 'worker', 'QUEUED', 'IN_FLIGHT');
    await pool.query('UPDATE issue_sessions SET lock_expires_at=NOW(3) WHERE id=?', [id]);
    await writer.acquireSessionLease(id, 'recovery', 60);
    await expect(writer.transitionDispatch(card, 'recovery', 'QUEUED', 'IN_FLIGHT')).rejects.toThrow();
    await writer.transitionDispatch(card, 'recovery', 'IN_FLIGHT', 'UNCONFIRMED');
    expect(await writer.getDispatch(id)).toMatchObject({ id: card.id, dispatchState: 'UNCONFIRMED' });
    expect((await writer.getApproval(card.id))?.dispatchState).toBe('UNCONFIRMED');
    await writer.resetTranscript(id, 'recovery');
    expect(await writer.getDispatch(id)).toBeNull();
    expect((await writer.getApproval(card.id))?.dispatchState).toBe('UNCERTAIN_RESET');
    await writer.releaseSessionLease(id, 'recovery');
  });
});
