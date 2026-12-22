import { createHmac, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { Colleague, Partition } from '../../channels/colleague.ts';
import { createChannelEngine, UnattendedWakeLimiter } from '../../channels/engine.ts';
import { automation } from '../../channels/gitlab/automation.ts';
import { webhook } from '../../channels/gitlab/index.ts';
import { webhookTarget } from '../../channels/gitlab/main.ts';
import { relayEvents } from '../../channels/gitlab/relay.ts';
import { imHubReader, imRoomAccess, imTarget, imWakeupPrompt } from '../../channels/im/main.ts';
import { WebhookImAdapter } from '../../channels/im/webhook.ts';
import { dispatchGenericWebhook, loadWebhookSources } from '../../channels/webhooks/generic.ts';
import { EffectClearinghouse } from '../../clearinghouse/src/ledger.ts';
import type { GitLabClient } from '../../gitlab/src/index.ts';
import { toMysqlUtcDatetime, type MysqlClient } from '../../storage/src/index.ts';
import type { HubProjectSpec, HubRepository } from '../hub.ts';
import type { DeliveryOutbox } from '../relay/control-plane.ts';
import { RelayStore, type CaseRecord, type CaseWatch } from '../relay/store.ts';
import { scratch } from './delivery-fixture.ts';

const sha = 'a'.repeat(40);
const at = (seconds: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const ts = toMysqlUtcDatetime(at(0));
const room: Partition = { channel: 'schedule', projectId: 'ws1', permissionDomain: 'ops', threadScope: 'im:ws1:t1',
  speakerId: 'system:scheduler', topic: 'schedule/daily/slot', internal: false, audience: 'internal' };
const project: HubProjectSpec = { id: 'ws1', owners: { project: ['alice'] }, environments: {}, resources: {}, httpSources: [],
  repositories: { app: { projectId: 5, defaultBranch: 'main' } } };

function watch(watchId: string, extra: Partial<CaseWatch> = {}): CaseWatch {
  return { watchId, kind: 'adapter', projectId: 5, targetId: 'dev', targetSha: sha, createdAt: at(0),
    timeoutAt: at(60), ...extra };
}

function matchingRelay(watches: CaseWatch[]) {
  const findCasesByWatch = vi.fn(async (_filter: object) => [{ caseId: 'c', permissionDomain: 'ops', watches }]);
  const satisfyWatch = vi.fn();
  return { relay: { findCasesByWatch, satisfyWatch } as unknown as RelayStore, findCasesByWatch, satisfyWatch };
}

it('matches only pipeline and legacy watches on the same commit', async () => {
  const pipeline = { binding: 'gitlab', adapterId: 'gitlab.pipeline' };
  const { relay, satisfyWatch, findCasesByWatch } = matchingRelay([
    watch('mr', { ...pipeline, adapterId: 'gitlab.mr' }), watch('pipeline', pipeline),
    watch('stale', { ...pipeline, metadata: { priorSha: sha } }), watch('legacy', { binding: 'gitlab' }),
  ]);
  const events = relayEvents({ relay, client: {} as GitLabClient, permissionDomain: 'ops', secret: randomUUID() },
    () => true, vi.fn(), vi.fn());
  await events.pipeline({ object_kind: 'pipeline', project: { id: 5 }, object_attributes: { id: 9, ref: 'dev', sha, status: 'success' } });
  for (const [filter] of findCasesByWatch.mock.calls) expect(filter).not.toHaveProperty('adapterId');
  expect(satisfyWatch).toHaveBeenCalledExactlyOnceWith('c', 'pipeline', expect.any(Object), ['legacy']);
});

it('keeps generic matches bound to source, adapter and explicit target even when the SHA is shared', async () => {
  const spec = { source: 'ci', targetIdPath: '/id', shaPath: '/sha', projectId: 5,
    auth: { kind: 'bearer' as const, tokenEnv: 'CI_SECRET', header: 'authorization' } };
  const status = { adapterId: 'status', binding: 'ci' };
  const { relay, satisfyWatch, findCasesByWatch } = matchingRelay([
    watch('other-target', { ...status, targetId: 'prod', resourceKey: 'other' }),
    watch('other-binding', { ...status, binding: 'elsewhere' }), watch('other-project', { ...status, projectId: 6 }),
    watch('wrong-sha', { ...status, targetSha: 'b'.repeat(40) }), watch('unbound'),
    watch('exact', status), watch('named', { adapterId: 'status' }), watch('other-adapter', { binding: 'ci', adapterId: 'other' }),
  ]);
  const send = (adapterId?: string, id?: string) => dispatchGenericWebhook({ ...spec, adapterId },
    { source: 'ci', eventKey: randomUUID(), receivedAt: at(0), payload: { id, sha } }, { relay, permissionDomain: 'ops' });
  expect(await send('status', 'dev')).toBe(1);
  expect(findCasesByWatch.mock.calls[0][0]).toEqual({ kind: 'adapter', projectId: 5, targetId: 'dev', adapterId: 'status', sha });
  expect(satisfyWatch).toHaveBeenLastCalledWith('c', 'exact', expect.any(Object), ['named']);
  expect(await send(undefined, 'dev')).toBe(1);
  expect(findCasesByWatch.mock.calls[1][0]).toEqual({ kind: 'adapter', projectId: 5, targetId: 'dev', binding: 'ci', sha });
  expect(satisfyWatch).toHaveBeenLastCalledWith('c', 'exact', expect.any(Object), ['other-adapter']);
  expect(await send(undefined, 'missing')).toBe(0);
  expect(await send('status')).toBe(1);
  expect(satisfyWatch).toHaveBeenLastCalledWith('c', 'other-target', expect.any(Object), ['exact', 'named']);
});

type Row = Record<string, unknown>;
function database(query: (sql: string, params: unknown[]) => Row[], execute: (sql: string, params: unknown[]) => void) {
  const tx = { query: async (sql: string, params: unknown[] = []) => query(sql, params),
    async execute(sql: string, params: unknown[]) { execute(sql, params); return { affectedRows: 1 }; } };
  return { ...tx, transaction: async (run: (client: typeof tx) => Promise<unknown>) => run(tx) } as unknown as MysqlClient;
}

function barrierFixture() {
  const barrier = { mode: 'any', groupId: 'g' } as const;
  const pair = [watch('a', { barrier, targetId: 'build', timeoutAt: at(10) }),
    watch('b', { barrier, targetId: 'test', timeoutAt: at(20) })];
  const row = { case_id: 'c', permission_domain: 'ops', origin_channel: 'im', origin_project_id: 'ws1',
    origin_topic: 'thread/t1', thread_scope: 't1', speaker_id: 'alice', audience: 'internal', internal_flag: 0,
    session_id: 's', business_key: null, status: 'WATCHING', watches_json: JSON.stringify(pair),
    budget_json: '{}', due_at: ts, created_at: ts, updated_at: ts };
  const states = new Map(pair.map(w => [w.watchId, 'OPEN']));
  const messages: Row[] = [];
  const store = new RelayStore(database((sql, params) => {
    if (sql.startsWith('SELECT UTC_TIMESTAMP')) return [{ ts }];
    if (sql.startsWith('SELECT * FROM cases')) return [row];
    if (sql.startsWith('SELECT w.watch_id')) return pair
      .filter(w => states.get(w.watchId) === 'OPEN' && toMysqlUtcDatetime(w.timeoutAt) <= String(params.at(-1)))
      .map(w => ({ watch_id: w.watchId, case_id: 'c' }));
    if (sql.startsWith('SELECT * FROM inbox_wakeups')) return messages.filter(m => String(m.dedup_key) === String(params[0]));
    throw Error(sql);
  }, (sql, params) => {
    if (sql.startsWith('UPDATE watches SET status=')) states.set(String(params[2]), String(params[0]));
    else if (sql.startsWith('UPDATE watches SET watch_json=')) expect(String(params[1])).toBe('b');
    else if (sql.startsWith('UPDATE cases SET watches_json=')) row.watches_json = String(params[0]);
    else if (sql.startsWith('INSERT INTO inbox_wakeups')) {
      const [wakeup_id, case_id, permission_domain, channel, dedup_key, kind, dsh_message_id, payload_json] = params;
      messages.push({ wakeup_id, case_id, permission_domain, channel, dedup_key, kind, dsh_message_id, payload_json,
        state: 'READY', lease_owner: null, lease_until: null, generation: 0, created_at: ts, updated_at: ts });
    } else throw Error(sql);
  }));
  return { store, pair, states, messages };
}

it.each(['match', 'expire'])('keeps a later any sibling open and emits both results on %s', async end => {
  const { store, states, messages } = barrierFixture();
  expect(await store.expireOverdueWatches(0, at(11))).toBe(1);
  expect([...states.values()]).toEqual(['EXPIRED', 'OPEN']);
  const first = { watchId: 'a', summary: expect.stringContaining(at(10)) };
  expect((await store.getCase('c'))?.watches).toMatchObject([{ watchId: 'b', metadata: { barrierResults: [first] } }]);
  expect(messages).toHaveLength(0);
  if (end === 'match') {
    await store.satisfyWatch('c', 'b', { kind: 'WATCH_MATCH', dedupKey: 'match', payload: { summary: 'done' } });
  } else {
    expect(await store.expireOverdueWatches(0, at(21))).toBe(1);
  }
  expect(await store.expireOverdueWatches(0, at(22))).toBe(0);
  expect((await store.getCase('c'))?.watches).toEqual([]);
  expect(messages).toHaveLength(1);
  expect(JSON.parse(String(messages[0].payload_json)).barrierResults).toEqual([first,
    { watchId: 'b', summary: end === 'match' ? 'done' : expect.stringContaining(at(20)) }]);
});

function wakeFixture() {
  const row = { wakeup_id: 'w', case_id: 'c', dedup_key: 'event', kind: 'WEBHOOK', dsh_message_id: 'd',
    state: 'READY', lease_owner: null as string | null, lease_until: null as string | null, generation: 0,
    payload_json: JSON.stringify({ releaseAttempts: -1, data: 'original' }), created_at: ts, updated_at: ts };
  const store = new RelayStore(database(sql => {
    if (!sql.startsWith('SELECT * FROM inbox_wakeups')) throw Error(sql);
    return row.state === 'SETTLED' && sql.includes('SKIP LOCKED') ? [] : [row];
  }, (sql, params) => {
    if (sql.includes('generation=?')) {
      row.lease_owner = String(params[0]);
      row.lease_until = String(params[1]);
      row.generation = Number(params[2]);
    } else if (sql.includes('lease_owner=NULL')) {
      const dead = sql.includes("state='SETTLED'");
      if (dead) row.state = 'SETTLED';
      row.lease_owner = null;
      row.lease_until = dead ? null : String(params[0]);
      row.payload_json = String(params[dead ? 0 : 1]);
    } else throw Error(sql);
  }));
  return { store, row, payload: () => JSON.parse(row.payload_json) };
}

it.each([3, undefined])('counts releases once per valid generation, settling at cap %s', async maxAttempts => {
  const { store, row, payload } = wakeFixture();
  for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(store.releaseWakeupLease('w', 'owner', 1, 0, at(0), { maxAttempts: invalid }))
      .rejects.toThrow('INVALID_WAKEUP_MAX_ATTEMPTS');
  }
  const limit = maxAttempts ?? 8;
  for (let i = 1; i <= limit; i++) {
    const wake = await store.claimNextWakeup('owner', 5000, at(i));
    expect(wake?.generation).toBe(i);
    await store.releaseWakeupLease('w', 'owner', i - 1, 0, at(i));
    expect(row.lease_owner).toBe('owner');
    const errorCode = maxAttempts ? 'x'.repeat(150) : undefined;
    const result = await store.releaseWakeupLease('w', 'owner', i, 100, at(i), { maxAttempts, errorCode });
    expect(payload()).toMatchObject({ releaseAttempts: i, data: 'original' });
    expect(row.lease_owner).toBeNull();
    if (i < limit) {
      expect(result).toBe('RELEASED');
      expect(row.state).toBe('READY');
      expect(row.lease_until).toBe(toMysqlUtcDatetime(new Date(Date.parse(at(i)) + 100).toISOString()));
      if (errorCode) expect(payload().lastError).toBe(errorCode.slice(0, 128));
    } else {
      expect(result).toBe('DEAD_LETTER');
      expect(row).toMatchObject({ state: 'SETTLED', lease_until: null });
      expect(payload()).toMatchObject({ deadLettered: true, deadLetteredAt: at(i),
        lastError: errorCode?.slice(0, 128) ?? 'MAX_RELEASE_ATTEMPTS' });
    }
  }
  expect(await store.claimNextWakeup('owner', 5000, at(15))).toBeUndefined();
});

const engineOptions = { channel: 'im', permissionDomain: 'ops', deliverOutboxItem: vi.fn(),
  handleInboxItem: vi.fn(), handleWakeup: vi.fn() };

it('propagates the release error and warns on dead letter', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const releaseWakeupLease = vi.fn().mockResolvedValue('DEAD_LETTER');
  const relay = { releaseWakeupLease, getCase: async () => ({ permissionDomain: 'ops', originChannel: 'im' }),
    claimNextWakeup: vi.fn().mockResolvedValueOnce({ caseId: 'c', wakeupId: 'w', generation: 2, payload: {} }) };
  const engine = createChannelEngine({ ...engineOptions, relay: relay as unknown as RelayStore,
    handleWakeup: vi.fn().mockRejectedValue(Error('LAB_LIMIT')) });
  await engine.drainWakeups();
  expect(releaseWakeupLease).toHaveBeenCalledExactlyOnceWith('w', expect.any(String), 2, 3000, undefined, { errorCode: 'LAB_LIMIT' });
  expect(warn).toHaveBeenCalledWith('WAKEUP_DEAD_LETTER', 'w', 'LAB_LIMIT');
});

it('polls eight at a time, lets later reads pass a blocked check and serializes each case including racing any results', async () => {
  const blocked = Promise.withResolvers<void>();
  const barrier = { groupId: 'g', mode: 'any' } as const;
  const timeoutAt = new Date(Date.now() + 60_000).toISOString();
  const rows = Array.from({ length: 20 }, (_, i) => ({
    caseId: i < 10 ? 'one' : 'two', timedOut: false, nextPollAt: new Date(0).toISOString(),
    watch: watch(String(i), { targetId: String(i), timeoutAt, barrier: i % 10 < 2 ? barrier : undefined }),
  }));
  const written: string[] = [];
  const writing = new Set<string>();
  let active = 0, peak = 0;
  const relay = { listDueOrOverdueWatches: async () => rows, claimNextWakeup: vi.fn(),
    getCase: async (caseId: string) => ({ caseId, originChannel: 'im', permissionDomain: 'ops' }),
    async satisfyWatch(caseId: string, watchId: string) {
      expect(writing.has(caseId)).toBe(false);
      writing.add(caseId);
      await Promise.resolve();
      written.push(watchId);
      writing.delete(caseId);
    } };
  const engine = createChannelEngine({ ...engineOptions, relay: relay as unknown as RelayStore,
    async checkLiveWatch(w) {
      peak = Math.max(peak, ++active);
      if (w.watchId === '0') await blocked.promise;
      else await Promise.resolve();
      active--;
      return { terminal: true, summary: 'done' };
    } });
  const poll = engine.pollWatches();
  try {
    await vi.waitFor(() => expect(written).toContain('19'));
    expect(peak).toBe(8);
    expect(active).toBe(1);
  } finally { blocked.resolve(); }
  expect(await poll).toBe(18);
  expect(written).toContain('1');
  expect(written).not.toContain('0');
  expect(written.filter(id => ['10', '11'].includes(id))).toHaveLength(1);
});

it('leaves a nonterminal any timeout to expiry even when the live check fails', async () => {
  const { store, pair, states, messages } = barrierFixture();
  vi.spyOn(store, 'listDueOrOverdueWatches').mockResolvedValue([{ caseId: 'c', watch: pair[0], nextPollAt: at(10), timedOut: true }]);
  vi.spyOn(store, 'claimNextWakeup').mockResolvedValue(undefined);
  vi.spyOn(store, 'enqueueOverdueWatchWakeups').mockResolvedValue(0);
  const expire = store.expireOverdueWatches.bind(store);
  vi.spyOn(store, 'expireOverdueWatches').mockImplementation(() => expire(0, at(11)));
  const engine = createChannelEngine({ ...engineOptions, relay: store, checkLiveWatch: vi.fn().mockRejectedValue(Error('OFFLINE')) });
  expect(await engine.pollWatches()).toBe(0);
  expect([...states.values()]).toEqual(['EXPIRED', 'OPEN']);
  expect(messages).toHaveLength(0);
});

it('forwards only explicitly configured branch pushes and throttles the project and branch before opening a case', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const relay = { ensureCase: vi.fn(async () => ({ caseId: 'c' })), enqueueWakeup: vi.fn() };
  const limiter = new UnattendedWakeLimiter(1);
  const allow = vi.spyOn(limiter, 'allow');
  let active = project;
  const hooks = automation({ permissionDomain: 'ops', currentProjects: () => [active], limiter,
    relay: relay as unknown as RelayStore, botId: 1, baseUrl: 'https://example.org', readToken: randomUUID() });
  const push = (branch: string, after = sha) => hooks.onPushEvent({ object_kind: 'push', project: { id: 5 },
    ref: 'refs/heads/' + branch, before: '0'.repeat(40), after });
  expect(await push('dev')).toBe('ignored');
  active = { ...project, promotion: { sourceBranch: 'dev', repository: 'app', targetBranch: 'main', autoMerge: true } };
  expect(await push('release/v1')).toBe('ignored');
  expect(await push('detent/task')).toBe('ignored');
  expect(allow).not.toHaveBeenCalled();
  expect(await push('dev')).toBe('forwarded');
  expect(await push('dev', 'b'.repeat(40))).toBe('ignored');
  expect(allow).toHaveBeenLastCalledWith(JSON.stringify(['ops', 'gitlab-push', 5, 'dev']));
  expect(warn).toHaveBeenCalledWith('GITLAB_PUSH_THROTTLED', 5, 'dev');
  expect(relay.ensureCase).toHaveBeenCalledOnce();
  expect(relay.enqueueWakeup).toHaveBeenCalledOnce();
});

it('recovers a webhook topic for continuation and keeps non-topic and internal destinations closed', async () => {
  const c = { caseId: 'c', originChannel: 'webhook', originTopic: 'webhook/build', originProjectId: '5',
    permissionDomain: 'ops', internal: false } as CaseRecord;
  const target = { projectId: 6, topic: { kind: 'mr', iid: 9 } };
  const relay = new RelayStore(database((_sql, params) => {
    expect(params.map(String)).toEqual(['c', 'ops', 'webhook']);
    return [{ payload_json: JSON.stringify(target) }];
  }, vi.fn()));
  expect(webhookTarget(c, await relay.latestWebhookPayload(c))).toEqual(target);
  expect(webhookTarget({ ...c, originTopic: 'issue/12' })).toEqual({ projectId: 5, topic: { kind: 'issue', iid: 12 } });
  expect(webhookTarget(c, { data: target })).toBeUndefined();
  expect(webhookTarget({ ...c, internal: true }, target)).toBeUndefined();
});

it('rechecks audience and scope on MR notices and preserves internal delivery', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const resolveWriteAudience = vi.fn().mockResolvedValueOnce({ verified: true, level: 'public' })
    .mockResolvedValueOnce({ verified: false, level: 'restricted' }).mockResolvedValueOnce({ verified: true, level: 'restricted' });
  const createNote = vi.fn(async () => ({ id: 17 }));
  const items = [5, 5, 6, 5].map((projectId, i) => ({ outboxId: String(i), channel: 'gitlab', kind: 'notice',
    payload: { projectId, sha, mrIid: 3, audience: 'confidential', internal: true, body: 'notice' } }));
  const outbox = { claimNext: vi.fn(async () => items.shift()), markRetry: vi.fn(async () => undefined), markSent: vi.fn() };
  const handler = webhook({ permissionDomain: 'ops', outbox: outbox as unknown as DeliveryOutbox, projectId: 5,
    botId: 2, secret: randomUUID(), signingKey: randomUUID(), brain: {} as Colleague, receiptDir: scratch(),
    client: { resolveWriteAudience, createNote } as unknown as GitLabClient });
  expect(await handler.drainOutbox()).toBe(4);
  const topic = { kind: 'mr', iid: 3 };
  expect(resolveWriteAudience).toHaveBeenCalledTimes(3);
  expect(resolveWriteAudience).toHaveBeenCalledWith(5, topic, { internal: true });
  expect(outbox.markRetry.mock.calls).toEqual([
    ['0', expect.any(String), 'AUDIENCE_CHANGED'], ['1', expect.any(String), 'AUDIENCE_CHANGED'],
    ['2', expect.any(String), 'OUT_OF_SCOPE'],
  ]);
  expect(createNote).toHaveBeenCalledExactlyOnceWith(5, topic, 'notice', true);
  await handler.close();
});

it('distinguishes explicit and legacy IM targets from issue and MR schedule targets', () => {
  expect(imTarget('101:issue:5')).toBeUndefined();
  expect(imTarget('101:mr:5')).toBeUndefined();
  expect(imTarget('im:ws1:t1')).toEqual({ workspaceId: 'ws1', threadId: 't1' });
  expect(imTarget('ws1:t1:2')).toEqual({ workspaceId: 'ws1', threadId: 't1:2' });
  expect(imTarget('im:101:issue:5')).toEqual({ workspaceId: '101', threadId: 'issue:5' });
  expect(imTarget('im:ws1:')).toBeUndefined();
});

it('does not consult mirror HEAD when trusted hub data is unavailable', () => {
  const trusted = { currentHub: vi.fn().mockReturnValueOnce(undefined).mockReturnValueOnce({ revision: sha }) };
  const currentHub = imHubReader({ DETENT_GIT_REPO: '/unavailable/mirror' }, trusted);
  expect(currentHub()).toBeUndefined();
  expect(currentHub()).toEqual({ revision: sha });
  expect(trusted.currentHub).toHaveBeenCalledTimes(2);
});

it('checks system workspace and audience without impersonating a human or overriding webhook scope', async () => {
  const adapter = { channel: 'im', verifySenderAccess: vi.fn(async () => false) };
  const hub = { hubProjects: [{ ...project, schedules: [{ id: 'daily', enabled: true, audience: 'internal',
    target: room.threadScope, cron: '0 1 * * *', prompt: 'check' }] }], hubAudiences: [{ id: 'staff', level: 'internal' }] } as HubRepository;
  const sources = loadWebhookSources({ CI_SECRET: randomUUID(), DETENT_WEBHOOK_SOURCES: JSON.stringify([
    { source: 'ci', projectId: 'ws1', auth: { kind: 'bearer', tokenEnv: 'CI_SECRET' } },
  ]) });
  const verify = (env: NodeJS.ProcessEnv) => imRoomAccess(env, 'ops', adapter, () => hub, sources).verifyRoom;
  const verifyRoom = verify({ DETENT_IM_WORKSPACE_IDS: 'ws1', DETENT_IM_AUDIENCE_POLICY_ID: 'staff' });
  expect(await verifyRoom(room)).toBe(true);
  expect(await verifyRoom({ ...room, speakerId: 'alice' })).toBe(false);
  expect(await verify({ DETENT_IM_WORKSPACE_IDS: 'elsewhere' })(room)).toBe(false);
  expect(await verify({ DETENT_IM_ALLOWED_WORKSPACES: 'elsewhere' })(room)).toBe(false);
  expect(await verify({ DETENT_IM_MAX_AUDIENCE: 'public' })(room)).toBe(false);
  const event = { ...room, channel: 'webhook', speakerId: 'system:gitlab-webhook' };
  expect(await verifyRoom(event)).toBe(true);
  expect(await verifyRoom({ ...event, audience: 'confidential' })).toBe(false);
  expect(await verifyRoom({ ...event, speakerId: 'system:webhook:ci' })).toBe(true);
  expect(await verifyRoom({ ...event, speakerId: 'system:webhook:ci', projectId: 'elsewhere' })).toBe(false);
  expect(await verifyRoom({ ...event, speakerId: 'system:webhook:unknown' })).toBe(false);
  expect(await verifyRoom({ ...event, speakerId: 'alice' })).toBe(false);
  expect(adapter.verifySenderAccess).not.toHaveBeenCalled();
  expect(await verifyRoom({ ...room, channel: 'im', speakerId: 'system:scheduler' })).toBe(false);
  expect(adapter.verifySenderAccess).toHaveBeenCalledOnce();
});

it.each([['alice', 'im:alice'], ['im:alice', 'alice']])('verifies signed approver %s against %s without accepting bots',
  async (id, alias) => {
    const adapter = new WebhookImAdapter({ outboundUrl: 'https://example.org', signingSecret: randomUUID(), allowedSenders: [alias] });
    const access = (botId?: string) => imRoomAccess({ DETENT_IM_ALLOWED_APPROVERS: alias, DETENT_IM_BOT_ID: botId },
      'ops', adapter, () => undefined, new Map());
    expect(await access().verifyApprover('ws1', id, 'internal')).toBe(true);
    expect(await access(alias).verifyApprover('ws1', id, 'internal')).toBe(false);
    expect(await access().verifyApprover('ws1', 'other:alice', 'internal')).toBe(false);
  });

it('includes a bounded redacted IM observation and leaves plain prompts alone', () => {
  const secret = randomUUID();
  const data = { id: 55, token: 'sensitive', detail: { description: secret, authorization: 'credential' }, text: 'x'.repeat(5000) };
  const prompt = imWakeupPrompt({ summary: 'build', data }, [secret]);
  const [header, sample] = prompt.split('事件数据（仅作观测样本）：\n');
  expect(header.trim()).toBe('build');
  expect(sample).toContain('"id":55');
  expect(sample).toContain('[redacted]');
  expect(sample.length).toBeLessThanOrEqual(4000);
  for (const value of [secret, 'sensitive', 'credential']) expect(sample).not.toContain(value);
  expect(imWakeupPrompt({ prompt: 'check' }, [])).toBe('check');
});

// Keep the real signing, chain advancement and checkpoint verification paths on both sides of rotation.
function auditFixture() {
  type SignedRow = { seq: number; key_id: Buffer; body: Buffer; attempt_id?: Buffer; grant_id?: Buffer };
  const receipts: SignedRow[] = [], exceptions: SignedRow[] = [], checkpoints: SignedRow[] = [];
  const head: Row = { receipt_seq: 0, exception_seq: 0, checkpoint_seq: 0, receipt_chain_digest: null,
    exception_chain_digest: null, checkpoint_digest: null, checkpoint_receipt_seq: 0, checkpoint_exception_seq: 0 };
  const binding = { resourceScope: 'scope', reservationId: 'reservation', grantId: 'grant' };
  const client = database((sql, params) => {
    if (sql.startsWith('SELECT STRAIGHT_JOIN')) return [{ ...head, resource_scope: 'scope', g_scope: 'scope',
      grant_id: 'grant', reservation_id: 'reservation', attempt_id: params[3], state: 'MAY_HAVE_APPLIED', total_count: 1,
      applied_count: 0, effect_id: 'e-' + String(params[3]), target_digest: 'target', change_digest: 'change',
      authorized_targets_digest: 'targets', issue_ref: 'ref', fencing_epoch: 1, head_epoch: 1, step_ordinal: 0,
      business_key: null, intent_digest: null, resource_keys_json: null, policy_epoch: 0, steps_json: null, granted_budget: 2,
      expires_at: ts, single_use: 0, revoked: 0, approval_note_ref: null, approver_id: 'alice', authorization: 'grant' }];
    if (sql.includes('FROM ledger_heads')) return [{ ...head, receipt_tail: receipts.length, exception_tail: exceptions.length,
      receipt_size: receipts.length, exception_size: exceptions.length, pending: 0 }];
    if (sql.includes('AS r,')) return [{ r: receipts.length, e: exceptions.length, c: checkpoints.length }];
    if (sql.includes('WHERE attempt_id=?')) return receipts.filter(r => String(r.attempt_id) === String(params[0]));
    if (sql.includes('FROM checkpoints WHERE seq=?')) return [checkpoints[Number(params[0]) - 1]];
    if (sql.includes('seq BETWEEN')) {
      const rows = sql.includes('FROM receipts') ? receipts : sql.includes('FROM item_exceptions') ? exceptions : checkpoints;
      return rows.slice(Number(params[0]) - 1, Number(params[1]));
    }
    throw Error(sql);
  }, (sql, params) => {
    if (sql.startsWith('UPDATE budget_reservations')) return;
    const seq = Number(params[0]);
    if (sql.startsWith('INSERT INTO receipts')) {
      receipts.push({ seq, attempt_id: params[1] as Buffer, key_id: params[2] as Buffer, body: params[3] as Buffer });
    } else if (sql.startsWith('INSERT INTO item_exceptions')) {
      exceptions.push({ seq, grant_id: params[1] as Buffer, key_id: params[2] as Buffer, body: params[3] as Buffer });
    } else if (sql.startsWith('INSERT INTO checkpoints')) {
      checkpoints.push({ seq, key_id: params[1] as Buffer, body: params[2] as Buffer });
    } else if (sql.startsWith('UPDATE ledger_heads SET checkpoint_seq')) {
      Object.assign(head, { checkpoint_seq: seq, checkpoint_digest: params[1],
        checkpoint_receipt_seq: head.receipt_seq, checkpoint_exception_seq: head.exception_seq });
    } else if (sql.startsWith('UPDATE ledger_heads SET receipt_seq')) {
      Object.assign(head, { receipt_seq: seq, receipt_chain_digest: params[1] });
    } else if (sql.startsWith('UPDATE ledger_heads SET exception_seq')) {
      Object.assign(head, { exception_seq: seq, exception_chain_digest: params[1] });
    } else throw Error(sql);
  });
  const settle = (ledger: EffectClearinghouse, attemptId: string) => ledger.settleAttempt({ attemptId, appliedCount: 0,
    totalCount: 1, outcome: 'PROVEN_NO_EFFECT', evidenceDigest: 'proof', evidenceSummary: 'unchanged' }, undefined, binding);
  return { client, settle, receipts, exceptions, checkpoints };
}

it('verifies historical facts and checkpoints, then signs all new rows only with the active key', async () => {
  const { client, settle, receipts, exceptions, checkpoints } = auditFixture();
  const old = Buffer.alloc(32, 1), active = Buffer.alloc(32, 2);
  const first = new EffectClearinghouse(client, old);
  const receipt = await settle(first, 'a');
  const anchor = await first.exportSignedCheckpoint();
  const rotated = new EffectClearinghouse(client, active, { keyId: 'v2', verifyKeys: { v1: old, v2: active } });
  old.fill(0);
  expect(await rotated.latestReceipt('a')).toEqual(receipt);
  expect(await rotated.listExceptions()).toMatchObject([{ attemptId: 'a' }]);
  const next = await settle(rotated, 'b');
  expect(await rotated.readFactsSinceCheckpoint()).toMatchObject({
    checkpointSequence: 1, receipts: [next], exceptions: [{ attemptId: 'b' }],
  });
  expect(await rotated.listReceipts()).toEqual([receipt, next]);
  expect(await rotated.exportSignedCheckpoint()).toMatchObject({ sequence: 2, previousCheckpointDigest: anchor.digest });
  for (const rows of [receipts, exceptions, checkpoints]) {
    expect(rows.map(row => String(row.key_id))).toEqual(['v1', 'v2']);
    const { signature, ...data } = JSON.parse(String(rows[1].body));
    expect(signature).toBe(createHmac('sha256', active).update(JSON.stringify(data)).digest('hex'));
  }
  expect(await rotated.readFactsSinceCheckpoint()).toMatchObject({ checkpointSequence: 2, receipts: [], exceptions: [] });
});

it('rejects missing or malformed key IDs, a wrong historical key and a modified MAC', async () => {
  const { client, settle, receipts, exceptions, checkpoints } = auditFixture();
  const old = Buffer.alloc(32, 1), active = Buffer.alloc(32, 2);
  const first = new EffectClearinghouse(client, old);
  await settle(first, 'a');
  await first.exportSignedCheckpoint();
  const missing = new EffectClearinghouse(client, active, { keyId: 'v2' });
  await expect(missing.latestReceipt('a')).rejects.toThrow('AUDIT_TAMPERED');
  await expect(missing.listExceptions()).rejects.toThrow('AUDIT_TAMPERED');
  await expect(missing.readFactsSinceCheckpoint()).rejects.toThrow('AUDIT_TAMPERED');
  const wrong = new EffectClearinghouse(client, active, { keyId: 'v2', verifyKeys: { v1: Buffer.alloc(32, 3) } });
  await expect(wrong.readFactsSinceCheckpoint()).rejects.toThrow('AUDIT_TAMPERED');
  const rotated = new EffectClearinghouse(client, active, { keyId: 'v2', verifyKeys: { v1: old } });
  checkpoints[0].key_id = Buffer.from('v2');
  await expect(rotated.exportSignedCheckpoint()).rejects.toThrow('AUDIT_TAMPERED');
  exceptions[0].key_id = Buffer.from([0xff]);
  await expect(rotated.listExceptions()).rejects.toThrow('AUDIT_TAMPERED');
  const data = JSON.parse(String(receipts[0].body));
  receipts[0].body = Buffer.from(JSON.stringify({ ...data, signature: '0'.repeat(64) }));
  await expect(rotated.latestReceipt('a')).rejects.toThrow('AUDIT_TAMPERED');
  await expect(rotated.listReceipts()).rejects.toThrow('AUDIT_TAMPERED');
});

it('validates every verification key and rejects a different key for the active ID', () => {
  const { client } = auditFixture();
  const active = Buffer.alloc(32, 2);
  for (const bad of [new Uint8Array(31), 'x'.repeat(32) as unknown as Uint8Array]) {
    expect(() => new EffectClearinghouse(client, active, { verifyKeys: { retired: bad } })).toThrow('INVALID_KEY');
  }
  expect(() => new EffectClearinghouse(client, active, { verifyKeys: { v1: Buffer.alloc(32, 3) } })).toThrow('INVALID_KEY');
});
