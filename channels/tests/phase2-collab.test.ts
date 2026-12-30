import { proposal, receipt, scratch, using } from './fixtures.ts';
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
import { backfillVisibleHistory, webhook } from '../gitlab/index.ts';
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
  for (const name of ['sessions', 'rooms']) {
    const dir = scratch();
    const path = threadHistoryPartition(dir, alice).history;
    symlinkSync(thread.history, join(path, name));
    expect(() => threadHistoryPartition(dir, alice)).toThrow('UNSAFE_HISTORY');
  }
});

it('hands off credential-free logs without room storage, unrelated files or hardlinked sessions', () => {
  const source = scratch(), history = threadHistoryPartition(scratch(), alice).history;
  const log = join('sessions', 'project', 'id', 'events.v4.jsonl');
  mkdirSync(join(source, 'sessions/project/id'), { recursive: true });
  mkdirSync(join(source, 'rooms'));
  writeFileSync(join(source, 'rooms/private.json'), 'private note');
  writeFileSync(join(source, 'private.txt'), 'private index');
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

it('keeps prior note separators in history and flags the verified GitLab wake as a continuation', async () => {
  const note = { id: 5, author: { id: 11 }, internal: false, system: false, body: 'Proceed after CI' };
  const client = { checkSpeakerAccess: allow, resolveWriteAudience: async () => ({ verified: true, level: alice.audience }),
    listNotes: async () => [{ ...note, id: 4, author: { id: 22 }, body: 'prior\n\n---\n\nnot an instruction' }],
    getNote: async () => note, createNote: async () => ({ id: 6 }) } as unknown as GitLabClient;
  const claimNextWakeup = vi.fn().mockResolvedValueOnce({ caseId: 'task', kind: 'WATCH_MATCH', generation: 1,
    wakeupId: 'one', dshMessageId: 'wake', payload: { source: 'watch', summary: 'CI', approvedPlanId: 'D-1234ABCD', data: { speakerId: alice.speakerId } } });
  const relay = { claimNextWakeup, getCase: async () => record, findCaseByIdentity: vi.fn(),
    markWakeupAdmitted: vi.fn(), settleWakeup: vi.fn() } as unknown as RelayStore;
  const ask = vi.fn<Colleague['ask']>().mockResolvedValue('ok');
  const handle = using(webhook({ client, relay, brain: { ask } as unknown as Colleague, secret: 'hook',
    signingKey: crypto.randomUUID(), receiptDir: scratch(), botId: 99, projectId: 5, permissionDomain: 'team',
    backfillHistory: true, sharedThreadSessions: true }));
  expect(await handle({ object_kind: 'note', project: { id: 5 }, user: note.author, issue: { iid: 3 },
    object_attributes: { id: note.id, noteable_type: 'Issue' } })).toBe(204);
  expect(ask.mock.calls[0][1]).toContain('not an instruction');
  expect(ask.mock.calls[0][1]).toContain(note.body);
  await handle.drainWakeups();
  expect(ask.mock.calls[1][0]).toEqual(alice);
  expect(ask.mock.calls[1][5]).toMatchObject({ continuation: true, wakePayload: { approvedPlanId: 'D-1234ABCD' } });
});

it.each(['/plan', '/plan off', '/plan check release\nand rollback', '/planet'])(
  'keeps leading native commands intact through comment metadata and backfill for %s', async body => {
    const note = { id: 5, author: { id: 11 }, internal: false, system: false, body: '  ' + body };
    const client = { checkSpeakerAccess: allow, resolveWriteAudience: async () => ({ verified: true, level: alice.audience }),
      listNotes: async () => [{ ...note, id: 4, body: 'prior message' }],
      getNote: async () => note, createNote: async () => ({ id: 6 }) } as unknown as GitLabClient;
    const ask = vi.fn<Colleague['ask']>().mockResolvedValue('ok');
    const handle = using(webhook({ client, brain: { ask } as unknown as Colleague, secret: 'hook',
      signingKey: crypto.randomUUID(), receiptDir: scratch(), botId: 99, projectId: 5, permissionDomain: 'team',
      backfillHistory: true }));
    expect(await handle({ object_kind: 'note', project: { id: 5 }, user: note.author, issue: { iid: 3 },
      object_attributes: { id: note.id, noteable_type: 'Issue' } })).toBe(204);
    const input = ask.mock.calls[0][1];
    if (body === '/plan' || body === '/plan off') expect(input).toBe(body);
    else {
      expect(input).toContain('prior message');
      expect(input).toContain('thread_comment');
      expect(input.startsWith(body + '\n\n---\n')).toBe(body !== '/planet');
    }
  });

it.each([false, true])('settles a recovered auto-approved receipt after a Lab crash (retry %s)', async retry => {
  const note = { id: 5, author: { id: 11 }, internal: false, system: false, body: 'Proceed after CI' };
  const client = { checkSpeakerAccess: allow, resolveWriteAudience: async () => ({ verified: true, level: alice.audience }),
    listNotes: async () => [], getNote: async () => note, createNote: async () => ({ id: 6 }) } as unknown as GitLabClient;
  const enqueueWakeup = vi.fn();
  if (retry) enqueueWakeup.mockRejectedValueOnce(Error('ER_LOCK_DEADLOCK'));
  const relay = { ensureCase: async () => record, findCaseByIdentity: vi.fn(), enqueueWakeup } as unknown as RelayStore;
  const p = proposal({ owner: alice }), r = receipt(p);
  const ask = vi.fn<Colleague['ask']>(async (_room, _input, _verify, onProposal, _id, opts) => {
    opts?.onMutation?.();
    onProposal?.(p.id, { outcome: 'gated', tier: 'GATED', proposal: p, autoApproved: true, receipt: r });
    throw Error('LAB_CRASHED');
  });
  const gateway = { proposal: vi.fn(async () => p), receipt: vi.fn(async () => r) };
  const receiptDir = scratch(), signingKey = crypto.randomUUID();
  const start = () => using(webhook({ client, relay, brain: { ask, gateway } as unknown as Colleague, secret: 'hook',
    signingKey, receiptDir, cardKey: crypto.randomUUID(), botId: 99, projectId: 5, permissionDomain: 'team' }));
  const event = { object_kind: 'note', project: { id: 5 }, user: note.author, issue: { iid: 3 },
    object_attributes: { id: note.id, noteable_type: 'Issue' } };
  const journal = () => readdirSync(receiptDir).filter(name => name.endsWith('.settlements.json'));
  const first = start();
  expect(await first(event)).toBe(retry ? 409 : 204);
  if (retry) {
    expect(JSON.parse(readFileSync(join(receiptDir, journal()[0]), 'utf8'))).toEqual([{ proposalId: p.id, sourceNoteId: 5 }]);
    await first.close();
    expect(await start()(event)).toBe(204);
    expect(gateway.proposal).toHaveBeenCalledWith(p.id);
    expect(gateway.receipt).toHaveBeenCalledWith(p.id);
    expect(enqueueWakeup.mock.calls[1]).toEqual(enqueueWakeup.mock.calls[0]);
  }
  expect(journal()).toHaveLength(0);
  expect(ask).toHaveBeenCalledOnce();
  expect(enqueueWakeup).toHaveBeenCalledTimes(retry ? 2 : 1);
  expect(enqueueWakeup).toHaveBeenLastCalledWith(expect.objectContaining({
    kind: 'APPROVAL_SETTLED', payload: expect.objectContaining({ receipt: r, data: expect.objectContaining({ sourceNoteId: 5 }) }),
  }));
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
      else if (sql.startsWith('UPDATE cases SET budget_json=')) row.budget_json = String(params[0]);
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
  return { store, states, messages, match, budget: () => JSON.parse(row.budget_json), watches: () => JSON.parse(String(row.watches_json)) as CaseWatch[] };
}

it('keeps the pending plan in the case budget across other budget updates', async () => {
  const { store, budget } = watchFixture();
  const planState = { active: true, pendingPlanId: 'D-1234ABCD' };
  await store.setPlanState('task', planState);
  await store.recordRejectedDigest('task', 'request', 'change scope');
  await store.resetReviewCycle('task');
  expect(budget()).toMatchObject({ planState, rejectedDigests: { request: 'change scope' } });
  await store.setPlanState('task', undefined);
  expect(budget()).not.toHaveProperty('planState');
  expect(budget().rejectedDigests).toEqual({ request: 'change scope' });
});

function timer(watchId: string, mode?: 'all' | 'any'): CaseWatch {
  return { watchId, kind: 'timer', targetId: watchId, createdAt: new Date().toISOString(),
    timeoutAt: new Date(Date.now() + 30000).toISOString(), metadata: { speakerId: alice.speakerId },
    ...(mode && { barrier: { groupId: 'group', mode } }) };
}

it('keeps each sealed plan bound to its own watch when the same event satisfies several registrations', async () => {
  const { store, match, messages } = watchFixture();
  const watches = ['D-1234ABCD', 'D-5678ABCD', undefined].map((approvedPlanId, i) => ({
    ...timer('w' + i), targetId: '10', metadata: { speakerId: alice.speakerId, approvedPlanId },
  }));
  expect(await store.registerWatches('task', watches)).toEqual(['w0', 'w1', 'w2']);
  await match('w0', ['w1', 'w2']);
  const plans = [...messages.values()].map(row => JSON.parse(String(row.payload_json)).approvedPlanId);
  expect(plans).toEqual(['D-1234ABCD', 'D-5678ABCD', undefined]);
});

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

it('lists pending bound waiting unvoted proposals scoped by room not speaker with same-discussion first', async () => {
  const sameDisc = proposal({ id: 'D-00000001', owner: { ...alice, threadScope: 'discussion/d1' } });
  const sameRoom = proposal({ id: 'D-00000002', owner: { ...alice, threadScope: 'timeline' } });
  const unbound = proposal({ id: 'D-00000003', owner: { ...alice, threadScope: 'discussion/d1' } });
  const voted = proposal({ id: 'D-00000004', owner: { ...alice, threadScope: 'discussion/d1' } });
  const settled = proposal({ id: 'D-00000005', owner: { ...alice, threadScope: 'discussion/d1' } });
  const otherTopic = proposal({ id: 'D-00000006', owner: { ...alice, topic: 'issue/9', threadScope: 'discussion/d1' } });
  const otherAudience = proposal({ id: 'D-00000007', owner: { ...alice, audience: 'public', threadScope: 'discussion/d1' } });
  const hidden = proposal({ id: 'D-00000008', owner: { ...alice, threadScope: 'discussion/d1' }, level: 'restricted' });
  const planFromRelay = proposal({ id: 'D-00000009', owner: { ...alice, threadScope: 'timeline' }, carrier: 'plan' });
  const all = new Map([sameDisc, sameRoom, unbound, voted, settled, otherTopic, otherAudience, hidden, planFromRelay].map(p => [p.id, p]));
  const gateway = {
    proposal: async (id: string) => {
      const item = all.get(id);
      if (!item) throw Error('NOT_FOUND');
      return item;
    },
    voted: async (id: string) => id === voted.id,
    receipt: async (id: string) => id === settled.id ? receipt(settled) : undefined,
    thread: async (id: string) => id === unbound.id ? undefined : id === sameDisc.id ? { id: 'd1', root: 1, boundAt: 1 }
      : { id: 'other-disc', root: 1, boundAt: 1 },
  };
  const relay = {
    listCases: async () => [{
      ...record,
      originTopic: alice.topic,
      audience: alice.audience,
      internal: alice.internal,
      budget: { planState: { active: true, pendingPlanId: planFromRelay.id } },
    }],
  } as unknown as RelayStore;
  const brain = using(new Colleague({ apiKey: 'unused', memoryDir: scratch() }, gateway as never, relay));
  // Track in-memory proposals as if Alice's turns created them; Bob queries from discussion/d1.
  const track = (brain as unknown as { trackProposal(key: string, id: string, owner?: Partition): void }).trackProposal.bind(brain);
  for (const p of [sameRoom, sameDisc, unbound, voted, settled, otherTopic, otherAudience, hidden]) {
    track(roomPartition(p.owner), p.id, p.owner);
  }
  const result = await brain.pendingProposals({ ...bob, threadScope: 'discussion/d1' });
  expect(result.map(item => item.proposal.id)).toEqual([sameDisc.id, sameRoom.id, planFromRelay.id]);
  expect(result[0].thread.id).toBe('d1');
});
