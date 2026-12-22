import { expect, it, vi } from 'vitest';
import { hubGovernanceSchema, MAX_SELF_REPAIR_ATTEMPTS, type GatewayService } from '../../executor/contracts.ts';
import { RelayStore, type CaseWatch } from '../../executor/relay/store.ts';
import type { MysqlClient } from '../../storage/src/index.ts';
import { automation, checkLiveWatch, extractFailedPipelineSummary, matchGitLabWakeups } from '../gitlab/automation.ts';
import type { PipelineEvent, PushEvent } from '../gitlab/events.ts';
import { UnattendedWakeLimiter } from '../engine.ts';
import { findDueSlots, startScheduler } from '../scheduler.ts';
import { ingestGenericWebhook, loadWebhookSources } from '../webhooks/generic.ts';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openChannelHub } from '../config.ts';
import { owner, scratch, using } from './fixtures.ts';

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
  const hooks = automation({ ...reader, currentGovernance: () => governance, permissionDomain: 'ops', relay,
    workBranchPrefixes: ['work/'] });
  await hooks.onPipelineEvent(pipeline);
  await hooks.onPipelineEvent(pipeline);
  for (let id = 2; id <= 4; id++) await hooks.onPipelineEvent({ ...pipeline, object_attributes: {
    ...pipeline.object_attributes, id, sha: String(id).repeat(40) } });
  expect(MAX_SELF_REPAIR_ATTEMPTS).toBe(3);
  expect([...messages.values()].map(w => w.kind)).toEqual(Array(3).fill('PIPELINE_FAILED'));
  expect(c!.status).toBe('BLOCKED');
  expect(JSON.parse(String(c!.budget_json)).repairCommits).toBe(3);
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
  expect((await checkLiveWatch({ ...http, expectedValue: 'down' }, { gateway })).terminal).toBe(false);
  expect((await checkLiveWatch(http)).terminal).toBe(false);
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
