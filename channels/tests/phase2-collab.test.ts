import { adapterModule } from '../../executor/tests/adapter-fixture.ts';
import { linkSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import * as executor from '../../executor/index.ts';
import * as observe from '../../executor/observe.ts';
import { copyThreadSessions, memoryPartition, threadHistoryPartition } from '../../executor/lab/memory.ts';
import { observation } from '../../executor/connectors/types.ts';
import type { PreparedChange } from '../../executor/change.ts';
import type { DeliveryStore, DeliveryEventRecord } from '../../executor/relay/delivery-store.ts';
import type { DeliveryOutbox } from '../../executor/relay/control-plane.ts';
import { RelayStore, type CaseWatch } from '../../executor/relay/store.ts';
import { scratch } from '../../executor/tests/delivery-fixture.ts';
import { upstream, using } from '../../executor/tests/fixture.ts';
import { computeSessionKey, computeThreadSessionKey } from '../../runtime/src/index.ts';
import type { GitLabClient } from '../../gitlab/src/index.ts';
import type { MysqlClient } from '../../storage/src/index.ts';
import { caseIdentity, Colleague, roomPartition, type Partition } from '../colleague.ts';
import { createChannelEngine } from '../engine.ts';
import { backfillVisibleHistory } from '../gitlab/index.ts';
import { dispatchGenericWebhook } from '../webhooks/generic.ts';

const alice: Partition = { channel: 'gitlab', permissionDomain: 'team', projectId: 5, topic: 'issue/3',
  threadScope: 'timeline', speakerId: '11', audience: 'internal', internal: false };
const bob = { ...alice, speakerId: '22' };
const allow = async () => true;
const record = { ...caseIdentity(alice, { sharedThread: true }), caseId: 'task', sessionId: 'session-fixed',
  watches: [] as CaseWatch[], status: 'ACTIVE' };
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
    { ensureCase } as unknown as RelayStore, undefined, { sharedThreadSessions: true }));
  await Promise.all([brain.ask(alice, 'start', allow), brain.ask(bob, 'continue', allow)]);
  await brain.ask(bob, 'again', allow);
  expect(events).toEqual(['open 11', 'run 11', 'close 11', 'open 22', 'run 22', 'run 22']);
  for (const call of ensureCase.mock.calls) expect(call[0]).toMatchObject(caseIdentity(alice, { sharedThread: true }));
  for (const [config] of open.mock.calls) expect(config).toMatchObject({ sessionId: record.sessionId, sharedThread: true });
  const [[a, pa, checkA], [, pb, checkB]] = open.mock.calls;
  expect([pa.speakerId, pb.speakerId]).toEqual(['11', '22']);
  expect(await checkA()).toBe(false);
  expect(await checkB()).toBe(true);
  await expect(a.watchTools!.listWatches!()).rejects.toThrow('ACCESS_DENIED');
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

it('resumes the stock DSH session with a fresh observe grant and clean speaker-specific context', async () => {
  const memoryDir = scratch(), grants: { token: string; speakerId: string; sessionId: string }[] = [];
  const factory = observe.createObserve;
  vi.spyOn(observe, 'createObserve').mockImplementation(async (...args) => {
    const server = await factory(...args);
    const issue = server.issue;
    server.issue = scope => {
      const grant = issue(scope);
      grants.push({ token: grant.token, speakerId: scope.speakerId, sessionId: scope.sessionId });
      return grant;
    };
    return server;
  });
  const model = await upstream(() => 'answer');
  const config = { ...model.config, memoryDir, sharedThread: true, sessionId: record.sessionId };
  const first = using(await executor.openLab(config, alice, allow));
  await first.run('shared-thread-sample');
  await first.close();
  const second = using(await executor.openLab(config, bob, allow));
  expect(JSON.parse(readFileSync(join(second.workspace, '../context.json'), 'utf8')).speakerId).toBe(bob.speakerId);
  expect(second.sessionKey).toBe(first.sessionKey);
  expect(grants.map(g => [g.sessionId, g.speakerId])).toEqual([[record.sessionId, '11'], [record.sessionId, '22']]);
  expect(grants[1].token === grants[0].token).toBe(false);
  await second.run('continue');
  expect(JSON.stringify(model.requests.at(-1)!.messages)).toContain('shared-thread-sample');
  const { history } = threadHistoryPartition(memoryDir, bob);
  const logs = readdirSync(history, { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.jsonl'));
  expect(logs.length).toBeGreaterThan(0);
  for (const log of logs) for (const { token } of grants) expect(readFileSync(join(history, log), 'utf8').includes(token)).toBe(false);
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

function rpc(server: Awaited<ReturnType<typeof observe.createObserve>>, token: string) {
  return async (name: string, args: object = {}) => {
    const res = await fetch(server.url + '/mcp', { method: 'POST',
      headers: { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    if (!res.ok) return { http: res.status };
    const { result } = await res.json();
    return result.isError ? { isError: true } : JSON.parse(result.content[0].text);
  };
}

it('projects the latest layer samples, rejects forged execution and secrets, and revokes writes on room close', async () => {
  const events: DeliveryEventRecord[] = [];
  const ensureDelivery = vi.fn();
  ensureDelivery.mockResolvedValue({});
  const deliveryStore = { ensureDelivery, getDelivery: async () => ({
    delivery: { permissionDomain: 'team', goalSummary: 'goal', changeIds: ['D-00000001'], stage: 'pending_acceptance' }, events,
  }), recordEvidence: vi.fn(async (_id: string, e: DeliveryEventRecord) => { events.push(e); }) } as unknown as DeliveryStore;
  const relay = { ensureCase: async () => record, findCaseByIdentity: async () => record } as unknown as RelayStore;
  const { open } = mockLab();
  const brain = using(new Colleague({ apiKey: 'unused' }, undefined, relay, undefined, { deliveryStore, sharedThreadSessions: true }));
  await brain.ask(alice, 'goal', allow);
  expect(ensureDelivery).toHaveBeenCalledWith('task', { permissionDomain: 'team', goalSummary: 'goal' });
  const tools = open.mock.calls[0][0].deliveryTools!;
  const secret = 'source-secret-value';
  let allowed = true;
  const server = using(await observe.createObserve({ git: { repo: 'unused', level: 'internal', readToken: secret } },
    async () => allowed, undefined, undefined, tools));
  const { token } = server.issue({ ...alice, sessionId: record.sessionId, expiresAt: Date.now() + 60000 });
  const call = rpc(server, token);
  const write = (layer: string, extra: object = {}) => call('record_delivery_evidence',
    { layer, source: 'probe', status: 'pass', summary: 'observed', ...extra });
  for (const layer of ['engineering', 'runtime', 'business']) expect((await write(layer)).status).toBe('ok');
  expect(await write('execution')).toMatchObject({ isError: true });
  expect(await write('runtime', { observedAt: 'yesterday' })).toMatchObject({ isError: true });
  expect(await write('business', { summary: token })).toMatchObject({ status: 'unauthorized' });
  expect(await write('engineering', { evidenceRef: secret })).toMatchObject({ status: 'unauthorized' });
  expect(events).toHaveLength(3);
  expect(await write('business', { observedAt: '2099-01-01T00:00:00Z', status: 'gap' })).toMatchObject({ status: 'ok' });
  expect(Date.parse(events[3].observedAt)).toBeLessThanOrEqual(Date.now() + 5000);
  const engine = createChannelEngine({ channel: 'gitlab', permissionDomain: 'team', sharedThreadSessions: true,
    relay, deliveryStore, autoContinueOnSettle: false, deliverOutboxItem: vi.fn(), handleInboxItem: vi.fn(), handleWakeup: vi.fn() });
  await engine.onCardSettled({ owner: alice, id: 'D-00000001' } as PreparedChange, { execution: 'confirmed', delivery: 'blocked' });
  expect((await call('delivery_status')).data).toMatchObject({ goalSummary: 'goal', stage: 'pending_acceptance',
    changeIds: ['D-00000001'], latest: { execution: { source: 'executor', status: 'pass' }, engineering: { status: 'pass' },
      runtime: { status: 'pass' }, business: { status: 'gap' } } });
  allowed = false;
  expect(await write('business')).toEqual({ http: 403 });
  await brain.close();
  allowed = true;
  expect((await write('runtime')).status).toBe('unauthorized');
  expect(events).toHaveLength(5);
  await engine.close();
});

it('queues settlement with unrelated watches, but keeps a blocked case stopped', async () => {
  const ensureCase = vi.fn().mockResolvedValueOnce({ ...record, watches: [{}], status: 'WATCHING' })
    .mockResolvedValueOnce({ ...record, status: 'BLOCKED' });
  const enqueue = vi.fn();
  const engine = createChannelEngine({ channel: 'gitlab', permissionDomain: 'team', sharedThreadSessions: true,
    relay: { ensureCase } as unknown as RelayStore, outbox: { enqueue, claimNext: vi.fn() } as unknown as DeliveryOutbox,
    deliverOutboxItem: vi.fn(), handleInboxItem: vi.fn(), handleWakeup: vi.fn() });
  for (const id of ['one', 'two']) await engine.onCardSettled({ owner: alice, id, operation: 'change', units: 1 } as PreparedChange,
    { execution: 'confirmed', delivery: 'done' });
  expect(ensureCase.mock.calls[0][0].speakerId).toBe('shared-thread');
  expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'continuation', caseId: 'task',
    payload: expect.objectContaining({ owner: alice, changeId: 'one' }) }));
  await engine.close();
});

// Exercise the actual relay transactions with persisted JSON and a fresh case read on every call.
function watchFixture() {
  const ts = '2026-01-02 03:04:05.000';
  const row = { case_id: 'task', permission_domain: 'team', origin_channel: 'gitlab', origin_project_id: '5',
    origin_topic: 'issue/3', thread_scope: 'timeline', speaker_id: 'shared-thread', audience: 'internal',
    internal_flag: 0, session_id: 'session-fixed', business_key: null, status: 'ACTIVE', watches_json: '[]',
    budget_json: '{}', due_at: null, created_at: ts, updated_at: ts };
  const states = new Map<string, string>();
  const messages = new Map<string, Record<string, unknown>>();
  const transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work({
    async query(sql: string, params: unknown[] = []) {
      if (sql.startsWith('SELECT UTC_TIMESTAMP')) return [{ ts }];
      if (sql.startsWith('SELECT * FROM cases')) return [row];
      if (sql.startsWith('SELECT * FROM inbox_wakeups')) {
        const message = messages.get(String(params[0]));
        return message ? [message] : [];
      }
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
    kind: 'WATCH_MATCH', dedupKey: 'event-' + id, payload: { summary: 'result ' + id, speakerId: bob.speakerId },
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
  expect(last.wakeup?.payload).toMatchObject({ speakerId: alice.speakerId, barrierResults: [
    { watchId: 'b', summary: 'result b' }, { watchId: 'a', summary: 'result a' }, { watchId: 'c', summary: 'result a' },
  ] });
  expect(await match('a')).toEqual({ inserted: false, wakeup: last.wakeup });
  expect(messages.size).toBe(1);
  expect(watches().map(w => w.watchId)).toEqual(['d']);
  expect((await match('d')).wakeup?.payload).not.toHaveProperty('barrierResults');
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

it('does not match unrelated barrier siblings when a webhook omits the optional SHA', async () => {
  const { store, messages, watches } = watchFixture();
  await store.registerWatches('task', ['build', 'test'].map(id => ({
    ...timer(id, 'all'), kind: 'adapter', projectId: 5, binding: 'ci', adapterId: 'status',
  })));
  vi.spyOn(store, 'findCasesByWatch').mockImplementation(async () =>
    [{ ...record, watches: watches() }] as unknown as Awaited<ReturnType<RelayStore['findCasesByWatch']>>);
  const send = (id: string) => dispatchGenericWebhook({
    source: 'ci', targetIdPath: '/id', projectId: 5, auth: { kind: 'bearer', tokenEnv: 'CI_TOKEN', header: 'authorization' },
  }, { source: 'ci', eventKey: id, receivedAt: new Date().toISOString(), payload: { id } },
  { permissionDomain: 'team', relay: store });
  await send('build');
  expect(messages.size).toBe(0);
  expect(watches().map(w => w.watchId)).toEqual(['test']);
  await send('test');
  expect(messages.size).toBe(1);
});

it('validates the whole batch before accepting any adapter, normalizes target SHA and refuses mixed barriers', async () => {
  const registerWatches = vi.fn(async (_items: unknown[]) => observation('observe', 'watch', 'ok', 'saved'));
  const server = using(await observe.createObserve({ adapters: [{
    key: 'repo', adapterId: 'state', callerProjects: ['5'], level: 'internal', resourceSlots: {},
    adapter: adapterModule({ id: 'state', version: 1, carrier: 'http', resourceType: 'pipeline', output: {}, units: 1,
      binding: 'ci', effect: 'read', input: { sha: 'git-commit' } }, 'export const reads = () => []'),
  }] }, allow, undefined, { registerWatch: vi.fn(), registerWatches }));
  const { token } = server.issue({ ...alice, sessionId: record.sessionId, expiresAt: Date.now() + 60000 });
  const call = rpc(server, token);
  const first = { kind: 'timer', targetId: 't' };
  const second = { kind: 'adapter', adapterId: 'state', projectId: 5, targetId: 'p', targetSha: 'a'.repeat(40) };
  const barrier = { groupId: 'g', mode: 'all' };
  for (const watches of [[first], Array(17).fill(first), [first, { ...second, projectId: 6 }],
    [first, { ...second, targetSha: 'bad' }], [first, { ...second, binding: 'wrong' }],
    [first, { ...second, barrier: { ...barrier, mode: 'any' } }], [first, { ...first, targetId: token }]]) {
    await call('register_watches', { watches, barrier });
  }
  expect(registerWatches).not.toHaveBeenCalled();
  expect((await call('register_watches', { watches: [first, second], barrier })).status).toBe('ok');
  expect(registerWatches).toHaveBeenCalledExactlyOnceWith([{ ...first, barrier },
    { ...second, barrier, resourceKey: 'repo', binding: 'ci', input: { sha: second.targetSha } }]);
});

it.each([['any', 1, 0], ['all', 2, 0], ['all', 1, 1], ['any', 0, 2]] as const)(
  'prechecks all %s members with %d already terminal and persists %d together', async (mode, terminal, count) => {
    const registerWatches = vi.fn(async (_id: string, watches: CaseWatch[]) => watches.map(w => w.watchId));
    const relay = { ensureCase: async () => record, registerWatches } as unknown as RelayStore;
    const check = vi.fn(async (w: CaseWatch) => ({ terminal: Number(w.targetId) <= terminal, summary: 'sample-' + w.targetId }));
    const barrier = { groupId: 'set', mode };
    mockLab(async config => {
      await config.watchTools!.registerWatches!(['1', '2'].map(targetId => ({ targetId, kind: 'timer', barrier })));
    });
    const brain = using(new Colleague({ apiKey: 'unused' }, undefined, relay, check, { sharedThreadSessions: true }));
    await brain.ask(alice, 'wait', allow);
    expect(check).toHaveBeenCalledTimes(2);
    if (!count) expect(registerWatches).not.toHaveBeenCalled();
    else {
      const [, saved] = registerWatches.mock.calls[0];
      expect(saved).toHaveLength(count);
      expect(saved[0]).toMatchObject({ barrier, metadata: { speakerId: alice.speakerId } });
      if (terminal) expect(saved[0].metadata?.barrierResults).toMatchObject([{ summary: 'sample-1' }]);
    }
  });

it('rechecks the registering human on asynchronous resume and never treats the shared key as an identity', async () => {
  const wake = { caseId: 'task', kind: 'WATCH_MATCH', generation: 1 };
  const claimNextWakeup = vi.fn().mockResolvedValueOnce({ ...wake, wakeupId: 'one', payload: { speakerId: alice.speakerId } })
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
