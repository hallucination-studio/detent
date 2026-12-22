import { randomUUID } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { caseIdentity, Colleague, type Partition } from '../../channels/colleague.ts';
import { createChannelEngine, isCaseUnattendedBudgetAllowed } from '../../channels/engine.ts';
import { webhook } from '../../channels/gitlab/index.ts';
import { Review } from '../../colleague/engineering/completion.ts';
import type { MysqlClient } from '../../storage/src/index.ts';
import * as executor from '../index.ts';
import { adapterMeta } from '../adapters/schema.ts';
import type { PreparedChange, Result } from '../change.ts';
import { observation } from '../connectors/types.ts';
import { resolveConnection } from '../exchange/envelope.ts';
import { EphemeralSecretStore } from '../exchange/secrets.ts';
import { ExchangeSession } from '../exchange/session.ts';
import { createAdapterTarget, type AdapterTargetOptions } from '../exchange/target.ts';
import { createObserve } from '../observe.ts';
import { proposals } from '../proposals.ts';
import type { DeliveryOutbox } from '../relay/control-plane.ts';
import { DeliveryStore } from '../relay/delivery-store.ts';
import { type CaseRecord, RelayStore } from '../relay/store.ts';
import { digest, Seals } from '../seal.ts';
import type { ExecutorService } from '../service.ts';
import { adapterModule, renderModule } from './adapter-fixture.ts';
import { discussion } from './delivery-fixture.ts';
import { using } from './fixture.ts';
import { native } from './native-fixture.ts';
import { socketFree } from './offline.ts';

socketFree();

const room: Partition = { channel: 'im', permissionDomain: 'team', projectId: 3, topic: 'thread/1',
  threadScope: '1', speakerId: 'alice', audience: 'internal', internal: false };
const startedAt = '2026-01-01T00:00:00.000Z', now = Date.parse(startedAt) + 7200000;
const budget = { startedAt, maxElapsedMs: 2700000, repairCommits: 0, maxRepairCommits: 4,
  failureFingerprints: {}, maxRepeatedFingerprint: 2 };
const record: CaseRecord = { ...caseIdentity(room), caseId: 'case', sessionId: 'session', sessionWriterEpoch: 1,
  watches: [], dueAt: null, status: 'ACTIVE', budget, createdAt: startedAt, updatedAt: startedAt };
const id = 'D-00000001', sibling = 'D-00000002', hidden = 'D-00000003', foreign = 'D-00000004';
const outputDigest = 'a'.repeat(64), revision = 'b'.repeat(40);
const change = (key: string) => ({ id: key, operation: 'sync', units: 1, level: key === hidden ? 'restricted' : 'internal',
  owner: key === foreign ? { ...room, threadScope: 'elsewhere' } : room } as PreparedChange);
const result: Result = { execution: 'confirmed', delivery: 'done', outputDigest,
  verifiedOutput: { revision, nested: { password: 'private-value', info: 'Bearer confidential-value' } },
  receipt: { appliedCount: 1, outcome: 'CONFIRMED' } as Result['receipt'] };
const goal = { goalSummary: 'Recover service', acceptanceCriteria: ['probe succeeds', 'business sample passes'] };

function projectionFixture(status: Result = result) {
  const read = vi.fn(async (key: string) => key === sibling ? { execution: 'waiting', delivery: 'blocked' } : status);
  const service = { available: () => [], change, status: read, voted: () => false } as unknown as ExecutorService;
  const relay = { ensureCase: async () => record, findCaseByIdentity: async () => record } as unknown as RelayStore;
  const deliveryStore = { ensureDelivery: vi.fn().mockResolvedValue({}), recordEvidence: vi.fn().mockResolvedValue(undefined),
    getDelivery: async () => ({ delivery: { ...goal, permissionDomain: 'team', stage: 'pending_acceptance',
      changeIds: [id, sibling, hidden, foreign] }, events: [] }) } as unknown as DeliveryStore;
  const enqueue = vi.fn();
  const engine = using(createChannelEngine({ channel: room.channel, permissionDomain: room.permissionDomain, relay,
    executor: service, deliveryStore, outbox: { enqueue, claimNext: vi.fn() } as unknown as DeliveryOutbox,
    deliverOutboxItem: vi.fn(), handleInboxItem: vi.fn(), handleWakeup: vi.fn() }));
  const brain = using(new Colleague({ apiKey: 'unused' }, service, relay, undefined, { deliveryStore }));
  return { service, engine, read, enqueue, commitments: () => brain['collectCommitments']('k', room, record) };
}

it('projects only visible verified output, the case plan and visible sibling states', async () => {
  const { service, engine, read, enqueue, commitments } = projectionFixture();
  const tools = await proposals(service, room, vi.fn());
  const status = await tools.status(id);
  expect(status.data).toMatchObject({ verifiedOutput: { revision, nested: { info: '[redacted]' } },
    outcome: 'CONFIRMED', outputDigest, confirmed: 1 });
  await expect(tools.status(hidden)).rejects.toThrow('NOT_VISIBLE');
  await expect(tools.status(foreign)).rejects.toThrow('NOT_VISIBLE');
  await engine.onCardSettled(change(hidden), result);
  expect(enqueue).not.toHaveBeenCalled();
  await engine.onCardSettled(change(id), result);
  expect(enqueue).toHaveBeenCalledOnce();
  const body = enqueue.mock.calls[0][0].payload.body;
  expect(body).toContain('已核实回执输出（可信事实）：\n');
  expect(body).toContain('同任务其余变更：' + sibling + ' waiting/blocked');
  const items = (await commitments()).join('\n');
  expect(items).toContain(goal.goalSummary);
  expect(items).toContain(JSON.stringify(goal.acceptanceCriteria));
  expect(items).toContain('verifiedOutput=');
  for (const value of [body, items, JSON.stringify(status.data)]) {
    expect(value).toContain(revision);
    expect(value).toContain(outputDigest);
    for (const secret of ['private-value', 'confidential-value', hidden, foreign]) expect(value).not.toContain(secret);
  }
  expect(read).not.toHaveBeenCalledWith(hidden);
  expect(read).not.toHaveBeenCalledWith(foreign);
});

it.each([200, 800, 1500])('bounds each projection by UTF-8 bytes for %i wide characters', async length => {
  const status = { ...result, verifiedOutput: { text: '测'.repeat(length) } };
  const { service, engine, enqueue, commitments } = projectionFixture(status);
  const tools = await proposals(service, room, vi.fn());
  const marker = { _truncated: true, outputDigest };
  expect((await tools.status(id)).data).toMatchObject({ verifiedOutput: length > 1400 ? marker : status.verifiedOutput });
  await engine.onCardSettled(change(id), status);
  expect(enqueue.mock.calls[0][0].payload.body).toContain(JSON.stringify(length > 700 ? marker : status.verifiedOutput));
  expect((await commitments()).join('\n')).toContain(JSON.stringify(marker));
});

// Exercise the store's actual statements and codecs offline. Row locking is tested separately on MySQL.
function stores(status = 'ACTIVE') {
  const db = using(new DatabaseSync(':memory:'));
  db.exec(`CREATE TABLE cases (case_id PRIMARY KEY, permission_domain, origin_channel, origin_project_id, origin_topic,
    thread_scope, speaker_id, audience, internal_flag, session_id, business_key, status, watches_json, budget_json,
    due_at, created_at, updated_at);
    CREATE TABLE case_deliveries (case_id PRIMARY KEY, permission_domain, goal_summary, acceptance_criteria_json,
    change_ids_json, stage DEFAULT 'investigating', created_at, updated_at);
    CREATE TABLE case_delivery_events (case_id, observed_at, created_at, event_id);`);
  const at = '2026-01-01 00:00:00.000';
  db.prepare(`INSERT INTO cases VALUES (?, ?, 'im', '3', 'thread/1', '1', 'alice', 'internal', 0, 'session',
    NULL, ?, '[]', ?, NULL, ?, ?)`).run(Buffer.from('case'), Buffer.from('team'), status,
    JSON.stringify({ ...budget, repairCommits: 3, failureFingerprints: { same: 2 } }), at, at);
  const prepare = (sql: string) => db.prepare(sql.replace(/ FOR (UPDATE|SHARE)$/, '').replaceAll('UTC_TIMESTAMP(3)', 'CURRENT_TIMESTAMP'));
  const tx = {
    query: async (sql: string, args: SQLInputValue[]) => prepare(sql).all(...args),
    execute: async (sql: string, args: SQLInputValue[]) => prepare(sql).run(...args),
  };
  const client = { ...tx, transaction: async (work: (tx: unknown) => Promise<unknown>) => work(tx) } as unknown as MysqlClient;
  return { delivery: new DeliveryStore(client), relay: new RelayStore(client), client, db };
}

it('persists a plan, preserves the omitted goal and rejects domain and byte limit violations', async () => {
  const { delivery, client } = stores();
  expect(await delivery.updatePlan('case', 'team', goal)).toMatchObject(goal);
  const reader = new DeliveryStore(client);
  expect((await reader.getDelivery('case'))?.delivery).toMatchObject(goal);
  await expect(delivery.updatePlan('case', 'other', goal)).rejects.toThrow('CASE_BINDING_MISMATCH');
  for (const input of [{ ...goal, goalSummary: '测'.repeat(342) }, { acceptanceCriteria: ['测'.repeat(86)] },
    { acceptanceCriteria: Array(33).fill('ok') }, { acceptanceCriteria: Array(32).fill('x'.repeat(256)) }])
    await expect(delivery.updatePlan('case', 'team', input)).rejects.toThrow();
  expect((await reader.getDelivery('case'))?.delivery).toMatchObject(goal);
  expect(await delivery.updatePlan('case', 'team', { acceptanceCriteria: [] }))
    .toMatchObject({ goalSummary: goal.goalSummary, acceptanceCriteria: [] });
});

it('binds the plan MCP tool to a live room and denies secrets in either field', async () => {
  const { delivery } = stores();
  const open = vi.spyOn(executor, 'openLab').mockResolvedValue({ expiresAt: Date.now() + 60000,
    clean: (s: string) => s, close: vi.fn(), run: async () => ({ finishReason: 'completed', finalResponse: 'ok' }),
  } as unknown as Awaited<ReturnType<typeof executor.openLab>>);
  const relay = { ensureCase: async () => record } as unknown as RelayStore;
  const brain = using(new Colleague({ apiKey: 'unused' }, undefined, relay, undefined, { deliveryStore: delivery }));
  await brain.ask(room, 'start', async () => true);
  const tools = open.mock.calls[0][0].deliveryTools!;
  const secret = randomUUID();
  let allowed = true;
  const server = using(await createObserve({ git: { repo: 'unused', level: 'internal', readToken: secret } },
    async () => allowed, undefined, undefined, tools));
  const { token } = server.issue({ ...room, sessionId: 'session', expiresAt: Date.now() + 60000 });
  const call = async (args: object) => {
    const res = await fetch(server.url + '/mcp', { method: 'POST',
      headers: { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'update_delivery_plan', arguments: args } }) });
    if (!res.ok) return { http: res.status };
    return JSON.parse((await res.json()).result.content[0].text);
  };
  expect(await call(goal)).toMatchObject({ status: 'ok', data: goal });
  for (const input of [{ ...goal, goalSummary: token }, { acceptanceCriteria: ['ok', secret] }, { acceptanceCriteria: ['password=abc'] }])
    expect(await call(input)).toMatchObject({ status: 'unauthorized' });
  allowed = false;
  expect(await call({ acceptanceCriteria: [] })).toEqual({ http: 403 });
  allowed = true;
  await brain.close();
  expect(await call({ acceptanceCriteria: [] })).toMatchObject({ status: 'unauthorized' });
  expect((await delivery.getDelivery('case'))?.delivery).toMatchObject(goal);
});

function observe(review: Review, tool: string, data: object, error = false) {
  const raw = JSON.stringify(observation('observe', 'delivery', error ? 'unauthorized' : 'ok', 'sample', { data }));
  review.record(tool === 'prepare_workspace' ? tool : 'mcp__observe__' + tool, {}, {}, raw, error);
}

it('nudges once for an unmet plan or pending stage, without treating runtime or denied evidence as business acceptance', () => {
  for (const [tool, data] of [['update_delivery_plan', goal], ['delivery_status', { stage: 'pending_acceptance' }]] as const) {
    const review = new Review();
    observe(review, tool, data);
    observe(review, 'record_delivery_evidence', { layer: 'runtime', status: 'pass' });
    observe(review, 'record_delivery_evidence', { layer: 'business', status: 'pass' }, true);
    expect(review.next()).toContain('尚有未完成验收');
    expect(review.next()).toBeUndefined();
  }
  const empty = new Review();
  observe(empty, 'update_delivery_plan', { acceptanceCriteria: [] });
  expect(empty.next()).toBeUndefined();
});

it('distinguishes a terminal watch from a pending wait and keeps edit checks after approval preparation', () => {
  const review = new Review();
  observe(review, 'update_delivery_plan', goal);
  observe(review, 'register_watches', { watchIds: [] });
  expect(review.next()).toContain('尚有未完成验收');
  review.record('edit', {}, {}, '');
  observe(review, 'prepare_workspace', { id });
  const gap = review.next();
  expect(gap).toContain('尚未验证');
  expect(gap).not.toContain('尚有未完成验收');
  expect(review.next()).toBeUndefined();
});

it.each([
  ['record_delivery_evidence', { layer: 'business', status: 'pass' }],
  ['register_watch', { watchId: 'w' }], ['register_watches', { watchIds: ['w'] }],
  ['prepare', { id }], ['prepare_workspace', { id }],
] as const)('stops the acceptance reminder after %s succeeds', (tool, data) => {
  const review = new Review();
  observe(review, 'update_delivery_plan', goal);
  observe(review, tool, data);
  expect(review.next()).toBeUndefined();
  const failed = new Review();
  observe(failed, 'delivery_status', { stage: 'pending_acceptance' });
  observe(failed, tool, data, true);
  expect(failed.next()).toContain('尚有未完成验收');
});

const base = { version: 1, id: 'sync', carrier: 'http', binding: 'svc', resourceType: 'app', effect: 'write' } as const;
const web = { carrier: 'http', binding: 'svc', origin: 'https://svc.example' } as const;
const writer = { ...web, write: { kind: 'bearer', tokenEnv: 'WRITER' } } as const;
const write = { id: 'sync', resourceType: 'app', method: 'POST', pathTemplate: '/sync', effect: 'write' } as const;
const post = { method: 'POST', path: '/sync' };
const allow = async () => {};

it('bounds adapter settings and leaves concurrency opt-in', () => {
  expect(adapterMeta.parse({ ...base, maxSteps: 64, concurrency: 16 })).toMatchObject({ maxSteps: 64, concurrency: 16 });
  for (const settings of [{ maxSteps: 0 }, { maxSteps: 65 }, { concurrency: 0 }, { concurrency: 17 }, { concurrency: 2.5 }])
    expect(adapterMeta.safeParse({ ...base, ...settings }).success).toBe(false);
});

it.each([16, 12])('enforces the %i-step boundary in both static and dynamic pipelines', async limit => {
  const meta = limit === 16 ? base : { ...base, maxSteps: limit };
  const send = vi.fn(async () => Response.json({ ok: true }));
  const c = resolveConnection({ ...writer, operations: [write] }, { WRITER: randomUUID() }, { fetch: send });
  const options = { connections: new Map([['svc', c]]), secrets: new EphemeralSecretStore() };
  for (const dynamic of [false, true]) {
    const run = (count: number) => {
      const steps = Array.from({ length: count }, (_, i) => ({ ...post, id: 'step' + i }));
      const m = dynamic ? adapterModule(meta, `export function nextStep({steps}) {
        const step = ${JSON.stringify(steps)}[Object.keys(steps).length]
        return step ? {step} : {done:true}
      }`) : renderModule(meta, ...steps);
      return new ExchangeSession(options, m, {}, {}).run('target', allow);
    };
    send.mockClear();
    await expect(run(limit)).resolves.toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledTimes(limit);
    send.mockClear();
    await expect(run(limit + 1)).rejects.toThrow('STEP_LIMIT');
    expect(send).toHaveBeenCalledTimes(dynamic ? limit : 0);
  }
});

const login = { id: 'login', operation: 'issue', effect: 'credential-issue', method: 'POST', path: '/issue',
  binding: 'issuer', secretOutput: { token: { path: '/token' }, consumerBinding: 'svc' } };
const intermediate = { id: 'read', method: 'GET', operation: 'inspect', path: '/status' };
const consumer = { ...post, id: 'consume', operation: 'sync', authFromStep: 'login' };
function credentialRun(dynamic: boolean, ...steps: object[]) {
  const calls: string[] = [], secrets = new EphemeralSecretStore();
  const consume = vi.spyOn(secrets, 'consume');
  const send: typeof fetch = async (url, init) => {
    const path = new URL(String(url)).pathname;
    calls.push(path + ' ' + (new Headers(init?.headers).get('authorization') ?? ''));
    return Response.json(path === '/issue' ? { token: 'one-use' } : { ready: true });
  };
  const issuer = resolveConnection({ ...web, binding: 'issuer', operations: [{ ...write, id: 'issue',
    pathTemplate: '/issue', effect: 'credential-issue', allowedSecretOutput: { tokenPaths: ['/token'], allowedConsumers: ['svc'] } }] },
  {}, { fetch: send });
  const service = (binding: string) => resolveConnection({ ...web, binding, operations: [write,
    { id: 'inspect', effect: 'read', resourceType: 'app', method: 'GET', pathTemplate: '/status' }] }, {}, { fetch: send });
  const connections = new Map([['issuer', issuer], ['svc', service('svc')], ['other', service('other')]]);
  const meta = { ...base, carrier: 'pipeline' };
  const m = dynamic ? adapterModule(meta, `export function nextStep({steps}) {
    const step = ${JSON.stringify(steps)}[Object.keys(steps).length]
    if (step?.authFromStep && !steps.read?.ready) throw Error()
    return step ? {step} : {done:true}
  }`) : renderModule(meta, ...steps);
  const session = new ExchangeSession({ connections, secrets }, m, {}, {});
  return { calls, consume, session, run: () => session.run('host-1', allow) };
}

it.each([false, true])('binds a non-adjacent credential exactly once across a read, dynamic=%s', async dynamic => {
  const { run, consume, session, calls } = credentialRun(dynamic, login, intermediate, consumer);
  await expect(run()).resolves.toMatchObject({ ok: true });
  expect(calls).toEqual(['/issue ', '/status ', '/sync Bearer one-use']);
  const binding = { consumerBinding: 'svc', operationId: 'sync', targetId: 'host-1', purpose: 'http-auth' };
  expect(consume).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(binding), binding);
  expect(JSON.stringify(session.ctx)).not.toContain('one-use');
  const mismatch = credentialRun(dynamic, login, intermediate, { ...consumer, binding: 'other' });
  await expect(mismatch.run()).rejects.toThrow('SECRET_BINDING_MISMATCH');
  expect(mismatch.consume).not.toHaveBeenCalled();
  const duplicate = credentialRun(dynamic, login, intermediate, consumer, { ...consumer, id: 'again' });
  await expect(duplicate.run()).rejects.toThrow('SECRET_BINDING_MISMATCH');
  expect(duplicate.consume).toHaveBeenCalledTimes(dynamic ? 1 : 0);
});

it('revokes an abandoned dynamic handle and rejects static issuance without a consumer before dispatch', async () => {
  const revoke = vi.spyOn(EphemeralSecretStore.prototype, 'revoke');
  const abandoned = credentialRun(true, login, intermediate);
  await expect(abandoned.run()).rejects.toThrow('SECRET_BINDING_MISMATCH');
  expect(revoke).toHaveBeenCalledOnce();
  expect(abandoned.consume).not.toHaveBeenCalled();
  const missing = credentialRun(false, login, intermediate);
  await expect(missing.run()).rejects.toThrow('SECRET_BINDING_MISMATCH');
  expect(missing.calls).toEqual([]);
});

const hosts = ['a', 'b', 'c', 'd', 'e', 'f'];
async function hostBatch(send: typeof fetch, concurrency?: number) {
  const path = '/hosts/{resource.item}', resourceSlots = { hosts };
  const adapter = adapterModule({ ...base, units: { countResource: 'hosts' }, perTarget: true, concurrency,
    output: { jobId: 'string' } }, `
    export const nextStep = ({phase, steps}) => phase === 'shared' || steps.main ? {done:true}
      : {step:{method:'POST',path:'${path}'}}
    export const interpret = ({response}) => ({state:response.state,output:{jobId:response.jobId}})
  `);
  const c = resolveConnection({ ...writer, operations: [{ ...write, pathTemplate: path }] }, { WRITER: randomUUID() }, { fetch: send });
  const { options, request } = native({ kind: 'adapter', adapterId: base.id, adapterDigest: digest(adapter.meta),
    binding: base.binding, effect: 'write', carrier: base.carrier, resourceType: base.resourceType,
    resourceSlots, inputSchema: {}, units: hosts.length }, send);
  const opts: AdapterTargetOptions = { ...options, adapter, resourceSlots, connections: new Map([['svc', c]]),
    secrets: new EphemeralSecretStore() };
  const target = createAdapterTarget(opts);
  const dispatch = await request(target);
  const seals = new Seals(opts.stateDir, opts.signingKey);
  return { target, dispatch, restored: createAdapterTarget(opts), done: () => seals.has(dispatch.effectId + '.done') };
}

it.each([undefined, 3])('limits concurrent dispatch to %s and seals verified results for every host', async concurrency => {
  let active = 0, peak = 0;
  const calls: string[] = [];
  const overlap = Promise.withResolvers<void>();
  const { target, dispatch, restored, done } = await hostBatch(async url => {
    const host = String(url).split('/').at(-1)!;
    calls.push(host);
    peak = Math.max(peak, ++active);
    if (active > 1) overlap.resolve();
    if (concurrency && calls.length === 1) await Promise.race([overlap.promise, delay(3000, undefined, { ref: false })]);
    active--;
    return Response.json({ state: 'applied', jobId: 'job-' + host });
  }, concurrency);
  await target.send(dispatch);
  expect(peak).toBeLessThanOrEqual(concurrency ?? 1);
  expect(peak).toBeGreaterThanOrEqual(concurrency ? 2 : 1);
  expect(done()).toBe(true);
  expect(await restored.lookup(dispatch.effectId)).toMatchObject({ applied: 6,
    verifiedOutput: { hosts: Object.fromEntries(hosts.map(h => [h, { jobId: 'job-' + h }])) } });
  await restored.send(dispatch);
  expect(calls.sort()).toEqual(hosts);
});

it('preserves known partial outcomes and never seals an invalid per-host output', async () => {
  const partial = await hostBatch(async url => String(url).endsWith('/b') ? Response.json({}, { status: 403 })
    : Response.json({ state: 'applied', jobId: 'other' }), 3);
  await partial.target.send(partial.dispatch);
  expect(await partial.restored.lookup(partial.dispatch.effectId)).toMatchObject({ applied: 5, detail: 'PARTIAL_HOSTS',
    perTarget: { b: 'failed' }, verifiedOutput: { hosts: { a: { jobId: 'other' } } } });
  const invalid = await hostBatch(async () => Response.json({ state: 'applied', jobId: 99 }), 3);
  await invalid.target.send(invalid.dispatch);
  expect(invalid.done()).toBe(false);
});

it('retains a common declared output and omits oversized host maps without losing the terminal proof', async () => {
  for (const large of [false, true]) {
    const batch = await hostBatch(async url => Response.json({ state: 'applied',
      jobId: large ? String(url) + '测'.repeat(1000) : 'shared' }), 3);
    await batch.target.send(batch.dispatch);
    const proof = await batch.restored.lookup(batch.dispatch.effectId);
    expect(proof?.applied).toBe(6);
    expect(proof?.verifiedOutput).toEqual(large ? undefined : { jobId: 'shared' });
  }
});

it('stops admitting hosts on protection and settles in-flight work before throwing', async () => {
  const { target, dispatch, done } = await hostBatch(vi.fn(), 3);
  const started: string[] = [], finished: string[] = [];
  vi.spyOn(ExchangeSession.prototype, 'run').mockImplementation(async function (this: ExchangeSession, host) {
    if (this.ctx.phase === 'shared') return;
    started.push(host);
    if (host === 'b') throw Error('PROTECTION_HELD');
    await delay(20);
    finished.push(host);
  });
  await expect(target.send(dispatch)).rejects.toThrow('PROTECTION_HELD');
  expect(started).toEqual(['a', 'b', 'c']);
  expect(finished.sort()).toEqual(['a', 'c']);
  expect(done()).toBe(false);
});

it('keeps long watches eligible while applying elapsed and commit limits to repairs', () => {
  const waiting: CaseRecord = { ...record, status: 'WATCHING' };
  expect(isCaseUnattendedBudgetAllowed(waiting, now)).toBe(true);
  expect(isCaseUnattendedBudgetAllowed(waiting, now, { enforceElapsed: true })).toBe(false);
  expect(isCaseUnattendedBudgetAllowed({ ...record, budget: { ...budget, repairCommits: 1 } }, now)).toBe(false);
  expect(isCaseUnattendedBudgetAllowed({ ...record, budget: { ...budget, repairCommits: 4 } }, Date.parse(startedAt))).toBe(false);
  expect(isCaseUnattendedBudgetAllowed({ ...record, status: 'BLOCKED' }, now)).toBe(false);
});

it('reopens a blocked case once and keeps only the five most recent block entries', async () => {
  const { relay, db } = stores('BLOCKED');
  expect(await relay.reopenBlockedCase('absent', 'ignored')).toBeUndefined();
  const at = new Date(now).toISOString();
  const current = await relay.reopenBlockedCase('case', 'human-turn', at);
  expect(current).toMatchObject({ status: 'ACTIVE', updatedAt: at, budget: { ...budget, startedAt: at,
    blockHistory: [{ at, reason: 'human-turn', repairCommits: 3 }] } });
  expect(await relay.getCase('case')).toEqual(current);
  for (let i = 0; i < 6; i++) {
    db.exec("UPDATE cases SET status='BLOCKED'");
    await relay.reopenBlockedCase('case', String(i) + 'x'.repeat(200), at);
  }
  const history = (await relay.getCase('case'))!.budget.blockHistory!;
  expect(history.map(h => h.reason[0])).toEqual(['1', '2', '3', '4', '5']);
  expect(history.every(h => h.reason.length === 128)).toBe(true);
});

it.each(['ACTIVE', 'WATCHING'])('leaves the %s case and its repair budget untouched', async status => {
  const { relay } = stores(status);
  const before = await relay.getCase('case');
  expect(await relay.reopenBlockedCase('case', 'human-turn', new Date(now).toISOString())).toEqual(before);
  expect(await relay.getCase('case')).toEqual(before);
});

it('reopens only on a verified human comment, never a pipeline, bot, or repeated delivery', async () => {
  const { settings, timeline } = discussion('follow up');
  const reopenBlockedCase = vi.fn(), ask = vi.fn(async () => 'checked');
  const relay = { findCaseByIdentity: vi.fn(async () => ({ ...record, status: 'BLOCKED' })), reopenBlockedCase,
    findCasesByWatch: vi.fn(async () => []), claimNextWakeup: vi.fn() } as unknown as RelayStore;
  const handler = using(webhook({ ...settings, relay, brain: { ask } as unknown as Colleague }));
  const event = { object_kind: 'note', project: { id: 1 }, issue: { iid: 2 }, user: { id: 7 },
    object_attributes: { id: 1, noteable_type: 'Issue', action: 'create' } };
  expect(await handler({ object_kind: 'pipeline', project: event.project,
    object_attributes: { id: 8, ref: 'dev', sha: revision, status: 'success' } })).toBe(204);
  expect(await handler({ ...event, user: { id: settings.botId } })).toBe(204);
  expect(reopenBlockedCase).not.toHaveBeenCalled();
  timeline.push({ id: 1, author: { id: 7 }, body: 'continue', system: false, internal: false });
  expect(await handler(event)).toBe(204);
  expect(await handler(event)).toBe(204);
  expect(reopenBlockedCase).toHaveBeenCalledExactlyOnceWith('case', 'human-turn');
  expect(reopenBlockedCase).toHaveBeenCalledBefore(ask);
  expect(ask).toHaveBeenCalledOnce();
});
