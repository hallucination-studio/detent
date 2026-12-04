import { expect, it, vi } from 'vitest';
import { createDetentApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MySqlDetentRepository } from '../src/db/repository.js';
import * as mysql from '../src/db/mysql.js';
import { GitLabClient } from '../src/gitlab/client.js';
import { createWebhookApp, normalizeGitLabEvent } from '../src/gitlab/webhook.js';
import { SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import { InMemoryDetentRepository } from './memory-repository.js';
import { PromotionController } from '../src/orchestrator/promotion-controller.js';
import { matchPush, matchHubEvent, evaluateEventPolicy, loadHubEventPolicy } from '../src/router/event-policy.js';
import { InteractionGateway } from '../src/orchestrator/interaction-gateway.js';
import type { DecisionClient } from '../src/decision/jev-client.js';

const bot = { id: 99, username: 'detent', name: 'Detent' };
const event = normalizeGitLabEvent('e1', { object_kind: 'push', project: { id: 7, path_with_namespace: 'apps/site' },
  ref: 'refs/heads/fix/one', checkout_sha: 'abc', user_name: 'User', user_username: 'dev' });
const load = (rules: object[]) => loadHubEventPolicy({
  getRepositoryFile: async () => JSON.stringify({ version: 1, rules }),
}, 1, 'main');

it('loads only version 1 policies from the configured Hub ref', async () => {
  const getRepositoryFile = vi.fn<GitLabClient['getRepositoryFile']>().mockResolvedValue(null);
  expect(await loadHubEventPolicy({ getRepositoryFile }, 42, 'trunk')).toEqual({ present: false, rules: [] });
  expect(getRepositoryFile).toHaveBeenCalledWith(42, 'events.json', 'trunk');
  for (const file of ['{', '{"version":2,"rules":[]}', '{"version":1,"rules":[{"event":"*","action":"typo"}]}']) {
    getRepositoryFile.mockResolvedValue(file);
    expect(await loadHubEventPolicy({ getRepositoryFile }, 42, 'trunk')).toEqual({ present: true, rules: [] });
  }
});
it('uses the first matching rule including project, branch, action, status and ownership', async () => {
  const policy = await load([
    { event: 'push', branch: 'fix.one', action: 'ignore' },
    { event: ['push', 'release'], project: 'apps/*', branch: 'fix/*', action: 'notify' },
    { event: '*', action: 'run' },
  ]);
  expect(event).toMatchObject({ ref: 'fix/one', sha: 'abc', project: { id: 7 }, actor: { username: 'dev' } });
  expect((await evaluateEventPolicy(policy, event)).action).toBe('notify');
  expect((await evaluateEventPolicy(policy, { ...event, ref: 'fix.one' })).action).toBe('ignore');
  expect((await evaluateEventPolicy(policy, { ...event, ref: 'fixXone' })).action).toBe('run');
  const mr = normalizeGitLabEvent('mr', { object_kind: 'merge_request', project: { id: 7 },
    object_attributes: { iid: 8, action: 'open', state: 'opened', description: 'review @detent' }, assignees: [bot] });
  for (const ownership of ['assigned', 'mentioned']) {
    const owned = await load([{ event: '*', ownership, action: 'open', actionType: 'run', status: 'opened' }]);
    expect((await evaluateEventPolicy(owned, mr, { bot })).action).toBe('run');
    expect((await evaluateEventPolicy(owned, mr)).action).toBe('ignore');
    expect((await evaluateEventPolicy(owned, { ...mr, action: 'close' }, { bot })).action).toBe('ignore');
  }
});
it('matches any listed filter value and requires every specified field to match', async () => {
  const rule = { event: 'push', status: ['failed'], project: ['infra/*', '7'], branch: ['main', 'release/*'],
    action: ['open', 'update'], actionType: 'notify' };
  const policy = await load([rule]);
  const failed = { ...event, ref: 'main', status: 'failed', action: 'update' };
  for (const overrides of [{}, { ref: 'release/v1', action: 'open', project: { path: 'infra/web' } }])
    expect((await evaluateEventPolicy(policy, { ...failed, ...overrides })).action).toBe('notify');
  for (const overrides of [{ status: 'success' }, { ref: 'feature' }, { project: { id: 8 } }, { action: 'close' }])
    expect((await evaluateEventPolicy(policy, { ...failed, ...overrides })).action).toBe('ignore');
  for (const field of ['status', 'project', 'branch', 'action'])
    expect((await load([{ ...rule, [field]: [] }])).rules).toEqual([]);
});
it('limits semantic decisions to the configured choices and supplies only compact context', async () => {
  const policy = await load([{ event: '*', action: 'semantic', promptHint: 'assess impact',
    allowedActions: ['notify', 'ignore'], fallbackAction: 'ignore' }]);
  const decide = vi.fn<DecisionClient['decide']>();
  const decision = { provider: 'custom' as const, threshold: 0.9, decide };
  for (const choice of ['notify', 'run']) {
    decide.mockResolvedValue({ action: { type: 'choice', choice } });
    expect((await evaluateEventPolicy(policy, event, { decision })).action).toBe(choice === 'notify' ? 'notify' : 'ignore');
  }
  expect(decide).toHaveBeenCalledWith({ summary: event.summary, hint: 'assess impact' },
    { action: { type: 'choice', criteria: { notify: 'notify', ignore: 'ignore' } } });
  decide.mockRejectedValue(Error('unavailable'));
  expect((await evaluateEventPolicy(policy, event, { decision })).action).toBe('ignore');
  expect((await evaluateEventPolicy(await load([{ event: '*', action: 'semantic' }]), event)).action).toBe('notify');
});
it('delivers redacted resource, commit and Hub alerts before notifying observers', async () => {
  const config = loadConfig({ JEV_API_KEY: 'private-key' });
  const http = vi.fn(async () => Response.json({ iid: 1, id: 1 }));
  const gitlab = new GitLabClient(config, http);
  const hook = vi.fn();
  const gateway = new InteractionGateway(config, new InMemoryDetentRepository(), { onEvent: hook });
  const base = { eventId: '1', projectId: 7, category: 'alert' as const, spec: { title: 'private-key', body: '/close' } };
  for (const route of [{ target: 'resource', mrIid: 3 }, { target: 'resource', issueIid: 4 },
    { target: 'commit', sha: 'abc' }, { target: 'hub_issue', hubIssueLabel: 'alert' }] as const)
    await gateway.notify(gitlab, { ...base, ...route });
  expect(hook.mock.calls.map(([n]) => n.spec.title)).toEqual(Array(4).fill('***'));
  expect(http.mock.invocationCallOrder[3]).toBeLessThan(hook.mock.invocationCallOrder[3]);
  http.mockRejectedValueOnce(Error('network error'));
  await expect(gateway.notify(gitlab, { ...base, target: 'hub_issue' })).rejects.toThrow('network');
  expect(hook).toHaveBeenCalledTimes(4);
});
it.each(['partial', 'forbidden', 'network'] as const)('starts with %s Hub webhook coverage and reports a sanitized diagnostic', async mode => {
  const config = loadConfig({ WATCHDOG_INTERVAL_MS: '0', DETENT_PUBLIC_URL: 'https://detent.example',
    GITLAB_WEBHOOK_SECRET: 'private-hook-secret' });
  const schema = vi.spyOn(mysql, 'initMySqlSchema').mockResolvedValue();
  const identity = vi.spyOn(GitLabClient.prototype, 'initBotIdentity').mockResolvedValue();
  const coverage = vi.spyOn(GitLabClient.prototype, 'listProjectHooks');
  if (mode === 'partial') coverage.mockResolvedValue([
    { id: 1, url: 'https://detent.example/webhooks/gitlab', issues_events: true },
    { id: 2, url: 'https://other.example/webhooks/gitlab', tag_push_events: true },
  ]);
  else coverage.mockRejectedValue(Error(mode + ' private-hook-secret'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const app = createDetentApp(config, { runner: { run: vi.fn() } });
  try {
    await app.ready();
    expect(coverage).toHaveBeenCalledExactlyOnceWith(config.gitlabHubProjectId);
    expect(identity.mock.invocationCallOrder[0]).toBeLessThan(coverage.mock.invocationCallOrder[0]);
    if (mode === 'partial') {
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/tag_push_events.*bootstrap/));
      expect(warn.mock.lastCall?.[0]).not.toContain('issues_events');
    } else expect(error).toHaveBeenCalledWith(expect.stringContaining(mode + ' ***'));
  } finally {
    await app.close();
    for (const mock of [warn, error, schema, identity, coverage]) mock.mockRestore();
  }
});

it.each(['build','deleted push'])('acknowledges delayed policy reads, deduplicates deliveries and publishes queued notifications for %s', async scenario => {
  const watches = vi.spyOn(MySqlDetentRepository.prototype, 'listProjectPendingWatches').mockResolvedValue([]);
  const schema = vi.spyOn(mysql, 'initMySqlSchema').mockResolvedValue();
  const repo = new InMemoryDetentRepository();
  const receipts = [
    vi.spyOn(MySqlDetentRepository.prototype, 'receivePush').mockImplementation(event => repo.receivePush(event)),
    vi.spyOn(MySqlDetentRepository.prototype, 'claimPush').mockImplementation((id, until, previous) => repo.claimPush(id, until, previous)),
    vi.spyOn(MySqlDetentRepository.prototype, 'finishPush').mockImplementation((id, until) => repo.finishPush(id, until)),
  ];
  const kind = scenario === 'build' ? 'build' : 'push';
  const hook = vi.fn();
  const requests: string[] = [];
  let releasePolicy!: () => void;
  const policyReady = new Promise<void>(resolve => { releasePolicy = resolve; });
  vi.stubGlobal('fetch', async (url: string) => {
    requests.push(url);
    if (url.endsWith('/user')) return Response.json(bot);
    if (url.includes('/repository/files/')) {
      await policyReady;
      return Response.json({ content: Buffer.from(JSON.stringify({
        version: 1, rules: [{ event: kind, action: 'notify', notifyTarget: 'commit' }],
      })).toString('base64') });
    }
    return Response.json({});
  });
  const app = createDetentApp(loadConfig({ WATCHDOG_INTERVAL_MS: '0', GITLAB_WEBHOOK_SECRET: 'secret' }), { runner: { run: vi.fn() }, interaction: { onEvent: hook } });
  const post = (kind: string) => app.inject({ method: 'POST', url: '/webhooks/gitlab',
    headers: { 'x-gitlab-token': 'secret' }, payload: { object_kind: kind, project_id: 7, sha: 'abc', user: { id: 7, username: 'dev' },
      ...(kind === 'push' && { ref: 'refs/heads/old', checkout_sha: null, after: '0'.repeat(40) }) } });
  try {
    expect((await post('deployment')).statusCode).toBe(202);
    expect((await post(kind)).statusCode).toBe(202);
    expect((await post(kind)).statusCode).toBe(202);
    expect(hook).not.toHaveBeenCalled();
    releasePolicy();
    await app.close();
    expect(requests.filter(url => url.includes('/repository/files/'))).toHaveLength(2);
    expect(requests.at(-1)).toMatch(/projects\/7\/repository\/commits\/abc\/comments$/);
    expect(hook).toHaveBeenCalledOnce();
  } finally {
    for (const receipt of receipts) receipt.mockRestore();
    releasePolicy();
    await app.close();
    watches.mockRestore();
    schema.mockRestore();
    vi.unstubAllGlobals();
  }
});

it.each(['notify', 'run'])('stops a delayed push from publishing after another worker acquired its claim (%s)', async action => {
  vi.useFakeTimers({ toFake: ['Date'], now: 1000 });
  try {
    const repo = new InMemoryDetentRepository();
    const config = loadConfig({ LEASE_TTL_SECONDS: '60' });
    let started!: () => void, release!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    const policy = new Promise<void>(resolve => { release = resolve; });
    const writes: string[] = [];
    const gl = new GitLabClient(config, async (request, init) => {
      const path = new URL(String(request)).pathname;
      if (path.endsWith('/user')) return Response.json(bot);
      if (path.includes('/repository/files/')) {
        started();
        await policy;
        return Response.json({ content: Buffer.from(JSON.stringify({ version: 1, rules: [{ event: 'push', action }] })).toString('base64') });
      }
      if (init?.method === 'POST') writes.push(path);
      return Response.json({ iid: 1, title: 'work', access_level: 40 });
    });
    await gl.initBotIdentity();
    const runner = { run: async () => 'done' };
    const session = new SessionOrchestrator(config, repo, gl, runner);
    const controller = new PromotionController(config, repo, gl, runner, new InteractionGateway(config, repo));
    await repo.receivePush(event);
    const handle = matchPush(gl, config, event, controller).handle(session);
    await reading;
    vi.setSystemTime(62000);
    expect(await repo.claimPush(event.eventId, new Date(150000))).toBe(true);
    release();
    await expect(handle).rejects.toThrow(/租约/);
    expect(writes).toEqual([]);
    vi.setSystemTime(151000);
    expect((await repo.listDuePushes()).map(r => r.event.eventId)).toEqual([event.eventId]);
  } finally { vi.useRealTimers(); }
});

it.each([
  { project: { id: 7 }, rule: { action: 'run' } },
  { project: {}, rule: { action: 'semantic', fallbackAction: 'run' } },
])('ignores a human run without project permission', async ({ project, rule }) => {
  const config = loadConfig({});
  const gitlab = new GitLabClient(config);
  vi.spyOn(gitlab, 'getRepositoryFile').mockResolvedValue(JSON.stringify({ version: 1, rules: [{ event: '*', ...rule }] }));
  const permission = vi.spyOn(gitlab, 'hasApprovalPermission').mockResolvedValue(false);
  const createIssue = vi.spyOn(gitlab, 'createIssue');
  const repo = new InMemoryDetentRepository();
  const session = vi.spyOn(repo, 'getOrCreateSession');
  const orchestrator = new SessionOrchestrator(config, repo, gitlab, { run: vi.fn() });
  const wake = vi.spyOn(orchestrator, 'wakeSession');
  await matchHubEvent(gitlab, config, { ...event, project, actor: { id: 12 } }).handle(orchestrator);
  expect(permission).toHaveBeenCalledWith(project.id ?? config.gitlabHubProjectId, 12);
  expect(createIssue).not.toHaveBeenCalled();
  expect(session).not.toHaveBeenCalled();
  expect(wake).not.toHaveBeenCalled();
});

it.each([
  [{}, 'main', false, 15],
  [{ targetBranch: ' staging ', fixMode: 'auto', debounceSeconds: 2 }, 'staging', true, 2],
] as const)('persists the matched promotion rule and its debounce window (%j)', async (fields, target, auto, seconds) => {
  const config = loadConfig({});
  const repo = new InMemoryDetentRepository();
  const gl = new GitLabClient(config, async (request, init) => {
    const path = new URL(String(request)).pathname;
    if (path.endsWith('/user')) return Response.json(bot);
    if (path.endsWith('/members/all/12')) return Response.json({ access_level: 30 });
    if (path.endsWith('/issues')) return Response.json(init?.method === 'POST' ? { iid: 9, title: 'batch' } : []);
    if (path.endsWith('/files/events.json')) return Response.json({ content: Buffer.from(JSON.stringify({ version: 1, rules: [
      { event: 'push', action: 'run', project: 'apps/site', branch: 'fix/*', hubIssueLabel: 'branch::promote', ...fields },
    ] })).toString('base64') });
    throw Error('Unexpected resource ' + path);
  });
  await gl.initBotIdentity();
  const runner = { run: async () => { throw Error('Unexpected model call during routing'); } };
  const promotion = new PromotionController(config, repo, gl, runner, new InteractionGateway(config, repo));
  const orchestrator = new SessionOrchestrator(config, repo, gl, runner);
  const start = Date.now();
  try {
    await matchHubEvent(gl, config, { ...event, actor: { id: 12 } }, undefined, promotion).handle(orchestrator);
    const batch = await repo.getSessionByIssue(1, 9);
    expect(batch?.promotionBatch).toMatchObject({ project: 7, source: 'fix/one', target, auto });
    expect(+batch!.promotionDueAt!).toBeGreaterThanOrEqual(start + seconds * 1000);
    expect(+batch!.promotionDueAt!).toBeLessThanOrEqual(Date.now() + seconds * 1000);
  } finally { await promotion.drain(); }
});

it('creates a Hub Issue for a run action and enters the normal Issue turn path', async () => {
  const config = loadConfig({});
  const gitlab = new GitLabClient(config, async (url, init) => {
    if (String(url).endsWith('/user')) return Response.json(bot);
    if (String(url).includes('/repository/files/')) return Response.json({ content: Buffer.from(JSON.stringify({
      version: 1, rules: [{ event: 'push', action: 'run', hubIssueLabel: 'review' }],
    })).toString('base64') });
    if (String(url).endsWith('/projects/7/members/all/12')) return Response.json({ access_level: 30 });
    if (String(url).endsWith('/issues')) {
      expect(JSON.parse(String(init?.body))).toMatchObject({
        labels: 'review', description: event.summary + '\nGitLab 来源项目：apps/site (project: 7)', assignee_ids: [bot.id],
      });
      return Response.json({ iid: 17, title: 'Review' });
    }
    return Response.json({ id: 1 });
  });
  await gitlab.initBotIdentity();
  const repo = new InMemoryDetentRepository();
  const profile = vi.fn(() => ({ blockedMessage: 'select a workflow' }));
  const orchestrator = new SessionOrchestrator(config, repo, gitlab, { run: vi.fn() }, { resolveTurnProfile: profile });
  const match = matchHubEvent(gitlab, config, { ...event, actor: { id: 12 } });
  await match.handle(orchestrator);
  expect(await repo.getSessionByIssue(1, 17)).toMatchObject({ permissionMode: 'default', status: 'IDLE' });
  expect(profile).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'turn', session: expect.objectContaining({ hubIssueIid: 17 }) }));
});

it('coalesces push deliveries durably, caps a burst, and recovers pending work after drain', async () => {
  const config = loadConfig({ GITLAB_WEBHOOK_SECRET: 'hook' });
  let issues = 0;
  const gitlab = new GitLabClient(config, async url => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/user')) return Response.json(bot);
    if (path.includes('/repository/files/')) return Response.json({ content: Buffer.from(JSON.stringify({
      version: 1, rules: [{ event: 'push', action: 'run', reuseActiveIssue: true, debounceSeconds: 10, hubIssueLabel: 'review' }],
    })).toString('base64') });
    if (path.endsWith('/projects/7/members/all/12')) return Response.json({ access_level: 30 });
    if (path.endsWith('/issues')) return Response.json({ iid: ++issues, title: 'Review' });
    return Response.json({ id: 1 });
  });
  await gitlab.initBotIdentity();
  const repo = new InMemoryDetentRepository();
  const runs: number[] = [];
  const worker = new SessionOrchestrator(config, repo, gitlab, { run: vi.fn() }, {
    resolveTurnProfile: ({ session }) => { runs.push(session.hubIssueIid); return { blockedMessage: 'Requires human review' }; },
  });
  const app = createWebhookApp<ReturnType<typeof matchHubEvent>>(config, gitlab, async (_id, item) => {
    if ('handle' in item) await item.handle(worker);
  }, undefined, event => matchHubEvent(gitlab, config, event));
  await app.ready();
  const push = (sha: string, extra: object = {}) => app.inject({ method: 'POST', url: '/webhooks/gitlab',
    headers: { 'x-gitlab-token': 'hook' }, payload: { object_kind: 'push', project_id: 7, ref: 'refs/heads/main',
      user_id: 12, checkout_sha: sha, after: sha, ...extra } });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  try {
    await push('0'.repeat(40), { checkout_sha: null });
    await push('missing-ref', { ref: '' });
    await push('bot-commit', { user_id: bot.id });
    expect(issues).toBe(0);
    await Promise.all([push('one'), push('two')]);
    const [first] = await repo.listSessionsWithPendingInbox();
    expect(first).toMatchObject({ hubIssueIid: 1, sourceKey: 'push:7:main:review' });
    for (const sha of ['three', 'four', 'five']) {
      await vi.advanceTimersByTimeAsync(9000);
      await push(sha);
    }
    await worker.wakeSession(first, 'inbox'); // A local watchdog scan during the debounce window.
    await vi.advanceTimersByTimeAsync(2999);
    expect(runs).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await worker.drain();
    expect(runs).toEqual([1]);
    expect(await repo.listSessionsWithPendingInbox()).toEqual([]);

    await repo.updateSessionState(first.id, { status: 'DONE' });
    await push('six');
    await push('six');
    await push('seven');
    await push('eight', { ref: 'refs/heads/other' });
    await worker.drain();
    await vi.advanceTimersByTimeAsync(30000);
    expect(runs).toEqual([1]);
    expect(issues).toBe(3);
    const next = (await repo.findActiveIssueBySourceKey('push:7:main:review'))!;
    expect((await repo.drainSessionInbox(next.id)).map(row => row.content)).toEqual([
      'push · 7 · main · six\nGitLab 来源项目： (project: 7)',
      'push · 7 · main · seven\nGitLab 来源项目： (project: 7)',
    ]);
    const other = (await repo.findActiveIssueBySourceKey('push:7:other:review'))!;
    await worker.wakeSession(other, 'inbox');
    expect(runs).toEqual([1, 3]);
    await push('nine');
    await vi.advanceTimersByTimeAsync(5000);
    await push('ten');
    await vi.advanceTimersByTimeAsync(9999);
    expect(runs).toEqual([1, 3]);
    await vi.advanceTimersByTimeAsync(1);
    await worker.drain();
    expect(runs).toEqual([1, 3, 2]);
  } finally {
    await worker.drain();
    vi.useRealTimers();
    await app.close();
  }
});
