import { expect, it, vi } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import { loadConfig } from '../src/config.js';
import { createMySqlPool, initMySqlSchema } from '../src/db/mysql.js';
import { MySqlDetentRepository } from '../src/db/repository.js';
import { InMemoryDetentRepository } from './memory-repository.js';

async function setup() {
  const repo = new InMemoryDetentRepository();
  const { id } = await repo.getOrCreateSession(1, 42, 'Example');
  return { repo, id };
}
it('reads approval inputs from native MySQL JSON and JSON strings', async () => {
  const pool = createMySqlPool(loadConfig({}));
  try {
    const query = vi.spyOn(pool, 'query');
    const repo = new MySqlDetentRepository(pool);
    const input = { questions: [{ question: '目标分支？' }] };
    for (const value of [input, JSON.stringify(input)]) {
      query.mockResolvedValue([[{ tool_input: value } as RowDataPacket], []]);
      const rows = await Promise.all([
        repo.getApproval('a'), repo.getApprovalByNoteId('s', 1),
        repo.getLatestApproval('s'), repo.getLatestPendingApproval('s'),
      ]);
      for (const row of rows) expect(row?.toolInput).toEqual(input);
    }
  } finally {
    await pool.end();
  }
});
it('appends overlaps once and advances only over contiguous messages', async () => {
  const { repo, id } = await setup();
  const batch = (start: number) =>
    Array.from({ length: 5 }, (_, i) => ({
      seq: start + i,
      messageUuid: null,
      messageType: 'user',
      rawJsonLine: JSON.stringify({ start, i }),
    }));
  await repo.appendIncrementalMessages(id, batch(1));
  await repo.appendIncrementalMessages(id, batch(4));
  expect(await repo.getSessionMessages(id)).toHaveLength(8);
  expect((await repo.getSessionMessages(id, 3))[0].rawJsonLine).toBe(batch(1)[3].rawJsonLine);
  await expect(repo.appendIncrementalMessages(id, batch(10))).rejects.toThrow();
  expect((await repo.getSession(id))?.lastMessageSeq).toBe(8);
});
it('checks lease ownership on renew, release and expiry', async () => {
  vi.useFakeTimers();
  try {
    const { repo, id } = await setup();
    expect(await repo.acquireSessionLease(id, 'A', 2)).toBe(true);
    expect(await repo.acquireSessionLease(id, 'B', 2)).toBe(false);
    vi.advanceTimersByTime(2001);
    expect(await repo.renewSessionLease(id, 'A', 2)).toBe(false);
    expect(await repo.acquireSessionLease(id, 'B', 2)).toBe(true);
    await repo.releaseSessionLease(id, 'A');
    expect(await repo.acquireSessionLease(id, 'A', 2)).toBe(false);
    await repo.releaseSessionLease(id, 'B');
    expect(await repo.acquireSessionLease(id, 'A', 2)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
it('clears messages and restarts sequencing only for the reset session', async () => {
  const { repo, id } = await setup();
  const other = await repo.getOrCreateSession(1, 43, 'Other issue');
  const first = { seq: 1, messageUuid: null, messageType: 'user', rawJsonLine: '{"old":true}' };
  for (const sessionId of [id, other.id]) await repo.appendIncrementalMessages(sessionId, [first]);
  await repo.resetTranscript(id);
  expect(await repo.getSession(id)).toMatchObject({ lastMessageSeq: 0, agentSessionId: null });
  expect(await repo.getSessionMessages(id)).toEqual([]);
  await repo.appendIncrementalMessages(id, [{ ...first, rawJsonLine: '{"new":true}' }]);
  expect((await repo.getSessionMessages(id))[0].rawJsonLine).toBe('{"new":true}');
  expect((await repo.getSessionMessages(other.id))[0]).toMatchObject(first);
});

it('looks up each issue tracking a project MR and records the first merge only', async () => {
  const { repo, id } = await setup();
  const row = {
    sessionId: id, worktreeId: null, targetProjectId: 2, targetProjectPath: 'org/repo',
    mrIid: 4, mrTitle: 'Feature', mrWebUrl: 'https://git/org/repo/-/merge_requests/4',
    mrState: 'opened' as const, sourceBranch: 'feature', targetBranch: 'main',
    latestPipelineId: null, latestPipelineStatus: null,
  };
  const first = await repo.upsertMergeRequest(row);
  const other = await repo.getOrCreateSession(1, 43, 'Other issue');
  const second = await repo.upsertMergeRequest({ ...row, sessionId: other.id });
  await repo.upsertMergeRequest({ ...row, mrIid: 5 });
  await repo.upsertMergeRequest({ ...row, targetProjectId: 3 });
  expect(await repo.findMergeRequest(2, 4)).toEqual([first, second]);
  expect(first).toMatchObject({ mergeCommitSha: null, mergedAt: null, mergedBy: null });
  expect(await repo.markMergeRequestMerged('missing', null, 'dev')).toBe(false);
  expect(await repo.markMergeRequestMerged(first.id, 'abc', 'dev')).toBe(true);
  const [merged] = await repo.findMergeRequest(2, 4);
  expect(merged).toMatchObject({ mrState: 'merged', mergeCommitSha: 'abc', mergedBy: 'dev', mergedAt: expect.any(Date) });
  expect(await repo.markMergeRequestMerged(first.id, null, 'other')).toBe(false);
  expect(await repo.findMergeRequest(2, 4)).toEqual([merged, second]);
  expect(await repo.markMergeRequestClosed(first.id)).toBe(false);
  expect(await repo.markMergeRequestClosed(second.id)).toBe(true);
  expect(await repo.markMergeRequestClosed(second.id)).toBe(false);
  const updated = await repo.upsertMergeRequest({ ...row, mrState: 'merged', mrTitle: 'New title' });
  expect(updated).toMatchObject({ ...merged, mrTitle: 'New title', updatedAt: expect.any(Date) });
});

it('isolates Issue #1 and MR !1, including defaults and transcript resets', async () => {
  const repo = new InMemoryDetentRepository();
  const [issue, mr] = await Promise.all([repo.getOrCreateSession(7, 1, 'Issue'), repo.getOrCreateMrSession(7, 1, 'MR')]);
  expect(issue.id).not.toBe(mr.id);
  expect(await repo.getSessionByIssue(7, 1)).toEqual(issue);
  expect(await repo.getSessionByMr(7, 1)).toEqual(mr);
  expect(await repo.getOrCreateMrSession(7, 1, 'retry')).toEqual(mr);
  for (const s of [issue, mr]) {
    expect(s).toMatchObject({ autoFixAttempts: 0, lastFailedPipelineId: null, recoveryAttempts: 0 });
    await repo.updateSessionState(s.id, { status: 'FAILED', permissionMode: 'acceptEdits' });
    await repo.resetTranscript(s.id);
    expect(await repo.getSession(s.id)).toMatchObject(s.id === mr.id
      ? { sessionKind: 'mr', status: 'CODING', permissionMode: 'default' }
      : { sessionKind: 'issue', status: 'PLANNING', permissionMode: 'plan' });
  }
});

it('deduplicates deliveries per session and consumes an ordered batch only once', async () => {
  const { repo, id } = await setup();
  const other = await repo.getOrCreateMrSession(1, 42, 'MR');
  const input = { sessionId: id, eventId: 'one', sourceKind: 'note', content: 'hello' };
  expect(await Promise.all([repo.enqueueSessionInbox(input), repo.enqueueSessionInbox(input)])).toEqual([true, false]);
  await repo.enqueueSessionInbox({ ...input, sessionId: other.id });
  await repo.enqueueSessionInbox({ ...input, eventId: 'two' });
  const batches = await Promise.all([repo.drainSessionInbox(id), repo.drainSessionInbox(id)]);
  expect(batches.map(batch => batch.map(row => row.eventId))).toEqual([['one', 'two'], []]);
  expect(await repo.enqueueSessionInbox(input)).toBe(false);
  expect(await repo.drainSessionInbox(other.id)).toHaveLength(1);
});

it('consumes and resolves locked rows transactionally, with durable, bounded inbox keys', async () => {
  const pool = createMySqlPool(loadConfig({}));
  const cx = { beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), query: vi.fn() };
  vi.spyOn(pool, 'getConnection').mockImplementation(async () => cx as unknown as Awaited<ReturnType<typeof pool.getConnection>>);
  const repo = new MySqlDetentRepository(pool);
  try {
    const pending = [[{ id: 3, session_id: 's' }, { id: 8, session_id: 's' }], []];
    cx.query.mockResolvedValueOnce(pending).mockResolvedValueOnce([{}, []]);
    expect(await repo.drainSessionInbox('s')).toEqual([{ id: 3, sessionId: 's' }, { id: 8, sessionId: 's' }]);
    expect(cx.query.mock.calls[0]).toEqual([expect.stringContaining("status='PENDING' ORDER BY id ASC FOR UPDATE"), ['s']]);
    expect(cx.query.mock.calls[1]).toEqual([expect.stringContaining("consumed_at=NOW(3) WHERE id IN (?)"), [[3, 8]]]);
    cx.query.mockResolvedValueOnce(pending).mockRejectedValueOnce(Error('write failed'));
    await expect(repo.drainSessionInbox('s')).rejects.toThrow('write failed');
    expect(cx.commit).toHaveBeenCalledOnce();
    expect(cx.rollback).toHaveBeenCalledOnce();
    expect(cx.release).toHaveBeenCalledTimes(2);
    const watch = '8c505750-d8de-447f-a1ef-6aacd037bb72';
    const eventKey = 'a'.repeat(64);
    const resolve = () => repo.resolveSessionWatches([{ watchId: watch, eventKey, resultSummary: 'success' }]);
    const lookup = vi.spyOn(pool, 'query').mockResolvedValue([[{ session_id: 's', group_id: null }] as RowDataPacket[], []]);
    const lockedRows = () => cx.query.mockResolvedValueOnce([[{ id: 's', status: 'IDLE' }], []])
      .mockResolvedValueOnce([[{ id: watch, session_id: 's', status: 'PENDING', reason: 'verify' }], []])
      .mockResolvedValueOnce([{}, []]);
    lockedRows().mockRejectedValueOnce(Error('inbox unavailable'));
    await expect(resolve()).rejects.toThrow('inbox unavailable');
    expect(cx.rollback).toHaveBeenCalledTimes(2);
    lockedRows().mockResolvedValueOnce([{}, []]);
    expect(await resolve()).toMatchObject([{ action: 'wake', watch: { id: watch, status: 'RESOLVED' } }]);
    const [insert, values] = cx.query.mock.lastCall!;
    expect(insert).toContain('INSERT IGNORE INTO session_inbox');
    expect(values).toEqual([[['s', expect.stringMatching(/^[a-f0-9]{64}$/), 'system', 'verify — success']]]);
    await repo.enqueueSessionInbox({ sessionId: 's', sourceKind: 'system', eventId: 'watch:' + watch + ':' + eventKey, content: 'success' });
    expect(lookup.mock.lastCall?.[1]).toContain(values[0][0][1]);

    // A legacy partially canceled all group still records the final match without queuing a wake.
    lookup.mockResolvedValue([[{ session_id: 's', group_id: 'g' }] as RowDataPacket[], []]);
    cx.query.mockResolvedValueOnce([[{ id: 's', status: 'IDLE' }], []])
      .mockResolvedValueOnce([['PENDING', 'CANCELED'].map((status, index) => ({
        id: index ? 'sibling' : watch, session_id: 's', group_id: 'g', wait_mode: 'all', status,
      })), []]).mockResolvedValueOnce([{}, []]);
    expect(await resolve()).toEqual([]);
    expect(cx.query.mock.lastCall).toEqual([expect.stringContaining("SET status='RESOLVED'"),
      [expect.any(Date), watch, 'success', [watch]]]);
  } finally {
    await pool.end();
  }
});

it('renames the legacy session ID once across concurrent starts and restarts', async () => {
  const pool = createMySqlPool(loadConfig({}));
  let field = 'legacy_session_id';
  const query = vi.spyOn(pool, 'query').mockImplementation(async (sql, args) => {
    const statement = String(sql);
    if (statement === 'SHOW COLUMNS FROM ?? WHERE Field=?') return [[{} as RowDataPacket], []];
    if (statement === 'SHOW COLUMNS FROM issue_sessions')
      return [[{ Field: field, Type: 'varchar(128)' }, { Field: 'last_message_seq' },
        { Field: 'external_session_id', Type: 'varchar(128)' }] as RowDataPacket[], []];
    if (statement === "SHOW COLUMNS FROM issue_sessions WHERE Field='agent_session_id'")
      return [field === 'agent_session_id' ? [{ Field: field } as RowDataPacket] : [], []];
    if (statement === 'ALTER TABLE issue_sessions RENAME COLUMN ?? TO agent_session_id') {
      if (field === 'agent_session_id') throw Error('Column already renamed');
      expect(args).toEqual([field]);
      field = 'agent_session_id';
    }
    return [[], []];
  });
  try {
    await Promise.all([initMySqlSchema(pool), initMySqlSchema(pool)]);
    expect(field).toBe('agent_session_id');
    query.mockClear();
    await initMySqlSchema(pool);
    expect(query.mock.calls.some(([sql]) => String(sql).startsWith('ALTER'))).toBe(false);
  } finally { await pool.end(); }
});

it('upgrades the legacy resource key in one ALTER and skips it on subsequent starts', async () => {
  const pool = createMySqlPool(loadConfig({}));
  let legacy = true;
  const query = vi.spyOn(pool, 'query').mockImplementation(async sql => {
    if (String(sql) === 'SHOW COLUMNS FROM ?? WHERE Field=?') return [[{} as RowDataPacket], []];
    if (legacy && String(sql).startsWith('SHOW INDEX')) {
      legacy = false;
      return [[{ Key_name: 'hub_project_id' } as RowDataPacket], []];
    }
    return [[], []];
  });
  try {
    await initMySqlSchema(pool);
    await initMySqlSchema(pool);
    const ddl = query.mock.calls.map(([sql]) => String(sql));
    expect(ddl.filter(sql => sql.startsWith('ALTER'))).toEqual([expect.stringMatching(
      /DROP INDEX hub_project_id, ADD session_kind.*ADD recovery_attempts.*UNIQUE KEY session_resource\(session_kind, hub_project_id, hub_issue_iid\)/,
    )]);
    expect(ddl.find(sql => sql.startsWith('CREATE TABLE IF NOT EXISTS session_inbox')))
      .toContain('UNIQUE(session_id, event_id), INDEX(session_id, status, id)');
    const repo = new MySqlDetentRepository(pool);
    query.mockClear();
    await repo.listExpiredActiveSessions(4);
    await repo.listSessionsWithPendingInbox(3);
    for (const [sql] of query.mock.calls) expect(sql).not.toContain('FOR UPDATE');
    expect(query.mock.calls.map(([, params]) => params)).toEqual([[4], [3]]);
  } finally {
    await pool.end();
  }
});

it('decodes workflow discussion IDs from either MySQL JSON representation', async () => {
  const pool = createMySqlPool(loadConfig({}));
  try {
    const query = vi.spyOn(pool, 'query');
    const repo = new MySqlDetentRepository(pool);
    for (const value of [['diff-a'], '["diff-a"]']) {
      query.mockResolvedValue([[{ blocking_discussion_ids: value } as RowDataPacket], []]);
      expect((await repo.getLatestMrWorkflowRun(2, 1))?.blockingDiscussionIds).toEqual(['diff-a']);
      expect((await repo.getMrWorkflowRunBySha(2, 1, 'head'))?.blockingDiscussionIds).toEqual(['diff-a']);
    }
  } finally {
    await pool.end();
  }
});
