import { expect, it, vi } from 'vitest';
import { hubGovernanceSchema, MAX_SELF_REPAIR_ATTEMPTS, watchSpecSchema, type GatewayService } from '../../executor/contracts.ts';
import { GitLabClient, assemble, verifyReply } from '../../gitlab/src/index.ts';
import { RelayStore, type CaseWatch } from '../../executor/relay/store.ts';
import type { DeliveryOutbox } from '../../executor/relay/control-plane.ts';
import type { Colleague } from '../colleague.ts';
import { webhook } from '../gitlab/index.ts';
import type { MysqlClient } from '../../storage/src/index.ts';
import { automation, checkLiveWatch, deliverGitLabUnattendedReply, deliverRepairBlocked,
  extractFailedPipelineSummary, matchGitLabWakeups } from '../gitlab/automation.ts';
import type { PipelineEvent, PushEvent } from '../gitlab/events.ts';
import { relayEvents } from '../gitlab/relay.ts';
import { digest } from '../../executor/seal.ts';
import { UnattendedWakeLimiter } from '../engine.ts';
import { findDueSlots, startScheduler } from '../scheduler.ts';
import { ingestGenericWebhook, loadWebhookSources } from '../webhooks/generic.ts';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openChannelHub } from '../config.ts';
import { owner, proposal, receipt, scratch, using } from './fixtures.ts';

const sha = 'b'.repeat(40);
const project = { id: 77, path_with_namespace: 'group/app' };
const push: PushEvent = { object_kind: 'push', project, before: 'a'.repeat(40), after: sha, ref: 'refs/heads/test' };
const pipeline: PipelineEvent = { object_kind: 'pipeline', project,
  object_attributes: { id: 1, sha, ref: 'work/test', status: 'failed' } };
const governance = hubGovernanceSchema.parse({
  projects: { app: { owners: ['ops'], repos: [77] } },
  wakeups: [
    { id: 'test', kind: 'gitlab_push', repo: 'group/app', project: 'app', branch: 'test' },
    { id: 'ci', kind: 'gitlab_pipeline', repo: 77, project: 'app', statuses: ['failed', 'canceled'] },
    { id: 'green', kind: 'gitlab_pipeline', repo: '77', project: 'app', statuses: ['success'], branch: 'test' },
    { id: 'tickets', kind: 'webhook', source: 'alerts', project: 'app', prompt: 'inspect' },
    { id: 'hourly', kind: 'schedule', project: 'app', prompt: 'check', cron: '0 * * * *', timezone: 'UTC' },
    { id: 'paused', kind: 'schedule', prompt: 'ignore', cron: '* * * * *', enabled: false },
  ],
});
const reader = { baseUrl: 'https://code.example', readToken: 'test-credential' };

it('matches only the configured repo, branch, kind and statuses', () => {
  const ids = (event: PipelineEvent | PushEvent) => matchGitLabWakeups(governance, event).map(w => w.id);
  expect(ids(push)).toEqual(['test']);
  expect(ids({ ...push, ref: 'refs/heads/other' })).toEqual([]);
  expect(ids({ ...push, project: { id: 33 } })).toEqual([]);
  expect(ids(pipeline)).toEqual(['ci']);
  expect(ids({ ...pipeline, object_attributes: { ...pipeline.object_attributes, status: 'running' } })).toEqual([]);
  expect(ids({ ...pipeline, object_attributes: { ...pipeline.object_attributes, status: 'success', ref: 'test' } })).toEqual(['green']);
});

it('matches wildcard and exact push and pipeline branches, including pipelines with no branch filter', () => {
  const rule = { project: 'app', repo: 77 };
  const rules = hubGovernanceSchema.parse({ wakeups: [
    ...['gitlab_push', 'gitlab_pipeline'].flatMap(kind => [
      { ...rule, kind, id: kind + '-all', branch: '*' },
      { ...rule, kind, id: kind + '-work', branch: 'detent/*' },
      { ...rule, kind, id: kind + '-dev', branch: 'dev' },
    ]),
    { ...rule, kind: 'gitlab_pipeline', id: 'omitted' },
  ] });
  const ids = (event: PipelineEvent | PushEvent) => matchGitLabWakeups(rules, event).map(w => w.id);
  const pushed = (ref: string) => ids({ ...push, ref: 'refs/heads/' + ref });
  const failed = (ref: string) => ids({ ...pipeline, object_attributes: { ...pipeline.object_attributes, ref } });
  expect(pushed('detent/team/fix')).toEqual(['gitlab_push-all', 'gitlab_push-work']);
  expect(pushed('dev')).toEqual(['gitlab_push-all', 'gitlab_push-dev']);
  expect(pushed('develop')).toEqual(['gitlab_push-all']);
  expect(ids({ ...push, ref: 'refs/tags/dev' })).toEqual([]);
  expect(failed('detent/fix-check')).toEqual(['gitlab_pipeline-all', 'gitlab_pipeline-work', 'omitted']);
  expect(failed('dev')).toEqual(['gitlab_pipeline-all', 'gitlab_pipeline-dev', 'omitted']);
  expect(failed('develop')).toEqual(['gitlab_pipeline-all', 'omitted']);
});

it('extracts a bounded redacted job tail and excludes allowed failures', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json([
    { id: 2, status: 'failed', allow_failure: true }, { id: 3, status: 'failed', allow_failure: false, name: 'test' },
  ])).mockResolvedValueOnce(new Response('x'.repeat(100000) + ' password=hide test-credential glpat-abcdef final-line'));
  const result = await extractFailedPipelineSummary(77, 1, { ...reader, send });
  expect(result).toContain('final-line');
  expect(result).not.toMatch(/hide|test-credential|glpat-/);
  expect(result!.length).toBeLessThan(1700);
  expect(send.mock.calls[1][0]).toContain('/projects/77/jobs/3/trace');
  expect(send.mock.calls[1][1]?.redirect).toBe('error');
});

it('charges each distinct work branch failure atomically and stops at three even across new SHAs', async () => {
  const ts = '2026-02-01 01:00:00.000';
  const messages = new Map<string, Record<string, unknown>>();
  let c: Record<string, unknown> | undefined;
  const tx = {
    async query(sql: string, args: unknown[] = []) {
      if (sql.startsWith('SELECT UTC_TIMESTAMP')) return [{ ts }];
      if (sql.includes('FROM cases')) return [c];
      if (sql.includes('FROM inbox_wakeups')) return [messages.get(String(args[1]))];
      throw Error(sql);
    },
    async execute(sql: string, args: unknown[]) {
      if (sql.startsWith('INSERT INTO cases')) {
        const [case_id, permission_domain, origin_channel, origin_project_id, origin_topic, thread_scope, speaker_id,
          audience, internal_flag, session_id, watches_json, budget_json] = args;
        if (c) expect(String(c.case_id)).toBe(String(case_id));
        c ??= { case_id, permission_domain, origin_channel, origin_project_id, origin_topic, thread_scope, speaker_id,
          audience, internal_flag, session_id, watches_json, budget_json, session_writer_epoch: 0, due_at: null,
          status: 'ACTIVE', created_at: ts, updated_at: ts };
      } else if (sql.startsWith('UPDATE cases SET budget_json')) c!.budget_json = args[0];
      else if (sql.startsWith("UPDATE cases SET status='BLOCKED'")) c!.status = 'BLOCKED';
      else if (sql.startsWith('INSERT INTO inbox_wakeups')) {
        const [wakeup_id, case_id, permission_domain, channel, dedup_key, kind, dsh_message_id, payload_json] = args;
        messages.set(String(dedup_key), { wakeup_id, case_id, permission_domain, channel, dedup_key, kind, dsh_message_id,
          payload_json, state: 'READY', lease_owner: null, lease_until: null, generation: 0, created_at: ts, updated_at: ts });
      } else throw Error(sql);
    },
  };
  const relay = new RelayStore({ transaction: (work: (db: typeof tx) => unknown) => work(tx) } as unknown as MysqlClient);
  const onRepairBlocked = vi.fn(async () => { throw Error('DELIVERY_FAILED'); });
  const hooks = automation({ ...reader, currentGovernance: () => governance, permissionDomain: 'ops', relay, onRepairBlocked,
    workBranchPrefixes: ['work/'] });
  await hooks.onPipelineEvent(pipeline);
  await hooks.onPipelineEvent(pipeline);
  for (let id = 2; id <= 4; id++) await hooks.onPipelineEvent({ ...pipeline, object_attributes: {
    ...pipeline.object_attributes, id, sha: String(id).repeat(40) } });
  expect(MAX_SELF_REPAIR_ATTEMPTS).toBe(3);
  expect([...messages.values()].map(w => w.kind)).toEqual(Array(3).fill('PIPELINE_FAILED'));
  expect(c!.status).toBe('BLOCKED');
  expect(JSON.parse(String(c!.budget_json)).repairCommits).toBe(3);
  await hooks.onPipelineEvent({ ...pipeline, object_attributes: { ...pipeline.object_attributes, id: 5 } });
  expect(onRepairBlocked).toHaveBeenCalledOnce();
  expect(onRepairBlocked).toHaveBeenCalledWith(expect.objectContaining({
    projectId: 77, branch: 'work/test', sha: '4'.repeat(40), audience: 'internal',
    blockReason: 'attempts_exhausted', repairCommits: 3,
  }));
  const repair = () => relay.enqueueRepairWakeup({ caseId: String(c!.case_id), dedupKey: 'new',
    kind: 'PIPELINE_FAILED', payload: { source: 'ci', summary: 'failure' } }, 'repeat');
  expect(await repair()).toMatchObject({ newlyBlocked: false, blockReason: 'already_blocked' });
  const budget = JSON.parse(String(c!.budget_json));
  for (const [blockReason, changes] of [['elapsed_timeout', { maxElapsedMs: 0 }],
    ['repeated_failure', { maxRepeatedFingerprint: 1, failureFingerprints: { repeat: 1 } }]] as const) {
    c!.status = 'ACTIVE';
    c!.budget_json = Buffer.from(JSON.stringify({ ...budget, repairCommits: 1, ...changes }));
    expect(await repair()).toMatchObject({ newlyBlocked: true, blockReason, repairCommits: 1 });
  }
});

it('suppresses both repair and fallback wakeups only for a watched work branch failure', async () => {
  const ensureCase = vi.fn(async () => ({ caseId: 'one' }));
  const enqueueRepairWakeup = vi.fn(), enqueueWakeup = vi.fn().mockResolvedValue({ inserted: true });
  const relay = { ensureCase, enqueueRepairWakeup, enqueueWakeup } as unknown as RelayStore;
  const hooks = automation({ ...reader, currentGovernance: () => governance, permissionDomain: 'ops', relay,
    workBranchPrefixes: ['work/'] });
  expect(await hooks.onPipelineEvent(pipeline, { suppressRepair: true })).toBe(0);
  expect(ensureCase).not.toHaveBeenCalled();
  expect(enqueueRepairWakeup).not.toHaveBeenCalled();
  expect(enqueueWakeup).not.toHaveBeenCalled();
  const ordinary = { ...pipeline, object_attributes: { ...pipeline.object_attributes, ref: 'main' } };
  expect(await hooks.onPipelineEvent(ordinary, { suppressRepair: true })).toBe(1);
  expect(enqueueWakeup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'WEBHOOK' }));
});

it('checks pipeline watch ownership before automation and only satisfies requested terminal statuses', async () => {
  const watch: CaseWatch = { watchId: 'branch', kind: 'gitlab_pipeline', repo: 77, targetId: 'work/test',
    metadata: { approvedPlanId: 'D-1234ABCD' },
    targetSha: sha, createdAt: '2026-02-01T01:00:00.000Z', timeoutAt: '2026-02-01T02:00:00.000Z' };
  const c = { permissionDomain: 'ops', caseId: 'task', watches: [watch] };
  const findCasesByWatch = vi.fn(async () => [c]);
  const satisfyWatch = vi.fn(), onPipelineEvent = vi.fn().mockResolvedValue(0), drain = vi.fn();
  const relay = { findCasesByWatch, satisfyWatch } as unknown as RelayStore;
  const options = { relay, permissionDomain: 'ops', client: {} as GitLabClient, onPipelineEvent,
    canReadWatch: async (w: CaseWatch) => w.watchId !== 'unreadable' };
  const events = relayEvents(options, id => id === 77, vi.fn(), drain);
  await events.pipeline(pipeline);
  expect(findCasesByWatch.mock.calls).toMatchObject(['1', 'work/test', sha].map(targetId =>
    [{ permissionDomain: 'ops', channels: ['gitlab', 'webhook', 'schedule'], kind: 'gitlab_pipeline', targetId }]));
  expect(satisfyWatch).toHaveBeenCalledExactlyOnceWith('task', 'branch', expect.objectContaining({
    kind: 'WATCH_MATCH', payload: expect.objectContaining({ eventKind: 'gitlab_pipeline', sha, branch: 'work/test',
      approvedPlanId: 'D-1234ABCD', data: pipeline.object_attributes }),
  }), []);
  expect(findCasesByWatch).toHaveBeenCalledBefore(satisfyWatch);
  expect(satisfyWatch).toHaveBeenCalledBefore(onPipelineEvent);
  expect(onPipelineEvent).toHaveBeenCalledExactlyOnceWith(pipeline, { suppressRepair: true });
  expect(onPipelineEvent).toHaveBeenCalledBefore(drain);

  c.watches = [{ ...watch, terminalStatuses: ['success'] }];
  await events.pipeline(pipeline);
  expect(onPipelineEvent).toHaveBeenNthCalledWith(2, pipeline, { suppressRepair: true });
  expect(satisfyWatch).toHaveBeenCalledOnce();
  c.watches = [{ ...watch, metadata: { priorSha: sha } }, { ...watch, targetSha: push.before },
    { ...watch, watchId: 'unreadable' }, { ...watch, repo: 42 }, { ...watch, targetId: 'another-branch' }];
  await events.pipeline(pipeline);
  expect(onPipelineEvent).toHaveBeenNthCalledWith(3, pipeline, undefined);
  expect(satisfyWatch).toHaveBeenCalledOnce();
  expect(drain).toHaveBeenCalledTimes(3);

  await relayEvents({ ...options, relay: undefined }, () => true, vi.fn(), drain).pipeline(pipeline);
  expect(onPipelineEvent).toHaveBeenNthCalledWith(4, pipeline, undefined);
  expect(drain).toHaveBeenCalledTimes(3);
});

it('throttles matching pushes and routes ordinary pipeline events through WEBHOOK', async () => {
  const enqueueWakeup = vi.fn(async (_event: unknown) => ({ inserted: true }));
  const relay = { ensureCase: async () => ({ caseId: 'one' }), enqueueWakeup } as unknown as RelayStore;
  const hooks = automation({ ...reader, currentGovernance: () => governance, permissionDomain: 'ops', relay,
    limiter: new UnattendedWakeLimiter(1) });
  expect(await hooks.onPushEvent(push)).toBe(1);
  expect(await hooks.onPushEvent(push)).toBe(0);
  expect(await hooks.onPipelineEvent(pipeline)).toBe(1);
  expect(enqueueWakeup.mock.calls.map(([item]) => item)).toMatchObject([
    { kind: 'WEBHOOK', payload: { eventKind: 'gitlab_push' } }, { kind: 'WEBHOOK', payload: { eventKind: 'gitlab_pipeline' } },
  ]);
});

it('routes enabled cron slots and authenticated sources exclusively through governance', async () => {
  const enqueueWakeup = vi.fn(async (_event: unknown) => ({ inserted: true }));
  const relay = { ensureCase: async () => ({ caseId: 'one' }), enqueueWakeup } as unknown as RelayStore;
  const deps = { permissionDomain: 'ops', relay, governance };
  const scheduler = startScheduler({ ...deps, currentGovernance: () => governance,
    now: () => new Date('2026-06-01T00:00:01Z') });
  try { expect(await scheduler.tick()).toBe(1); expect(await scheduler.tick()).toBe(0); }
  finally { await scheduler.close(); }
  const sources = loadWebhookSources({ ALERT_TOKEN: 'sensitive', DETENT_WEBHOOK_SOURCES: JSON.stringify([
    { source: 'alerts', auth: { kind: 'bearer', tokenEnv: 'ALERT_TOKEN' }, summaryPath: '/text' },
  ]) });
  const send = (authorization: string, rules = governance) => ingestGenericWebhook('alerts',
    Buffer.from('{"text":"hello sensitive"}'), { authorization }, sources, { ...deps, governance: rules });
  expect(await send('bad')).toEqual({ status: 403 });
  await send('Bearer sensitive', { ...governance, wakeups: [] });
  await send('Bearer sensitive');
  expect(enqueueWakeup.mock.calls).toMatchObject([
    [{ payload: { source: 'schedule', summary: 'check' } }],
    [{ kind: 'WEBHOOK', payload: { source: 'alerts', summary: 'inspect\nhello [redacted]' } }],
  ]);
});

it.each(['missing', 'wrong sha'])('falls back to a numeric branch for a legacy pipeline watch (%s)', async failure => {
  const targetId = '20261225';
  const watch: CaseWatch = { watchId: 'numeric', kind: 'gitlab_pipeline', projectId: 77, targetId, targetSha: sha,
    createdAt: new Date(0).toISOString(), timeoutAt: new Date(100).toISOString() };
  const found = { id: 42, ref: targetId, sha, status: 'success' };
  const send = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(failure === 'missing' ? new Response(null, { status: 404 })
      : Response.json({ id: Number(targetId), sha: 'a'.repeat(40), status: 'success' }))
    .mockResolvedValueOnce(Response.json([found]));
  expect(await checkLiveWatch(watch, { ...reader, send })).toMatchObject({ terminal: true, data: found });
  const path = reader.baseUrl + '/api/v4/projects/77/pipelines';
  expect(send.mock.calls.map(([url]) => url)).toEqual([path + '/' + targetId, path + '?ref=' + targetId + '&sha=' + sha]);
});

it('respects explicit pipeline IDs, refs and SHAs even when they look like another kind', async () => {
  const watch: CaseWatch = { watchId: 'explicit', kind: 'gitlab_pipeline', projectId: 77, targetId: '20261225',
    createdAt: new Date(0).toISOString(), timeoutAt: new Date(100).toISOString() };
  const found = { id: 42, ref: watch.targetId, sha, status: 'success' };
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(Response.json([found])).mockResolvedValueOnce(Response.json([found]))
    .mockResolvedValueOnce(Response.json([{ ...found, ref: sha }]));
  const opts = { ...reader, send };
  expect((await checkLiveWatch({ ...watch, targetKind: 'pipeline_id' }, opts)).terminal).toBe(false);
  expect((await checkLiveWatch({ ...watch, targetKind: 'ref' }, opts)).terminal).toBe(true);
  expect((await checkLiveWatch({ ...watch, targetKind: 'sha', targetId: sha }, opts)).terminal).toBe(true);
  expect((await checkLiveWatch({ ...watch, targetKind: 'ref', targetId: sha }, opts)).terminal).toBe(true);
  expect(send.mock.calls.map(([url]) => new URL(String(url)).search))
    .toEqual(['', '?ref=20261225', '?sha=' + sha, '?ref=' + sha]);
});

it('checks live timers, exact git identities and HTTP status pointers via the gateway', async () => {
  const watch: CaseWatch = { watchId: 'w', kind: 'timer', targetId: '22', projectId: 77,
    createdAt: new Date(0).toISOString(), timeoutAt: new Date(100).toISOString() };
  expect((await checkLiveWatch(watch)).terminal).toBe(true);
  expect((await checkLiveWatch({ ...watch, timeoutAt: new Date(Date.now() + 60000).toISOString() })).terminal).toBe(false);
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ id: 22, sha, status: 'failed' }))
    .mockResolvedValueOnce(Response.json({ iid: 22, state: 'merged', sha }))
    .mockResolvedValueOnce(Response.json({ iid: 22, state: 'merged', sha: 'a'.repeat(40) }));
  const git = (kind: CaseWatch['kind']) => checkLiveWatch({ ...watch, kind, targetSha: sha }, { ...reader, send });
  expect((await git('gitlab_pipeline')).terminal).toBe(true);
  expect((await git('gitlab_mr')).terminal).toBe(true);
  expect((await git('gitlab_mr')).terminal).toBe(false);
  const dispatch = vi.fn().mockResolvedValue({ outcome: 'executed', status: 200, taintLevel: 'internal', data: { state: 'up' } });
  const gateway = { dispatch } as unknown as GatewayService;
  const http: CaseWatch = { ...watch, kind: 'http_poll', serviceId: 'api', path: '/health', statusPath: '/state',
    expectedValue: 'up', metadata: { owner, sessionId: 'sess' } };
  expect((await checkLiveWatch(http, { gateway })).terminal).toBe(true);
  expect(dispatch).toHaveBeenCalledWith(owner, 'sess', expect.objectContaining({ method: 'GET', readOnly: true }));
  const extra = { query: { revision: sha }, headers: { 'X-Tenant': 'ops' } };
  const poll = watchSpecSchema.parse({ kind: 'http_poll', serviceId: 'api', path: '/health', targetId: '22', ...extra });
  expect((await checkLiveWatch({ ...http, ...poll }, { gateway })).terminal).toBe(true);
  expect(dispatch).toHaveBeenLastCalledWith(owner, 'sess', expect.objectContaining({ method: 'GET', ...extra }));
  expect((await checkLiveWatch({ ...http, expectedValue: 'down' }, { gateway })).terminal).toBe(false);
  expect((await checkLiveWatch(http)).terminal).toBe(false);
});

it('retains legacy poll identity while distinguishing query and header changes', async () => {
  const ts = '2026-02-01 01:00:00.000';
  const watch: CaseWatch = { kind: 'http_poll', watchId: 'original', serviceId: 'api', path: '/health', targetId: 'svc',
    createdAt: '2026-02-01T01:00:00.000Z', timeoutAt: '2026-02-01T01:01:00.000Z' };
  const row = { case_id: 'one', permission_domain: 'ops', origin_channel: 'schedule', origin_project_id: 'app',
    origin_topic: 'schedule/hourly/now', thread_scope: 'hourly', speaker_id: 'system:scheduler', audience: 'internal',
    internal_flag: 0, session_id: 'session', watches_json: JSON.stringify([watch]), budget_json: '{}',
    session_writer_epoch: 0, due_at: null, status: 'WATCHING', created_at: ts, updated_at: ts };
  const tx = {
    async query(sql: string) {
      if (sql.includes('FROM cases')) return [row];
      if (sql.startsWith('SELECT UTC_TIMESTAMP')) return [{ ts }];
      if (sql.includes('FROM watches')) return [];
      throw Error(sql);
    },
    execute: vi.fn(),
  };
  const relay = new RelayStore({ transaction: (work: (db: typeof tx) => unknown) => work(tx) } as unknown as MysqlClient);
  const ids = await relay.registerWatches('one', [
    { ...watch, watchId: 'copy' },
    { ...watch, watchId: 'params', query: { region: 'a' } },
    { ...watch, watchId: 'headers', headers: { Region: 'a' } },
    { ...watch, watchId: 'headers-copy', headers: { Region: 'a' } },
  ]);
  expect(ids).toEqual(['original', 'params', 'headers', 'headers']);
});

function unattended() {
  const client = new GitLabClient({ ...reader, collabToken: 'write-only', fetch: async () => { throw Error('UNEXPECTED_FETCH'); } });
  const audience = vi.spyOn(client, 'resolveWriteAudience').mockResolvedValue({ verified: true, level: 'internal', internal: false });
  const note = { id: 1, author: { id: 99 }, body: '' };
  const create = vi.spyOn(client, 'createNote').mockResolvedValue(note);
  const reply = vi.spyOn(client, 'replyDiscussion').mockResolvedValue(note);
  const settings = { projectId: 1, signingKey: 'reply-signing-key'.repeat(3) };
  const room = { ...owner, channel: 'schedule', projectId: 'app', threadScope: 'hourly',
    topic: 'schedule/hourly/now', speakerId: 'system:scheduler' };
  const options = { client, settings, room, answer: 'verified', proposals: new Map(), secrets: [reader.readToken],
    allowedProjectIds: (id: number) => id === 77 || id === 1, currentGovernance: () => governance,
    wake: { kind: 'WEBHOOK' as const, dshMessageId: 'turn-123', payload: { source: 'schedule', summary: 'run' } } };
  return { create, reply, audience, options };
}

function mrWebhook() {
  const { options } = unattended();
  const watch: CaseWatch = { watchId: 'mr', kind: 'gitlab_mr', projectId: 77, targetId: '22', targetSha: sha,
    createdAt: '2026-02-01T01:00:00.000Z', timeoutAt: '2026-02-01T02:00:00.000Z' };
  const c = { permissionDomain: 'ops', caseId: 'task', watches: [watch] };
  const findCasesByWatch = vi.fn(async () => [c]);
  const satisfyWatch = vi.fn(), claimNextWakeup = vi.fn(), ask = vi.fn();
  const relay = { findCasesByWatch, satisfyWatch, claimNextWakeup } as unknown as RelayStore;
  const getProject = vi.spyOn(options.client, 'getProject').mockResolvedValue(project);
  const currentGovernance = () => hubGovernanceSchema.parse({
    projects: { app: { owners: ['ops'], repos: [77, project.path_with_namespace] } },
  });
  const handle = using(webhook({ ...options.settings, client: options.client, allowedProjectIds: options.allowedProjectIds,
    brain: { ask } as unknown as Colleague, botId: 88, permissionDomain: 'ops', receiptDir: scratch(), secret: 'hook-secret',
    relay, currentGovernance, canReadWatch: async w => w.watchId !== 'unreadable' }));
  const send = (action: string, head?: string, actor = 88) => handle({
    object_kind: 'merge_request', project, user: { id: actor },
    object_attributes: { id: 45, iid: 22, action, last_commit: head ? { id: head } : undefined },
  });
  return { send, c, watch, findCasesByWatch, satisfyWatch, claimNextWakeup, getProject, ask };
}

it('wakes pinned MR watches on a bot merge with a matching head and drains after terminal events', async () => {
  const { send, c, watch, findCasesByWatch, satisfyWatch, claimNextWakeup, getProject, ask } = mrWebhook();
  expect(await send('open', sha)).toBe(204);
  expect(await send('update', push.before)).toBe(204);
  expect(findCasesByWatch).not.toHaveBeenCalled();
  expect(claimNextWakeup).not.toHaveBeenCalled();
  expect(await send('merge')).toBe(204);
  expect(await send('merge', push.before)).toBe(204);
  expect(satisfyWatch).not.toHaveBeenCalled();
  expect(claimNextWakeup).toHaveBeenCalledTimes(2);
  claimNextWakeup.mockClear();
  c.watches[0] = { ...watch, metadata: { approvedPlanId: 'D-1234ABCD' } };
  c.watches.push({ ...watch, watchId: 'unreadable' }, { ...watch, watchId: 'close', terminalStatuses: ['closed'] },
    { ...watch, watchId: 'other', targetId: '23' }, { ...watch, watchId: 'wrong-repo', repo: 1 });
  expect(await send('merge', sha)).toBe(204);
  expect(findCasesByWatch).toHaveBeenCalledWith({ permissionDomain: 'ops', channels: ['gitlab', 'webhook', 'schedule'],
    kind: 'gitlab_mr', targetId: '22' });
  expect(satisfyWatch).toHaveBeenCalledExactlyOnceWith('task', 'mr', {
    dedupKey: digest(['task', 'mr', watch.createdAt]), kind: 'WATCH_MATCH',
    payload: { source: 'gitlab', eventKind: 'gitlab_mr', projectId: 77, topic: { kind: 'mr', iid: 22 }, sha,
      approvedPlanId: 'D-1234ABCD', summary: 'GitLab MR 状态为 merged', data: { iid: 22, state: 'merged', sha } },
  }, []);
  expect(getProject).not.toHaveBeenCalled();
  expect(satisfyWatch).toHaveBeenCalledBefore(claimNextWakeup);
  expect(claimNextWakeup).toHaveBeenCalledOnce();
  expect(ask).not.toHaveBeenCalled();
});

it('verifies an MR slug once per close, fails closed and coalesces unpinned watches without a head', async () => {
  const { send, c, watch, satisfyWatch, getProject, claimNextWakeup } = mrWebhook();
  const bySlug = { ...watch, repo: project.path_with_namespace, targetSha: undefined };
  c.watches = [bySlug, { ...bySlug, watchId: 'second', terminalStatuses: ['closed'] }];
  getProject.mockRejectedValueOnce(Error('unavailable')).mockResolvedValueOnce({ ...project, path_with_namespace: 'other/app' });
  expect(await send('close', undefined, 7)).toBe(204);
  expect(await send('close', undefined, 7)).toBe(204);
  expect(satisfyWatch).not.toHaveBeenCalled();
  expect(await send('close', undefined, 7)).toBe(204);
  expect(getProject.mock.calls).toEqual([[77], [77], [77]]);
  expect(satisfyWatch).toHaveBeenCalledExactlyOnceWith('task', 'mr', {
    dedupKey: digest(['task', 'mr', watch.createdAt]), kind: 'WATCH_MATCH',
    payload: { source: 'gitlab', eventKind: 'gitlab_mr', projectId: 77, topic: { kind: 'mr', iid: 22 },
      summary: 'GitLab MR 状态为 closed', data: { iid: 22, state: 'closed' } },
  }, ['second']);
  expect(claimNextWakeup).toHaveBeenCalledTimes(3);
});

it('posts a signed approval continuation only to the original verified discussion', async () => {
  const { create, reply, audience, options } = unattended();
  const p = proposal({ owner: options.room });
  const thread = { id: 'review', root: 8, boundAt: 42, approvalLocation: { projectId: 77, topic: { kind: 'mr', iid: 4 } } };
  const gateway = { proposal: vi.fn(() => p), thread: vi.fn(() => thread) };
  const wake = { ...options.wake, kind: 'APPROVAL_SETTLED' as const,
    payload: { ...options.wake.payload, proposalId: p.id, receipt: receipt(p) } };
  const send = () => deliverGitLabUnattendedReply({ ...options, gateway, wake });
  await send();
  expect(audience).toHaveBeenCalledWith(77, thread.approvalLocation.topic, { discussionId: 'review' });
  expect(reply).toHaveBeenCalledWith(77, thread.approvalLocation.topic, 'review', expect.any(Array), false);
  expect(verifyReply(assemble(reply.mock.calls[0][3]), options.settings.signingKey)).toMatchObject({ status: 'done', phase: 'sealed' });
  audience.mockResolvedValueOnce({ verified: false, reason: 'changed' });
  await send();
  audience.mockResolvedValueOnce({ verified: true, level: 'public', internal: false });
  await send();
  gateway.proposal.mockReturnValueOnce({ ...p, level: 'restricted' });
  await send();
  gateway.proposal.mockReturnValueOnce({ ...p, owner });
  await send();
  await deliverGitLabUnattendedReply({ ...options, gateway, wake, proposals: new Map([['next', undefined]]) });
  expect(reply).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
});

it('keeps unattended turns silent without a single authorized target or when an approval was requested', async () => {
  const { create, reply, audience, options } = unattended();
  const rule = governance.wakeups.find(r => r.id === 'hourly')!;
  const rules = (notifyTarget: object) => hubGovernanceSchema.parse({ ...governance, wakeups: [{ ...rule, notifyTarget }] });
  for (const target of [{}, { issueIid: 2, imThreadId: 'another' }, { mrIid: 0 }]) expect(() => rules(target)).toThrow();
  await deliverGitLabUnattendedReply(options);
  const opts = { ...options, currentGovernance: () => rules({ issueIid: 13 }) };
  await deliverGitLabUnattendedReply({ ...opts, proposals: new Map([['one', undefined]]) });
  await deliverGitLabUnattendedReply({ ...opts, answer: '  ' });
  await deliverGitLabUnattendedReply({ ...opts, allowedProjectIds: () => false });
  expect(audience).not.toHaveBeenCalled();
  // Fail closed when a project has multiple repositories and the rule omits an explicit repo.
  const multiRepoGov = () => hubGovernanceSchema.parse({
    ...governance,
    projects: { ...governance.projects, app: { ...governance.projects.app, repos: [77, 88] } },
    wakeups: [{ ...rule, notifyTarget: { issueIid: 13 } }],
  });
  await deliverGitLabUnattendedReply({ ...opts, currentGovernance: multiRepoGov });
  expect(create).not.toHaveBeenCalled();
  // Resolve an explicit path slug repo via verified getProject lookup instead of falling back.
  const getProject = vi.spyOn(options.client, 'getProject').mockResolvedValue({
    id: 77, path_with_namespace: 'group/app',
  });
  const slugRepoGov = () => hubGovernanceSchema.parse({
    ...governance,
    projects: { ...governance.projects, app: { ...governance.projects.app, repos: ['group/app', 88] } },
    wakeups: [{ kind: 'gitlab_push', id: 'hourly', project: 'app', repo: 'group/app', branch: 'main', prompt: 'check',
      audience: 'internal', notifyTarget: { issueIid: 13 } }],
  });
  await deliverGitLabUnattendedReply({ ...opts, currentGovernance: slugRepoGov });
  expect(getProject).toHaveBeenCalledWith('group/app');
  expect(create).toHaveBeenCalledTimes(1);
  create.mockClear();
  audience.mockResolvedValueOnce({ verified: false, reason: 'changed' });
  await deliverGitLabUnattendedReply(opts);
  audience.mockResolvedValueOnce({ verified: true, level: 'public', internal: false });
  await deliverGitLabUnattendedReply(opts);
  expect(create).not.toHaveBeenCalled();
  await deliverGitLabUnattendedReply(opts);
  expect(create).toHaveBeenCalledWith(77, { kind: 'issue', iid: 13 }, expect.any(Array), false);
  expect(verifyReply(assemble(create.mock.calls[0][2]), options.settings.signingKey)).toMatchObject({ status: 'done' });
  const enqueue = vi.fn();
  await deliverGitLabUnattendedReply({ ...opts, outbox: { enqueue } });
  expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ dedupKey: 'unattended:turn-123' }));
  expect(create).toHaveBeenCalledOnce();
  expect(reply).not.toHaveBeenCalled();
});

it('posts verified repair counts and redacted diagnostics only to an unambiguous open branch MR', async () => {
  const { create, audience, options } = unattended();
  const mr = { state: 'opened', iid: 5, sha, source_branch: 'work/test', target_branch: 'main', source_project_id: 77 };
  const list = vi.spyOn(options.client, 'listOpenMergeRequestsForBranch').mockResolvedValue([mr]);
  const send = () => deliverRepairBlocked({ projectId: 77, branch: 'work/test', sha, repairCommits: 1,
    audience: 'internal', blockReason: 'elapsed_timeout', summary: 'failed ' + reader.readToken }, options);
  list.mockResolvedValueOnce([mr, mr]).mockResolvedValueOnce([{ ...mr, source_project_id: 22 }]);
  await send();
  await send();
  audience.mockResolvedValueOnce({ verified: false, reason: 'changed' });
  await send();
  expect(create).not.toHaveBeenCalled();
  await send();
  expect(create).toHaveBeenCalledWith(77, { kind: 'mr', iid: 5 }, expect.any(Array), false);
  const body = assemble(create.mock.calls[0][2]);
  expect(body).toContain('已超过本轮修复时限');
  expect(body).toContain('已计入 1 次，最多 3 次');
  expect(body).not.toContain(reader.readToken);
  expect(verifyReply(body, options.settings.signingKey)?.status).toBe('blocked');
  const enqueue = vi.fn();
  await deliverRepairBlocked({ caseId: 'case-1', projectId: 77, branch: 'work/test', sha, repairCommits: 1,
    audience: 'internal', blockReason: 'elapsed_timeout', summary: 'failed ' + reader.readToken }, { ...options, outbox: { enqueue } });
  expect(enqueue).toHaveBeenCalledOnce();
  expect(enqueue.mock.calls[0][0]).toMatchObject({ kind: 'reply', caseId: 'case-1', payload: { repairBlocked: true, projectId: 77, branch: 'work/test' } });
});

it('rechecks the live rule and audience on outbox drain and only looks up a prior uncertain send', async () => {
  const { create, options, audience } = unattended();
  let target = 13;
  const currentGovernance = () => hubGovernanceSchema.parse({ ...governance,
    wakeups: governance.wakeups.map(r => r.id === 'hourly' ? { ...r, notifyTarget: { issueIid: target } } : r) });
  const enqueue = vi.fn();
  await deliverGitLabUnattendedReply({ ...options, currentGovernance, outbox: { enqueue } });
  const item: { attempts: number; lastError: string | null; outboxId: string; payload: { body: string } } = {
    ...enqueue.mock.calls[0][0], attempts: 0, lastError: null, outboxId: 'note',
  };
  const claimNext = vi.fn();
  const markSent = vi.fn(), markRetry = vi.fn(async (_id: string, _owner: string, code: string) => {
    item.lastError = code;
  });
  const outbox = { claimNext, markSent, markRetry } as unknown as DeliveryOutbox;
  const server = using(webhook({ ...options.settings, client: options.client, allowedProjectIds: options.allowedProjectIds,
    brain: {} as Colleague, botId: 99, permissionDomain: 'ops', receiptDir: scratch(), secret: 'hook-secret',
    outbox, currentGovernance, verifyUnattended: async () => true }));
  const drain = async () => {
    item.attempts++;
    claimNext.mockResolvedValueOnce({ ...item });
    await server.drainOutbox();
  };
  target = 14;
  await drain();
  target = 13;
  audience.mockResolvedValueOnce({ verified: true, level: 'public', internal: false });
  await drain();
  expect(markRetry).toHaveBeenCalledTimes(2);
  expect(item.attempts).toBe(2);
  expect(create).not.toHaveBeenCalled();
  await drain();
  expect(create).toHaveBeenCalledOnce();
  expect(markSent).toHaveBeenCalledTimes(1);
  // Simulate a prior uncertain post-write failure: must reconcile via listNotes without re-sending.
  item.lastError = 'GITLAB_HTTP_502';
  vi.spyOn(options.client, 'listNotes').mockResolvedValue([{ id: 1, author: { id: 99 }, internal: false, body: item.payload.body }]);
  await drain();
  expect(markSent).toHaveBeenCalledTimes(2);
  expect(create).toHaveBeenCalledOnce();
});

it('asks for at most five open MRs on the exact encoded source branch using the read identity', async () => {
  const send = vi.fn<typeof fetch>(async () => Response.json([]));
  const client = new GitLabClient({ ...reader, collabToken: 'collaboration-only', fetch: send });
  await client.listOpenMergeRequestsForBranch(77, 'work/test&more');
  expect(send.mock.calls[0][0]).toBe(reader.baseUrl + '/api/v4/projects/77/merge_requests?state=opened&source_branch=work%2Ftest%26more&per_page=5');
  expect(new Headers(send.mock.calls[0][1]?.headers).get('PRIVATE-TOKEN')).toBe(reader.readToken);
});

it('reads governance.yaml only from the activated immutable hub commit', async () => {
  const repo = scratch();
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Tester',
    '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  writeFileSync(join(repo, 'governance.yaml'), JSON.stringify(governance));
  git('add', 'governance.yaml');
  git('commit', '-qm', 'approved rules');
  const revision = git('rev-parse', 'HEAD');
  writeFileSync(join(repo, 'governance.yaml'), 'wakeups: []');
  git('commit', '-qam', 'unactivated rules');
  writeFileSync(join(repo, 'governance.yaml'), 'invalid: worktree');
  const gateway = { hubInfo: () => ({ revision, rootOwners: ['ops'], projectIds: ['app'], isBootstrap: false }) };
  const hub = using(await openChannelHub(gateway, { DETENT_GIT_REPO: repo, DETENT_HUB_REFRESH_MS: '0' }));
  expect(hub.currentHub()).toMatchObject({ revision, fileCount: 1 });
  expect(hub.currentGovernance()).toEqual(governance);
  expect(hub.resolveProjectConfig(77)).toEqual(governance.projects.app);
});

it('submits byte-stable generic events and uses inbox creation time for retries', async () => {
  const submit = vi.fn(async (_key: string, _event: unknown) => ({ status: 'accepted' }));
  const sources = loadWebhookSources({ ALERT_TOKEN: 'sensitive', DETENT_WEBHOOK_SOURCES: JSON.stringify([
    { source: 'alerts', auth: { kind: 'bearer', tokenEnv: 'ALERT_TOKEN' } },
  ]) });
  const send = () => ingestGenericWebhook('alerts', Buffer.from('{"id":24}'), { authorization: 'Bearer sensitive' },
    sources, { inbox: { submit } as unknown as import('../../executor/relay/control-plane.ts').MysqlWebhookInbox,
      permissionDomain: 'ops' });
  await send();
  await send();
  expect(submit.mock.calls[0]).toStrictEqual(submit.mock.calls[1]);
  expect(submit.mock.calls[0][1]).not.toHaveProperty('envelope.receivedAt');
});

it('honors the configured schedule timezone and excludes the previous cursor boundary', () => {
  const slots = findDueSlots({ kind: 'schedule', id: 'weekday', enabled: true, cron: '0 8 * * 1-5',
    timezone: 'Asia/Shanghai', prompt: 'check', audience: 'internal' },
  new Date('2026-06-01T00:00:00Z'), new Date('2026-06-02T00:00:00Z'));
  expect(slots).toEqual(['2026-06-02T00:00:00.000Z']);
});
