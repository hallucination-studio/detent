import { expect, it, vi } from 'vitest';
import { NotifyHub } from '@detent/notify';
import { createDetentApp, defineExtensionTool, encodeRolloutSourceKey, GitLabClient, loadConfig, SessionOrchestrator, sourceHash, type DetentExtensions } from '@detent/core';
import { InMemoryDetentRepository } from '../../core/tests/memory-repository.js';
import { hubUsers } from './delivery-fixture.js';
import { createDeliveryApp, HttpJumpServerClient, loadDeliveryConfig, type JumpServerClient } from '../src/index.js';

// Exercise real app composition and HTTP routing with only the external I/O replaced.
const { pool, createPool } = vi.hoisted(() => {
  const pool = { on: vi.fn(), query: vi.fn().mockResolvedValue([[], []]), execute: vi.fn(), end: vi.fn() };
  return { pool, createPool: vi.fn(() => pool) };
});
vi.mock('@detent/core', async original => {
  const core = await original<typeof import('@detent/core')>();
  return { ...core, createDetentApp: vi.fn(core.createDetentApp) };
});
vi.mock('../../core/src/db/mysql.js', async original => ({
  ...await original<typeof import('../../core/src/db/mysql.js')>(), initMySqlSchema: async () => {},
}));
vi.mock('../../core/src/db/repository.js', async original => ({
  ...await original<typeof import('../../core/src/db/repository.js')>(), MySqlDetentRepository: class { constructor() { return new InMemoryDetentRepository(); } },
}));
vi.mock('mysql2/promise', () => ({ default: { createPool } }));

it('dispatches an authenticated extension event with access to the core orchestrator', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('/repository/files/')
    ? new Response(null, { status: 404 }) : Response.json({ id: 99, username: 'bot' })));
  const handle = vi.fn(async () => {});
  const matchWebhookEvent = vi.fn<NonNullable<DetentExtensions['webhook']>['match']>(
    event => event.object_kind === 'sample' ? 'sample' : null,
  );
  const onInitSchema = vi.fn<NonNullable<DetentExtensions['onInitSchema']>>(async sharedPool => {
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('CREATE TABLE IF NOT EXISTS delivery_executions'));
    await sharedPool.query('CREATE TABLE IF NOT EXISTS sample (id INT)');
  });
  const app = createDeliveryApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'test' }), {
    deliveryConfig: loadDeliveryConfig({}), webhook: { match: matchWebhookEvent, handle }, onInitSchema,
  });
  const post = (payload: object, token = 'test') => app.inject({
    method: 'POST', url: '/webhooks/gitlab', headers: { 'x-gitlab-token': token }, payload,
  });
  const event = { object_kind: 'sample', user: { id: 7, username: 'dev' }, project: { id: 2 }, value: 42 };
  try {
    expect((await post(event, 'wrong')).statusCode).toBe(401);
    expect((await post({ ...event, user: { id: 99 } })).json()).toEqual({ ignored: true });
    expect((await post({ ...event, user: { id: 'invalid' } })).statusCode).toBe(400);
    expect(matchWebhookEvent).not.toHaveBeenCalled();
    expect((await post(event)).statusCode).toBe(202);
    await vi.waitFor(() => expect(handle).toHaveBeenCalledExactlyOnceWith('sample', expect.objectContaining({ value: 42 }), expect.any(SessionOrchestrator), expect.any(AbortSignal)));
    expect((await post({ ...event, object_kind: 'unhandled' })).statusCode).toBe(202);
    const merge = { ...event, object_kind: 'merge_request', object_attributes: { action: 'merge', state: 'merged', iid: 8 } };
    expect((await post(merge)).statusCode).toBe(202);
    await vi.waitFor(() => expect(matchWebhookEvent).toHaveBeenCalledWith(merge));
  } finally {
    await app.close();
    vi.unstubAllGlobals();
  }
  expect(handle).toHaveBeenCalledExactlyOnceWith('sample', expect.objectContaining({ value: 42 }), expect.any(SessionOrchestrator), expect.any(AbortSignal));
  expect(onInitSchema).toHaveBeenCalledExactlyOnceWith(pool);
  expect(createPool).toHaveBeenCalledOnce();
  expect(pool.end).toHaveBeenCalledOnce();
});

it('starts the default NotifyHub and initializes its delivery table without channel configuration', async () => {
  vi.stubEnv('DINGTALK_CLIENT_ID', undefined);
  const identity = vi.spyOn(GitLabClient.prototype, 'initBotIdentity').mockResolvedValue();
  const read = vi.spyOn(GitLabClient.prototype, 'getRepositoryFile').mockResolvedValue(null);
  pool.query.mockClear();
  const config = loadConfig({ GITLAB_WEBHOOK_SECRET: 'test' });
  const app = createDeliveryApp(config);
  try {
    await app.ready();
    expect(vi.mocked(createDetentApp).mock.lastCall![1]?.interaction).toBeInstanceOf(NotifyHub);
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('CREATE TABLE IF NOT EXISTS notify_deliveries'));
    expect(read).toHaveBeenCalledWith(config.gitlabHubProjectId, 'notify.json', config.gitlabHubDefaultBranch);
  } finally {
    await app.close();
    identity.mockRestore();
    read.mockRestore();
    vi.unstubAllEnvs();
  }
});

it.each(['injected', 'http', 'disabled'] as const)('assembles %s tools alongside caller extensions', async mode => {
  const config = loadConfig({ GITLAB_WEBHOOK_SECRET: 'test', DETENT_PUBLIC_URL: 'https://hub.example' });
  const deliveryConfig = loadDeliveryConfig(mode === 'http' ? { JUMPSERVER_BASE_URL: 'https://jms.test' } : {});
  const client: JumpServerClient = {
    listAssets: vi.fn(), runShell: vi.fn(), runAnsibleJob: vi.fn(), getJobResult: vi.fn(),
  };
  const custom = defineExtensionTool({ name: 'custom', description: 'test', policy: 'readonly', schema: {}, execute: vi.fn() });
  const tools = [custom];
  const customPack = { name: 'deploy', enabled: true, tools: [] };
  const app = createDeliveryApp(config, { deliveryConfig, jumpserverClient: mode === 'injected' ? client : undefined,
    tools, capabilities: [customPack] });
  try {
    const extensions = vi.mocked(createDetentApp).mock.lastCall![1]!;
    expect(extensions.tools).toBe(tools);
    const [release, jumpserver, deploy] = extensions.capabilities!;
    expect(deploy).toBe(customPack);
    expect(release).toMatchObject({ name: 'gitlab-release', enabled: true });
    expect(release.tools.map(tool => tool.name)).toEqual(['detent_list_tags', 'detent_create_release', 'detent_trigger_pipeline']);
    expect(jumpserver).toMatchObject({ name: 'jumpserver', enabled: mode !== 'disabled', setupHint: expect.stringContaining('jumpserver.base_url') });
    expect(jumpserver.tools.map(tool => tool.name)).toEqual(mode === 'disabled' ? [] :
      ['jms_list_nodes', 'jms_list_assets', 'jms_exec', 'jms_job', 'jms_job_status']);
  } finally {
    await app.close();
  }
});

it.each(['false', ' 0 '])('disables release tools with %s and lets a caller replace a named pack', async value => {
  const replacement = { name: ' JumpServer ', enabled: true, tools: [] };
  const app = createDeliveryApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'test' }), {
    deliveryConfig: loadDeliveryConfig({ DELIVERY_ENABLE_RELEASE_TOOLS: value }), capabilities: [replacement],
  });
  try {
    const { capabilities } = vi.mocked(createDetentApp).mock.lastCall![1]!;
    expect(capabilities).toEqual([
      { name: 'gitlab-release', enabled: false, tools: [], setupHint: expect.stringContaining('DELIVERY_ENABLE_RELEASE_TOOLS=false') },
      replacement,
    ]);
  } finally {
    await app.close();
  }
});

it.each(['default', 'audit tracker', 'tracker only'] as const)('composes /status with the %s', async mode => {
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 88, 'check');
  const record = {
    id: 'id', sessionId: session.id, agentProfile: 'env-ops', mrId: 'mr', approvalId: 'approval',
    jumpserverJobId: 'job', jumpserverJobUrl: 'https://jms.test/job', commitSha: 'abcde123', playbookPath: 'deploy/run.yml',
    targetAssets: ['web01'], status: 'RUNNING' as const, outputSummary: null, finishedAt: null, createdAt: new Date(),
  };
  const listSessionExecutions = vi.fn(async () => [record]);
  const renderStatusExtra = vi.fn(async () => 'Caller section');
  const tracker = { recordExecution: vi.fn(), hasSessionJob: vi.fn() };
  const injected = mode === 'audit tracker' ? { ...tracker, listSessionExecutions } : tracker;
  const executionTracker = mode === 'default' ? undefined : injected;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => url.includes('/repository/files/')
    ? new Response(null, { status: 404 }) : Response.json({ id: 99, username: 'bot' })));
  const app = createDeliveryApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'test' }), { executionTracker, renderStatusExtra });
  const extensions = vi.mocked(createDetentApp).mock.lastCall![1]!;
  pool.query.mockClear();
  pool.execute.mockClear().mockResolvedValue([[record]]);
  try {
    await app.ready();
    const status = await extensions.renderStatusExtra!(session);
    expect(renderStatusExtra).toHaveBeenCalledExactlyOnceWith(session);
    if (mode === 'tracker only') expect(status).toBe('Caller section');
    else expect(status).toMatch(/### 交付执行记录[\s\S]*job[\s\S]*\n\nCaller section$/);
    if (mode === 'audit tracker') expect(listSessionExecutions).toHaveBeenCalledExactlyOnceWith(session.id);
    if (mode === 'default') expect(pool.execute).toHaveBeenCalledWith(expect.stringContaining('delivery_executions'), [session.id]);
    else {
      expect(pool.query).not.toHaveBeenCalledWith(expect.stringContaining('delivery_executions'));
      expect(pool.execute).not.toHaveBeenCalled();
    }
  } finally {
    await app.close();
    vi.unstubAllGlobals();
  }
});

it('uses the injected release client and enforces production permissions on caller-selected profiles', async () => {
  const gitlabClient = {
    getMergeRequest: vi.fn(), getProject: vi.fn().mockResolvedValue({ id: 7 }), listTags: vi.fn().mockResolvedValue([]), getCommit: vi.fn(),
    createPipeline: vi.fn(), getPipeline: vi.fn(), listPipelines: vi.fn(), getPipelineJobs: vi.fn(),
    getTag: vi.fn(), listPipelinesBySha: vi.fn(), createTag: vi.fn(), createRelease: vi.fn(),
  };
  const name = 'detent_create_release';
  const profile = { readonly: false, enabledExtensionTools: [name], canApprove: vi.fn(async () => true) };
  const app = createDeliveryApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'test' }), {
    deliveryConfig: loadDeliveryConfig({}), gitlabClient, resolveTurnProfile: () => profile,
  });
  try {
    const extensions = vi.mocked(createDetentApp).mock.lastCall![1]!;
    const repo = new InMemoryDetentRepository();
    const session = await repo.getOrCreateSession(1, 88, 'release');
    const tagTool = extensions.capabilities!.find(pack => pack.name === 'gitlab-release')!.tools.find(tool => tool.name === 'detent_list_tags')!;
    await tagTool.execute({ project: 'apps/web' }, { session, repo, workspaceRoot: '.', permissionMode: 'plan' });
    expect(gitlabClient.listTags).toHaveBeenCalledWith(7, undefined);

    const gitlab = { getRepositoryFile: async () => JSON.stringify(hubUsers), getIssue: vi.fn(), hasApprovalPermission: vi.fn(async () => true) };
    const current = await extensions.resolveTurnProfile!({ session, repo, gitlab });
    const params = { projectId: 1, userId: 7, username: 'dev', approvalType: 'TOOL_USE' as const, toolName: name };
    expect(await current.canApprove!(params)).toBe(false);
    expect(await current.canApprove!({ ...params, username: 'sre' })).toBe(true);
    profile.canApprove.mockResolvedValue(false);
    expect(await current.canApprove!({ ...params, username: 'sre' })).toBe(false);
  } finally {
    await app.close();
  }
});

it('requires the latest execution to succeed and preserves the caller’s close guard', async () => {
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'verify');
  const listSessionExecutions = vi.fn().mockResolvedValue([]);
  const canCloseIssue = vi.fn().mockResolvedValue({ ok: true });
  const app = createDeliveryApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'test' }), {
    executionTracker: { recordExecution: vi.fn(), hasSessionJob: vi.fn(), listSessionExecutions },
    resolveTurnProfile: () => ({ closePolicy: 'auto', canCloseIssue }),
  });
  try {
    const extensions = vi.mocked(createDetentApp).mock.lastCall![1]!;
    const profile = await extensions.resolveTurnProfile!({
      session, repo, gitlab: { getIssue: vi.fn(), hasApprovalPermission: vi.fn() },
    });
    const check = () => profile.canCloseIssue!({ session, repo });
    expect(await check()).toEqual({ ok: true });
    for (const status of ['PENDING', 'RUNNING', 'FAILED']) {
      listSessionExecutions.mockResolvedValue([{ status: 'SUCCESS', targetAssets: ['host'], playbookPath: 'deploy.yml' }, { status, targetAssets: ['host'], playbookPath: 'deploy.yml' }]);
      expect(await check()).toMatchObject({ ok: false, reason: expect.stringContaining(status) });
    }
    listSessionExecutions.mockResolvedValue([{ status: 'FAILED', targetAssets: ['host'], playbookPath: 'deploy.yml' }, { status: 'SUCCESS', targetAssets: ['host'], playbookPath: 'deploy.yml' }]);
    expect(await check()).toEqual({ ok: true });
    expect(listSessionExecutions).toHaveBeenLastCalledWith(session.id);
    canCloseIssue.mockResolvedValue({ ok: false, reason: 'verification incomplete' });
    expect(await check()).toEqual({ ok: false, reason: 'verification incomplete' });
  } finally {
    await app.close();
  }
});

it('requires a successful deployment and matching inspection before closing a rollout', async () => {
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'Deploy');
  const sha = 'a'.repeat(40), configSha = 'b'.repeat(40);
  session.sourceKey = encodeRolloutSourceKey({ project: 2, root: session.id, sha, tagHash: sourceHash('v1'), environment: 'pre' });
  const mr = await repo.upsertMergeRequest({ sessionId: session.id, targetProjectId: 3, targetProjectPath: 'org/config',
    mrIid: 4, mrTitle: 'Deploy', mrWebUrl: '', worktreeId: null, sourceBranch: 'feature', targetBranch: 'main',
    mrState: 'merged', mergeCommitSha: configSha, latestPipelineId: null, latestPipelineStatus: null });
  const card = await repo.createApprovalRequest(session.id, 'TOOL_USE', 'jms_job', { environment: 'pre',
    release: { project: 2, commit_sha: sha, tag: 'v1' }, target_project_id: 3, mr_iid: 4, commit_sha: configSha });
  await repo.decideFixtureApproval(card, 'APPROVED', 'sre');
  const finishedAt = new Date();
  const deployment = { status: 'SUCCESS', approvalId: card.id, mrId: mr.id, commitSha: configSha, targetAssets: ['a', 'b'], finishedAt };
  const listSessionExecutions = vi.fn().mockResolvedValue([{ ...deployment, finishedAt: null }]);
  const hasDeploymentInspection = vi.fn().mockResolvedValue(false);
  const app = createDeliveryApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'test' }), {
    executionTracker: { recordExecution: vi.fn(), hasSessionJob: vi.fn(), listSessionExecutions, hasDeploymentInspection },
    resolveTurnProfile: () => ({ closePolicy: 'auto' }),
  });
  try {
    const extensions = vi.mocked(createDetentApp).mock.lastCall![1]!;
    const profile = await extensions.resolveTurnProfile!({ session, repo, gitlab: { getIssue: vi.fn(), hasApprovalPermission: vi.fn() } });
    const check = () => profile.canCloseIssue!({ session, repo });
    const denied = { ok: false, reason: expect.stringContaining('部署后只读巡检') };
    expect(await check()).toEqual(denied);
    expect(hasDeploymentInspection).not.toHaveBeenCalled();
    listSessionExecutions.mockResolvedValue([deployment]);
    expect(await check()).toEqual(denied);
    expect(hasDeploymentInspection).toHaveBeenCalledWith(session.id, 'pre', finishedAt, deployment.targetAssets);
    hasDeploymentInspection.mockResolvedValue(true);
    expect(await check()).toEqual({ ok: true });
  } finally {
    await app.close();
  }
});

it('enforces the live MCP pack production tier for an Agent with standard SOP approvals', async () => {
  vi.spyOn(GitLabClient.prototype, 'initBotIdentity').mockResolvedValue();
  vi.spyOn(GitLabClient.prototype, 'getIssue').mockResolvedValue({
    id: 88, iid: 42, title: 'Mirror container image', description: null, labels: ['role::image-sync'], state: 'opened',
  });
  vi.spyOn(GitLabClient.prototype, 'getRepositoryFile').mockImplementation(async (_p, file) => file === '.claude/agents/image-sync.md'
    ? '---\nname: image-sync\ntools: []\nextension_tools: [harbor-sync__mirror, harbor-sync__inspect]\n---\nMirror images.' : null);
  const permission = vi.spyOn(GitLabClient.prototype, 'hasApprovalPermission')
    .mockImplementation(async (_project, access, minimum = 30) => access >= minimum);
  let capture!: (orchestrator: SessionOrchestrator) => void;
  const orchestratorReady = new Promise<SessionOrchestrator>(resolve => { capture = resolve; });
  const app = createDeliveryApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'hook' }), {
    deliveryConfig: loadDeliveryConfig({}),
    mcpCapabilities: [{
      name: 'harbor-sync', approverTier: 'prod', toolPolicies: { inspect: 'readonly' },
      transport: { type: 'streamable-http', url: 'https://harbor.test/mcp' },
    }],
    webhook: { match: () => 'bridge', async handle(_route, _event, orchestrator) { capture(orchestrator); } },
  });
  try {
    await app.ready();
    expect((await app.inject({
      method: 'POST', url: '/webhooks/gitlab', headers: { 'x-gitlab-token': 'hook' }, payload: { object_kind: 'bridge' },
    })).statusCode).toBe(202);
    const orchestrator = await orchestratorReady;
    const repo = new InMemoryDetentRepository();
    const created = await repo.getOrCreateSession(1, 42, 'Mirror image');
    await repo.updateSessionState(created.id, { status: 'WAITING_TOOL' });
    const session = (await repo.getSession(created.id))!;
    let pending = await repo.createApprovalRequest(session.id, 'TOOL_USE', 'harbor-sync__mirror', {});
    vi.spyOn(orchestrator.repo, 'getSessionByIssue').mockImplementation((p, i) => repo.getSessionByIssue(p, i));
    vi.spyOn(orchestrator.repo, 'getSession').mockImplementation(id => repo.getSession(id));
    vi.spyOn(orchestrator.repo, 'acquireSessionLease').mockImplementation(repo.acquireSessionLease.bind(repo));
    vi.spyOn(orchestrator.repo, 'releaseSessionLease').mockImplementation(repo.releaseSessionLease.bind(repo));
    vi.spyOn(orchestrator.repo, 'getLatestPendingApproval').mockImplementation(async () => pending);
    const resolve = vi.spyOn(orchestrator.repo, 'resolveApprovalRequest').mockResolvedValue(false);
    const approve = (userId: number) => orchestrator.handleUserIntent(1, 42, { type: 'APPROVE', userId, username: 'user' + userId });

    const notice = vi.spyOn(GitLabClient.prototype, 'createIssueNote').mockResolvedValue({ id: 1 });
    vi.spyOn(GitLabClient.prototype, 'getProject').mockResolvedValue({
      id: 1, path_with_namespace: 'ops/hub', http_url_to_repo: '', default_branch: 'main',
    });
    vi.spyOn(GitLabClient.prototype, 'listProjectApprovers').mockResolvedValue(['user40']);
    await approve(30);
    expect(permission.mock.calls).toEqual([[1, 30, 40], [1, 30]]);
    expect(notice).toHaveBeenCalledExactlyOnceWith(1, 42,
      '> 🔒 @user30 无权审批该操作：需要 Hub 仓库 `ops/hub`（或其父群组）的 Maintainer（40）及以上成员审批。请 @user40 在审批卡上点 👍 放行。');
    expect(resolve).not.toHaveBeenCalled();
    await approve(40);
    expect(permission).toHaveBeenLastCalledWith(1, 40, 40);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(pending.id, 'APPROVED', 'user40', undefined, expect.objectContaining({ userId: 40 }));

    // A readonly-policy tool in the pack still receives production approval checks.
    pending = await repo.createApprovalRequest(session.id, 'TOOL_USE', 'harbor-sync__inspect', {});
    await approve(40);
    expect(resolve).toHaveBeenLastCalledWith(pending.id, 'APPROVED', 'user40', undefined, expect.objectContaining({ userId: 40 }));
    resolve.mockClear();
    permission.mockClear();
    await repo.updateSessionState(session.id, { status: 'WAITING_PLAN' });
    pending = await repo.createApprovalRequest(session.id, 'PLAN', 'Plan', {});
    await approve(30);
    expect(permission).toHaveBeenLastCalledWith(1, 30);
    expect(resolve).toHaveBeenCalledExactlyOnceWith(pending.id, 'APPROVED', 'user30', undefined, expect.objectContaining({ userId: 30 }));
  } finally {
    await app.close();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

it('rebuilds single-key capability packs from successive Hub revisions', async () => {
  const config = loadConfig({ GITLAB_WEBHOOK_SECRET: 'test', DETENT_SECRET_JMS_AK_ID: 'access-id', DETENT_SECRET_JMS_AK_SECRET: 'access-secret' });
  const settings = loadDeliveryConfig({});
  const app = createDeliveryApp(config, { deliveryConfig: settings });
  try {
    const resolver = vi.mocked(createDetentApp).mock.lastCall![1]!.resolveCapabilities!;
    let usersFile = JSON.stringify(hubUsers);
    const ctx = { gitlab: { getRepositoryFile: async () => usersFile }, hubProjectId: 1, hubDefaultBranch: 'main', config };
    const entry = { type: 'jumpserver', base_url: '', auth: { access_key_id: '$secret:JMS_AK_ID', access_key_secret: '$secret:JMS_AK_SECRET' } };
    const resolve = (entries: Parameters<typeof resolver>[0]['document']['entries']) =>
      resolver({ ...ctx, document: { present: true, invalid: false, entries } });
    expect((await resolve({ jumpserver: entry }))[0]).toMatchObject({ enabled: false, setupHint: expect.stringContaining('jumpserver.base_url') });
    entry.base_url = 'https://jms.test';
    expect((await resolve({ jumpserver: entry }))[0]).toMatchObject({ enabled: true, tools: expect.arrayContaining([expect.objectContaining({ name: 'jms_exec' })]) });
    expect((await resolve({ jumpserver: { ...entry, auth: { token: '$secret:MISSING' } } }))[0].setupHint).toBe('服务端缺少密钥 DETENT_SECRET_MISSING');
    for (const override of [{ enabled: false }, { base_url: 'https://user:pass@jms.test' }, { block_failed_pipeline: 'false' },
      { environments: { pre: { match: [] } } }, { environments: { pre: { match: [' '] } } },
      { environments: { pre: { match: ['/DEFAULT/pre'], approver_tier: 'owner' } } }])
      expect((await resolve({ jumpserver: { ...entry, ...override } }))[0]).toMatchObject({ enabled: false, tools: [] });
    const owned = { ...entry, environments: { prod: { match: ['web'], owner: 'group:team' } } };
    expect((await resolve({ ops: owned }))[0]).toMatchObject({ enabled: true, environments: { prod: { owners: ['dev'] } } });
    usersFile = '{}';
    expect((await resolve({ ops: owned }))[0]).toMatchObject({ enabled: false, tools: [], setupHint: expect.stringContaining('users.json') });
    const release = { type: 'gitlab-release' };
    expect((await resolve({ release }))[0]).toMatchObject({ name: 'release', enabled: true, approverTier: 'prod' });
    expect((await resolve({ release: { ...release, approver_tier: 'standard' } }))[0]).toMatchObject({ enabled: true, approverTier: 'standard' });
    expect((await resolve({ release: { ...release, approver_tier: 'owner' } }))[0]).toMatchObject({ enabled: false, tools: [], setupHint: expect.stringContaining('approver_tier') });
    expect((await resolve({ release: { ...release, enabled: false } }))[0]).toMatchObject({ enabled: false, tools: [] });
  } finally { await app.close(); }
});

it('reuses the HTTP client until its Hub credentials rotate', async () => {
  const config = loadConfig({ GITLAB_WEBHOOK_SECRET: 'test', DETENT_SECRET_TOKEN: 'first' });
  const app = createDeliveryApp(config, { deliveryConfig: loadDeliveryConfig({}) });
  const assets = vi.spyOn(HttpJumpServerClient.prototype, 'listAssets').mockResolvedValue([]);
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 7, 'lookup');
  try {
    const resolver = vi.mocked(createDetentApp).mock.lastCall![1]!.resolveCapabilities!;
    const ops = { type: 'jumpserver', base_url: 'https://jms.test', auth: { token: '$secret:TOKEN' } };
    async function currentClient() {
      const [pack] = await resolver({ config, gitlab: {}, hubProjectId: 1, hubDefaultBranch: 'main',
        document: { present: true, invalid: false, entries: { ops } } });
      await pack.tools.find(t => t.name === 'jms_list_assets')!.execute({}, { session, repo, workspaceRoot: '', permissionMode: 'plan' });
      return assets.mock.contexts.at(-1);
    }
    const first = await currentClient();
    expect(await currentClient()).toBe(first);
    config.secrets.TOKEN = 'rotated';
    expect(await currentClient()).not.toBe(first);
  } finally { assets.mockRestore(); await app.close(); }
});

it.each(['live Hub', 'static client', 'on-demand status'])('delivers one redacted callback through the %s and drains the poller on close', async mode => {
  pool.query.mockResolvedValue([[], []]);
  const config = loadConfig({ GITLAB_WEBHOOK_SECRET: 'hook-secret', DETENT_SECRET_JMS: 'hub-token' });
  const row = {
    id: 'id', sessionId: 'session', mrId: 'mr', approvalId: 'approval', agentProfile: 'env-change',
    jumpserverJobId: 'job-123', jumpserverJobUrl: 'https://jms.test/ui/#/workbench/ops/executions/job-123', commitSha: 'abcde123',
    playbookPath: 'deploy/run.yml', targetAssets: ['web'], status: 'RUNNING' as const, outputSummary: null, createdAt: new Date(), finishedAt: null,
  };
  let pending = true;
  const tracker = {
    recordExecution: vi.fn(), hasSessionJob: vi.fn(async () => true), listSessionExecutions: vi.fn(async () => [row]),
    listPendingExecutions: vi.fn(async () => pending ? [row] : []),
    acknowledgeCallback: vi.fn(async () => {}),
    completeExecution: vi.fn(async () => { const won = pending; pending = false; return won; }),
  };
  const client = { listAssets: vi.fn(), runShell: vi.fn(), runAnsibleJob: vi.fn(), getJobResult: vi.fn(async () => ({
    jobId: row.jumpserverJobId, jobUrl: row.jumpserverJobUrl, status: 'SUCCESS' as const, outputSummary: 'ready hub-token hook-secret',
  })) };
  const file = vi.spyOn(GitLabClient.prototype, 'getRepositoryFile').mockImplementation(async (_, path) => path === 'users.json'
    ? JSON.stringify(hubUsers) : mode === 'live Hub' ? JSON.stringify({
    ops: { type: 'jumpserver', base_url: 'https://jms.test', auth: { token: '$secret:JMS' },
      environments: { prod: { match: ['web'], owner: 'user:ops' } } },
  }) : null);
  vi.spyOn(GitLabClient.prototype, 'initBotIdentity').mockResolvedValue();
  const enqueue = vi.spyOn(InMemoryDetentRepository.prototype, 'enqueueSessionInbox');
  const wake = vi.spyOn(SessionOrchestrator.prototype, 'wakeQueuedIssue').mockResolvedValue();
  const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
    expect(String(url)).toMatch(/^https:\/\/jms\.test\/api\/v1\/ops\/job-execution\//);
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer hub-token');
    return Response.json(String(url).includes('task-detail') ? { status: 'success', summary: { status_text: 'ready hub-token hook-secret' } } : { result: { stdout: 'additional output' } });
  });
  vi.stubGlobal('fetch', fetch);
  const cleanup = vi.fn();
  const interaction = { onReady: vi.fn(), onEvent: vi.fn() };
  const app = createDeliveryApp(config, {
    executionTracker: tracker, jumpserverClient: mode === 'live Hub' ? undefined : client,
    deliveryConfig: loadDeliveryConfig({ DELIVERY_JOB_POLL_INTERVAL_MS: mode === 'on-demand status' ? '0' : '10' }),
    interaction, onReady: async ctx => {
      const session = await ctx.repo.getOrCreateSession(1, 42, 'Deploy');
      row.sessionId = session.id;
      return cleanup;
    },
  });
  try {
    await app.ready();
    expect(interaction.onReady).toHaveBeenCalledOnce();
    if (mode === 'on-demand status') {
      const packs = vi.mocked(createDetentApp).mock.lastCall![1]!.capabilities!;
      const status = packs.find(pack => pack.name === 'jumpserver')!.tools.find(tool => tool.name === 'jms_job_status')!;
      const repo = new InMemoryDetentRepository();
      const session = { ...await repo.getOrCreateSession(1, 2, 'check'), id: row.sessionId };
      for (let i = 0; i < 2; i++) await status.execute({ job_id: row.jumpserverJobId }, { session, repo, workspaceRoot: '.', permissionMode: 'plan' });
      expect(tracker.listPendingExecutions).not.toHaveBeenCalled();
    }
    await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());
    expect(tracker.acknowledgeCallback.mock.invocationCallOrder[0]).toBeLessThan(wake.mock.invocationCallOrder[0]);
    expect(enqueue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: row.sessionId, eventId: 'jms-job:job-123', senderUsername: 'jumpserver' }));
    const message = enqueue.mock.calls[0][0].content;
    for (const field of ['SUCCESS', row.jumpserverJobId, row.jumpserverJobUrl, row.playbookPath, row.commitSha, 'ready *** ***'])
      expect(message).toContain(field);
    expect(message).not.toMatch(/hub-token|hook-secret/);
    if (mode === 'live Hub') {
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls.some(([url]) => String(url).includes('task-detail'))).toBe(true);
    }
    else expect(fetch).not.toHaveBeenCalled();
    if (mode !== 'on-demand status') expect(file.mock.calls.map(([, path]) => path)).toEqual(['capabilities.json']);
  } finally {
    await app.close();
    expect(cleanup).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
