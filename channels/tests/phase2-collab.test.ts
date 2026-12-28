import { scratch, using } from './fixtures.ts';
vi.mock('../../executor/lab/workspace.ts', () => ({ openLab: vi.fn() }));
import { linkSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import * as executor from '../../executor/lab/workspace.ts';
import { copyThreadSessions, memoryPartition, threadHistoryPartition } from '../../executor/lab/memory.ts';
import { RelayStore, type CaseWatch } from '../../executor/relay/store.ts';
import { computeSessionKey, computeThreadSessionKey } from '../../runtime/src/index.ts';
import type { GitLabClient } from '../../gitlab/src/index.ts';
import type { MysqlClient } from '../../storage/src/index.ts';
import { caseIdentity, Colleague, roomPartition, type Partition } from '../colleague.ts';
import { createChannelEngine } from '../engine.ts';
import { backfillVisibleHistory } from '../gitlab/index.ts';
const alice: Partition = { channel: 'gitlab', permissionDomain: 'team', projectId: 5, topic: 'issue/3',
  threadScope: 'timeline', speakerId: '11', audience: 'internal', internal: false };
const bob = { ...alice, speakerId: '22' };
const allow = async () => true;
const record = { ...caseIdentity(alice, { sharedThread: true }), caseId: 'task', sessionId: 'session-fixed',
  watches: [] as CaseWatch[], budget: {}, status: 'ACTIVE' };
type Lab = Awaited<ReturnType<typeof executor.openLab>>;

function mockLab(run?: (config: executor.LabConfig) => Promise<void>) {
  const events: string[] = [];
  const open = vi.spyOn(executor, 'openLab').mockImplementation(async (config, p) => {
    events.push('open ' + p.speakerId);
    return { expiresAt: Date.now() + 60000, clean: (s: string) => s,
      async close() { events.push('close ' + p.speakerId); },
      async run() {
        events.push('run ' + p.speakerId);
        await run?.(config);
        return { finishReason: 'completed', finalResponse: 'ok' };
      } } as unknown as Lab;
  });
  return { events, open };
}

it('serializes a handoff, invalidates stale callbacks and reopens the original case with the new principal', async () => {
  const { events, open } = mockLab();
  const ensureCase = vi.fn(async (_identity: unknown) => record);
  const brain = using(new Colleague({ apiKey: 'unused', memoryDir: scratch() }, undefined,
    { ensureCase, getCase: async () => record } as unknown as RelayStore, undefined, { sharedThreadSessions: true }));
  await Promise.all([brain.ask(alice, 'start', allow), brain.ask(bob, 'continue', allow)]);
  await brain.ask(bob, 'again', allow);
  expect(events).toEqual(['open 11', 'run 11', 'close 11', 'open 22', 'run 22', 'run 22']);
  for (const call of ensureCase.mock.calls) expect(call[0]).toMatchObject(caseIdentity(alice, { sharedThread: true }));
  for (const [config] of open.mock.calls) expect(config).toMatchObject({ sessionId: record.sessionId, sharedThread: true });
  const [[a, pa, checkA], [b, pb, checkB]] = open.mock.calls;
  expect([pa.speakerId, pb.speakerId]).toEqual(['11', '22']);
  expect(await checkA()).toBe(false);
  expect(await checkB()).toBe(true);
  expect(a.sessionId).toBe(record.sessionId);
  expect(b.sessionId).toBe(record.sessionId);
  expect(roomPartition(alice)).not.toBe(roomPartition(bob));
  expect(caseIdentity(alice)).not.toEqual(caseIdentity(bob));
});

it('shares only thread history and enforces every other identity dimension and filesystem boundary', () => {
  const root = scratch();
  const thread = threadHistoryPartition(root, alice);
  expect(thread.history).toBe(join(root, 'threads', computeThreadSessionKey(bob), 'history'));
  expect(threadHistoryPartition(root, bob)).toEqual(thread);
  expect(memoryPartition(root, alice).history).not.toBe(memoryPartition(root, bob).history);
  expect(memoryPartition(root, bob).history).not.toBe(thread.history);
  expect(computeSessionKey(alice)).not.toBe(computeSessionKey(bob));
  for (const delta of [{ channel: 'im' }, { topic: 'mr/3' }, { permissionDomain: 'ops' }, { projectId: 6 },
    { internal: true }, { audience: 'public' as const }, { threadScope: 'discussion/4' }]) {
    const other = { ...bob, ...delta };
    expect(roomPartition(alice, true)).not.toBe(roomPartition(other, true));
    expect(caseIdentity(alice, { sharedThread: true })).not.toEqual(caseIdentity(other, { sharedThread: true }));
    expect(threadHistoryPartition(root, other).history).not.toBe(thread.history);
  }
  for (const path of [thread.history, thread.origin, thread.catalog]) expect(statSync(path).mode & 0o777).toBe(0o700);
  const alias = scratch();
  symlinkSync(thread.history, join(alias, 'threads'));
  expect(() => threadHistoryPartition(alias, alice)).toThrow('UNSAFE_MEMORY');
  const db = join(thread.history, 'session-query.sqlite');
  writeFileSync(db, '');
  linkSync(db, join(root, 'link'));
  expect(() => threadHistoryPartition(root, alice)).toThrow('UNSAFE_HISTORY');
});

it('hands off credential-free logs without private notes, cache files or hardlinked sessions', () => {
  const source = scratch(), history = threadHistoryPartition(scratch(), alice).history;
  const log = join('sessions', 'project', 'id', 'events.v4.jsonl');
  mkdirSync(join(source, 'sessions/project/id'), { recursive: true });
  mkdirSync(join(source, 'learning'));
  writeFileSync(join(source, 'learning/private.json'), 'private note');
  writeFileSync(join(source, 'session-query.sqlite'), 'private index');
  writeFileSync(join(source, log), '{"message":"tool echoed lab-token"}\n');
  copyThreadSessions(source, history, ['lab-token']);
  expect(readdirSync(history)).toEqual(['sessions']);
  expect(readFileSync(join(history, log), 'utf8')).toBe('{"message":"tool echoed [redacted]"}\n');
  linkSync(join(source, log), join(source, 'hardlink'));
  expect(() => copyThreadSessions(source, history)).toThrow('UNSAFE_HISTORY');
});

it('backfills only the same discussion and visibility while allowing the other human speaker', async () => {
  const notes = [11, 22, 33].map((id, i) => ({ id, author: { id }, body: 'note', internal: i === 2, system: false }));
  const client = { getDiscussion: async () => ({ id: 'd', notes }), listNotes: async () => [...notes, {
    ...notes[0], id: 44, type: 'DiscussionNote' }] } as unknown as GitLabClient;
  const history = (discussionId?: string) => backfillVisibleHistory(client, 5, { kind: 'issue', iid: 3 },
    { internal: false, discussionId, speakerId: 11, sharedThreadSessions: true });
  expect(await history('d')).toEqual(notes.slice(0, 2));
  expect(await history('other')).toEqual([]);
  expect(await history()).toEqual(notes.slice(0, 2));
});

// Exercise the actual relay transactions with persisted JSON and a fresh case read on every call.
function watchFixture() {
  const ts = '2026-01-02 03:04:05.000';
  const row = { case_id: 'task', permission_domain: 'team', origin_channel: 'gitlab', origin_project_id: '5',
    origin_topic: 'issue/3', thread_scope: 'timeline', speaker_id: 'shared-thread', audience: 'internal',
    internal_flag: 0, session_id: 'session-fixed', session_writer_epoch: 0, status: 'ACTIVE', watches_json: '[]',
    budget_json: '{}', due_at: null, created_at: ts, updated_at: ts };
  const states = new Map<string, string>();
  const messages = new Map<string, Record<string, unknown>>();
  const transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work({
    async query(sql: string, params: unknown[] = []) {
      if (sql.startsWith('SELECT UTC_TIMESTAMP')) return [{ ts }];
      if (sql.startsWith('SELECT * FROM cases')) return [row];
      if (sql.startsWith('SELECT * FROM inbox_wakeups')) {
        const message = messages.get(String(params[1]));
        return message ? [message] : [];
      }
      if (sql.startsWith('SELECT case_id, status FROM watches')) return [];
      if (sql.startsWith('SELECT watch_id FROM watches')) return states.get(String(params[0])) === 'MATCHED' ? [{}] : [];
      throw Error(sql);
    },
    async execute(sql: string, params: unknown[]) {
      if (sql.startsWith('INSERT INTO watches')) states.set(String(params[0]), 'OPEN');
      else if (sql.startsWith('UPDATE watches SET status=')) states.set(String(params[2]), String(params[0]));
      else if (sql.startsWith('UPDATE watches SET watch_json=')) expect(states.get(String(params[1]))).toBe('OPEN');
      else if (sql.startsWith('UPDATE cases SET watches_json=')) {
        Object.assign(row, { watches_json: params[0], status: params[1], due_at: params[2] });
      } else if (sql.startsWith('INSERT INTO inbox_wakeups')) {
        const [wakeup_id, case_id, permission_domain, channel, dedup_key, kind, dsh_message_id, payload_json] = params;
        messages.set(String(dedup_key), { wakeup_id, case_id, permission_domain, channel, dedup_key, kind, dsh_message_id,
          payload_json, state: 'READY', lease_owner: null, lease_until: null, generation: 0, created_at: ts, updated_at: ts });
      } else throw Error(sql);
      return { affectedRows: 1 };
    },
  }));
  const store = new RelayStore({ transaction } as unknown as MysqlClient);
  const match = (id: string, others: string[] = []) => store.satisfyWatch('task', id, {
    kind: 'WATCH_MATCH', dedupKey: 'event-' + id, payload: { source: 'watch', summary: 'result ' + id, data: { speakerId: bob.speakerId } },
  }, others);
  return { store, states, messages, match, watches: () => JSON.parse(String(row.watches_json)) as CaseWatch[] };
}

function timer(watchId: string, mode?: 'all' | 'any'): CaseWatch {
  return { watchId, kind: 'timer', targetId: watchId, createdAt: new Date().toISOString(),
    timeoutAt: new Date(Date.now() + 30000).toISOString(), metadata: { speakerId: alice.speakerId },
    ...(mode && { barrier: { groupId: 'group', mode } }) };
}

it('waits for all across transactions, preserves each result and leaves independent watches open', async () => {
  const { store, match, states, messages, watches } = watchFixture();
  await store.registerWatches('task', [timer('a', 'all'), timer('b', 'all'), timer('c', 'all'), timer('d')]);
  expect(await match('b')).toEqual({ inserted: false });
  expect(await match('b')).toEqual({ inserted: false });
  expect(states.get('b')).toBe('MATCHED');
  expect(messages.size).toBe(0);
  expect(watches().map(w => w.watchId)).toEqual(['a', 'c', 'd']);
  const last = await match('a', ['c']);
  expect(last.inserted).toBe(true);
  expect(last.wakeup?.payload.data).toMatchObject({ speakerId: alice.speakerId, barrierResults: [
    { watchId: 'b', summary: 'result b' }, { watchId: 'a', summary: 'result a' }, { watchId: 'c', summary: 'result a' },
  ] });
  expect(await match('a')).toEqual({ inserted: false, wakeup: last.wakeup });
  expect(messages.size).toBe(1);
  expect(watches().map(w => w.watchId)).toEqual(['d']);
  expect((await match('d')).wakeup?.payload.data).not.toHaveProperty('barrierResults');
});

it('closes every any sibling and suppresses a racing second match', async () => {
  const { store, match, states, messages, watches } = watchFixture();
  await store.registerWatches('task', [timer('a', 'any'), timer('b', 'any')]);
  await expect(store.registerWatch('task', timer('c', 'all'))).rejects.toThrow('BARRIER_BINDING_MISMATCH');
  expect((await match('b')).inserted).toBe(true);
  expect(await match('a')).toEqual({ inserted: false });
  expect(messages.size).toBe(1);
  expect([...states.values()]).toEqual(['MATCHED', 'MATCHED']);
  expect(watches()).toEqual([]);
});

it('rechecks the registering human on asynchronous resume and never treats the shared key as an identity', async () => {
  const wake = { caseId: 'task', kind: 'WATCH_MATCH', generation: 1 };
  const claimNextWakeup = vi.fn().mockResolvedValueOnce({ ...wake, wakeupId: 'one', payload: { data: { speakerId: alice.speakerId } } })
    .mockResolvedValueOnce({ ...wake, wakeupId: 'two', payload: {} });
  const handleWakeup = vi.fn();
  const relay = { claimNextWakeup, getCase: async () => ({ ...record }),
    markWakeupAdmitted: vi.fn(), settleWakeup: vi.fn() } as unknown as RelayStore;
  const engine = createChannelEngine({ channel: 'gitlab', permissionDomain: 'team', sharedThreadSessions: true,
    relay, handleWakeup, deliverOutboxItem: vi.fn(), handleInboxItem: vi.fn() });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  await engine.drainWakeups();
  expect(handleWakeup).toHaveBeenCalledOnce();
  expect(handleWakeup.mock.calls[0][0].speakerId).toBe(alice.speakerId);
  expect(warn).toHaveBeenCalledWith('WAKEUP_ADMIT_FAILED', 'two', 'ACCESS_DENIED');
  await engine.close();
});
