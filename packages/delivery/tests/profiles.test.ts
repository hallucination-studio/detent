import { readFileSync } from 'node:fs';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  defineExtensionTool, encodeRolloutSourceKey, SessionOrchestrator, type DetentCapabilityPack, type TurnProfileResolver,
} from '@detent/core';
import type { TurnInput } from '../../core/src/agent/runner.js';
import { dispatchWebhook } from '../../core/src/gitlab/webhook.js';
import { InMemoryDetentRepository } from '../../core/tests/memory-repository.js';
import { createDeliveryTurnProfileResolver, createJumpServerTools, loadDeliveryConfig } from '../src/index.js';
import { deliveryFixture, developer, hub, hubUsers, issue, opened } from './delivery-fixture.js';
import { inspectionDecision } from './delivery-fixture.js';
import { createJumpServerCapability } from '../src/jumpserver/tools.js';

type ProfileContext = Parameters<TurnProfileResolver>[0];

function hubTree(files: Record<string, string>) {
  return {
    listRepositoryTree: vi.fn(async (_project: number, dir: string, _ref: string, recursive = false) => Object.keys(files)
      .filter(path => path.startsWith(dir + '/') && (recursive || !path.slice(dir.length + 1).includes('/')))
      .map(path => ({ id: path, name: path.split('/').at(-1)!, path, type: 'blob' as const }))),
    getRepositoryFile: vi.fn(async (_project: number, path: string) => files[path] ?? agentTemplates[path] ?? null),
  };
}

async function resolve(labels: string[], env = {}, capabilities?: DetentCapabilityPack[], files: Record<string, string> = {}) {
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, issue.iid, issue.title);
  const gitlab = {
    ...hubTree(files),
    getProject: vi.fn(async () => ({ id: 1, path_with_namespace: 'ops/hub', http_url_to_repo: '', default_branch: 'main' })),
    listProjectApprovers: vi.fn(async (): Promise<string[]> => []),
    getIssue: vi.fn(async () => ({ ...issue, labels })),
    hasApprovalPermission: vi.fn(async (_project: number, level: number, minimum = 30) => level >= minimum),
  } satisfies ProfileContext['gitlab'];
  const resolveProfile = createDeliveryTurnProfileResolver(loadDeliveryConfig(env), { hubDefaultBranch: 'stable', capabilities });
  const currentProfile = (context: Partial<ProfileContext> = {}) => resolveProfile({ session, repo, gitlab, ...context });
  const profile = await currentProfile();
  return { profile, gitlab, session, currentProfile };
}

it.each(['env-ops', 'env-rollout', 'code-delivery'])('routes an MR reply for %s through the session gate', async name => {
  const { repo, gitlab, notes, config, deliveryConfig } = await deliveryFixture(['role::' + name, 'env::pre']);
  const session = await repo.getOrCreateSession(hub.id, issue.iid, issue.title);
  if (name === 'env-rollout') {
    await repo.acquireSessionLease(session.id, 'fixture', 30);
    await repo.bindSourceKey(session.id, 'fixture', encodeRolloutSourceKey({
      project: 2, root: session.id, sha: 'a'.repeat(40), tagHash: 'b'.repeat(64), environment: 'pre',
    }));
    await repo.releaseSessionLease(session.id, 'fixture');
  }
  await repo.upsertMergeRequest({ sessionId: session.id, worktreeId: null, targetProjectId: 2, targetProjectPath: 'org/project2',
    mrIid: 1, mrTitle: 'Review', mrWebUrl: 'https://git/mr/1', sourceBranch: 'feature', targetBranch: 'main',
    mrState: 'opened', latestPipelineId: null, latestPipelineStatus: null });
  gitlab.getMergeRequest.mockResolvedValue({ iid: 1, title: 'Review', web_url: 'https://git/mr/1', source_branch: 'feature',
    target_branch: 'main', source_project_id: 2, target_project_id: 2, state: 'opened', description: null });
  const reply = vi.fn(async () => ({ id: 4 }));
  const run = async ({ gate }: TurnInput) => {
    await gate.invokeExtension('mcp__detent__detent_reply_mr_discussion', { project: 2, mr_iid: 1, discussion_id: 'thread', body: '已修复' });
    return '回复已发布';
  };
  const pod = new SessionOrchestrator(config, repo, { ...gitlab, createMergeRequestDiscussionNote: reply }, { run }, {
    resolveTurnProfile: createDeliveryTurnProfileResolver(deliveryConfig),
  });
  await pod.handleIssueOpened(opened);
  const pending = await repo.getLatestPendingApproval(session.id);
  if (name === 'code-delivery') {
    expect(pending).toBeNull();
    expect(reply).toHaveBeenCalledWith(2, 1, 'thread', '已修复');
  } else {
    expect(pending).toMatchObject({ approvalType: 'TOOL_USE', toolName: 'detent_reply_mr_discussion' });
    expect(notes[pending!.gitlabNoteId! - 1]).toContain('回复合并请求评审');
    expect(reply).not.toHaveBeenCalled();
  }
});

it('tells the role which configured capabilities are unavailable and how to enable them', async () => {
  const { profile } = await resolve(['role::env-ops', 'env::prod'], {}, [
    { name: 'host-inspection', enabled: false, tools: [], setupHint: '请配置资产连接' },
  ]);
  expect(profile.extraSystemPrompt).toContain('未开通的能力：host-inspection（请配置资产连接）');
});

it('uses the current assignees for unified closure and plan-mode close approval', async () => {
  const { gitlab, currentProfile } = await resolve([]);
  const bot = { id: 91, username: 'delivery-bot', name: 'Delivery' };
  const assignees = [{ ...bot, id: 92, username: 'other' }];
  const context = { gitlab: { ...gitlab, getBotIdentity: () => bot, getIssue: async () => ({ ...issue, labels: [], assignees }) } };
  const vote = { approvalType: 'TOOL_USE' as const, toolName: 'detent_close_issue', projectId: 1, userId: 30, username: 'dev' };
  const unassigned = await currentProfile(context);
  expect(unassigned).toMatchObject({ name: 'general', assignedToBot: false, closePolicy: 'manual', allowPlanCloseApproval: false });
  expect(await unassigned.canApprove!(vote)).toBe(false);
  expect(unassigned.enabledExtensionTools).toEqual(expect.arrayContaining(['jms_list_assets', 'jms_list_nodes', 'jms_exec']));
  const explicit = await resolve(['role::code-delivery']);
  expect(explicit.profile.enabledExtensionTools).not.toContain('jms_exec');
  assignees.push(bot);
  const assigned = await currentProfile(context);
  expect(assigned).toMatchObject({ name: 'general', assignedToBot: true, closePolicy: 'auto', allowPlanCloseApproval: true });
  expect(await assigned.canApprove!(vote)).toBe(true);
});

it('requires a listed project member or the configured production level, keeping normal Plan permissions', async () => {
  const approve = { projectId: 1, userId: 30, username: 'SrE', approvalType: 'TOOL_USE' as const, toolName: 'jms_job' };
  const { profile, gitlab } = await resolve(['role::env-ops','env::pre'], {}, [jumpserver], { 'users.json': JSON.stringify(hubUsers) });
  expect(await profile.canApprove!({ ...approve, username: 'other', userId: 40 })).toBe(false);
  expect(await profile.canApprove!({ ...approve, username: 'former', userId: 50 })).toBe(false);
  expect(gitlab.hasApprovalPermission).not.toHaveBeenCalled();
  expect(await profile.canApprove!({ ...approve, userId: 20 })).toBe(false);
  expect(await profile.canApprove!(approve)).toBe(true);
  expect(gitlab.hasApprovalPermission).toHaveBeenLastCalledWith(1, 30);
  expect(await profile.resolveApproverHint!({ ...approve, toolName: 'Bash' })).toBeUndefined();
  expect(gitlab.getProject).not.toHaveBeenCalled();
  expect(await profile.resolveApproverHint!(approve)).toMatchObject({ refs: ['role:prod_approver'], hint: '生产审批人（Hub users.json 的 prod_approver 角色：@sre，需为 Hub 仓库 `ops/hub` 成员）' });
  expect(await profile.formatApprovalDenial!({ ...approve, username: '@other' }))
    .toBe('> 🔒 @other 无权审批该操作，需要指定生产审批人（Hub users.json 的 prod_approver 角色：@sre，且为 Hub 仓库 `ops/hub` 成员）在审批卡上点 👍 放行。');
  expect(gitlab.listProjectApprovers).not.toHaveBeenCalled();

  const { profile: fallback } = await resolve(['role::env-ops','env::pre'], {}, [jumpserver], {
    'users.json': JSON.stringify({ ...hubUsers, users: hubUsers.users.filter(user => user.id !== 'ops') }),
  });
  expect(await fallback.canApprove!(approve)).toBe(false);
  expect(await fallback.canApprove!({ ...approve, userId: 40 })).toBe(true);
  expect(await fallback.canApprove!({ ...approve, approvalType: 'PLAN', toolName: 'Plan' })).toBe(true);
  const { profile: stricter } = await resolve([], { DELIVERY_PROD_MIN_ACCESS_LEVEL: '50' }, [jumpserver]);
  expect(await stricter.canApprove!({ ...approve, userId: 40 })).toBe(false);
  for (const value of ['0', '-10', '1.5', 'bad']) expect(() => loadDeliveryConfig({ DELIVERY_PROD_MIN_ACCESS_LEVEL: value })).toThrow();
});

it('keeps the production role and project ID on the card when both GitLab lookups fail', async () => {
  const { profile, gitlab } = await resolve([], { DELIVERY_PROD_MIN_ACCESS_LEVEL: '50' }, [release]);
  gitlab.getProject.mockRejectedValue(Error('cannot read project'));
  gitlab.listProjectApprovers.mockRejectedValue(Error('cannot list members'));
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  expect(await profile.resolveApproverHint!({ ...approve, toolName: 'detent_create_release' }))
    .toMatchObject({ hint: expect.stringMatching(/Hub 仓库 `项目 #1`（或其父群组）的 Owner（50）及以上成员.*users.json.*prod_approver/) });
  expect(logged).toHaveBeenCalledWith(expect.stringContaining('cannot read project'));
  expect(logged).toHaveBeenCalledWith(expect.stringContaining('cannot list members'));
});

it('completes inspections without Plan approval and retains workspace access on a default-mode resume', async () => {
  const { repo, gitlab, notes, config, deliveryConfig, client } = await deliveryFixture(['role::audit']);
  const run = vi.fn(async ({ gate, sandbox }: TurnInput) => {
    await gate.invokeExtension('mcp__detent__jms_exec', { asset_ids: ['web01'], commands: ['uptime'] });
    expect(await gate.preflight('Write', { file_path: sandbox.workspaceRoot + '/file' })).toMatchObject({ behavior: 'deny' });
    return 'Diagnostic report';
  });
  const orchestrator = new SessionOrchestrator(config, repo, gitlab, { run }, {
    resolveTurnProfile: createDeliveryTurnProfileResolver(deliveryConfig),
    capabilities: [{ name: 'jumpserver', enabled: true, tools: createJumpServerTools({ client, config: deliveryConfig, decision: inspectionDecision }) }],
  });
  await orchestrator.handleIssueOpened(opened);
  const s = (await repo.getSessionByIssue(1, issue.iid))!;
  expect(s.status).toBe('IDLE');
  await orchestrator.resumeSession(s.id, 'inspect again', { permissionMode: 'default' });
  expect(await repo.getSession(s.id)).toMatchObject({ status: 'IDLE', permissionMode: 'default' });
  expect(await repo.getLatestApproval(s.id)).toBeNull();
  expect(client.runShell).toHaveBeenCalledTimes(2);
  expect(client.runAnsibleJob).not.toHaveBeenCalled();
  expect(notes.at(-1)).toContain('Diagnostic report');
});

const agentTemplates = Object.fromEntries(['release', 'audit', 'env-ops', 'code-delivery', 'onboarding'].map(name => {
  const file = '.claude/agents/' + name + '.md';
  return [file, readFileSync(new URL('../../../examples/hub-workspace/' + file, import.meta.url), 'utf8')];
}));
function tool(name: string, policy: 'readonly' | 'write') {
  return defineExtensionTool({ name, policy, description: name, schema: {}, execute: vi.fn() });
}
const release = { name: 'gitlab-release', enabled: true,
  tools: [tool('detent_list_tags', 'readonly'), tool('detent_create_release', 'write')] };
const jumpserver = { name: 'jumpserver', enabled: true,
  tools: [tool('jms_exec', 'readonly'), tool('jms_job', 'write')] };
const approve = { projectId: 1, userId: 30, username: 'dev', approvalType: 'TOOL_USE' as const, toolName: 'Bash' };

it('allows a readonly profile to approve scoped readonly MCP tools', async () => {
  const { repo, gitlab } = await deliveryFixture([]);
  const session = await repo.getOrCreateSession(1, 2, 'inspect');
  const resolver = createDeliveryTurnProfileResolver(loadDeliveryConfig({}), {
    resolveTurnProfile: () => ({ readonly: true, enabledMcpServers: ['inventory'] }),
  });
  const capabilities: DetentCapabilityPack[] = ['inventory', 'other'].map(name => ({ name, enabled: true, tools: [],
    mcpServer: { name, type: 'http', url: 'https://inventory.test', toolPolicies: { inspect: 'readonly' } } }));
  for (const [toolName, allowed] of [['inventory__inspect', true], ['inventory__apply', false], ['other__inspect', false]] as const) {
    const approval = { ...approve, userId: developer.id, username: developer.username, toolName };
    const profile = await resolver({ gitlab, repo, session, capabilities, purpose: 'approval', approval });
    if (allowed) expect(await profile.canApprove!(approval)).toBe(true);
    else expect(profile.blockedMessage).toContain('授权范围');
  }
});

it('rechecks current asset membership, exclusions before accepting a standard vote', async () => {
  const { client } = await deliveryFixture([]);
  const config = loadDeliveryConfig({});
  config.environments = { pre: { match: ['/DEFAULT/pre'], approverTier: 'standard' }, prod: { match: ['label:env:prod'], approverTier: 'prod' } };
  const preHost = { id: 'pre1', name: 'service', address: 'host', nodes: ['/DEFAULT/pre/app'] };
  const getAsset = vi.fn().mockResolvedValue(preHost);
  const pack = createJumpServerCapability('jumpserver', { config, client: { ...client, getAsset } });
  const releasePack = { ...release, approverTier: 'standard' as const };
  const args = { ...approve, toolName: 'jms_job', toolInput: { environment: 'pre', asset_ids: ['pre1'] } };
  const tag = { ...approve, toolName: 'detent_create_release' };
  const { profile } = await resolve(['role::env-ops','env::pre'], {}, [pack, releasePack], agentTemplates);
  const releaseProfile = (await resolve(['role::release'], {}, [pack, releasePack], agentTemplates)).profile;
  expect(await releaseProfile.canApprove!(tag)).toBe(true);
  expect(await profile.canApprove!(args)).toBe(true);
  for (const toolInput of [{ asset_ids: ['pre1'] }, { environment: 'old', asset_ids: ['pre1'] },
    { environment: 'prod', asset_ids: ['pre1'] }, { environment: 'pre', asset_ids: [] }]) {
    expect(await profile.canApprove!({ ...args, toolInput })).toBe(false);
  }
  config.blockedAssets.push('service');
  expect(await profile.canApprove!(args)).toBe(false);
  config.blockedAssets.length = 0;
  getAsset.mockResolvedValue({ ...preHost, nodes: ['/DEFAULT/prod/app'] });
  expect(await profile.canApprove!(args)).toBe(false);
  expect(await profile.canApprove!({ ...args, userId: 40 })).toBe(true);
  getAsset.mockRejectedValueOnce(Error('asset unavailable'));
  expect(await profile.canApprove!(args)).toBe(false);
});

it.each([false, true])('rechecks human owners on outstanding cards, including when Bot is also an owner (%s)', async includeBot => {
  const files = { 'users.json': JSON.stringify(hubUsers) };
  const request = { ...approve, username: 'DEV', toolName: 'jms_job', toolInput: { environment: 'pre', asset_ids: ['web01'] } };
  const pack = { ...jumpserver, environments: {
    pre: { match: ['web01'], approverTier: 'standard', ownerRefs: includeBot ? ['group:team', 'bot'] : ['group:team'], owners: ['stale'] },
  }, validJobTargets: async () => true };
  const { currentProfile, profile } = await resolve(['role::env-ops','env::pre'], {}, [pack], files);
  expect(await profile.requiresHumanApproval!(request)).toBe(true);
  for (const toolName of ['jms_job', 'detent_merge_mr', 'detent_spawn_issue'])
    expect(await profile.isDeterministicAutoApproved!({ ...request, toolName })).toBe(false);
  expect(await profile.canApprove!({ ...request, username: 'outsider' })).toBe(false);
  expect(await profile.canApprove!(request)).toBe(true);
  expect(await profile.canApprove!({ ...request, userId: 20 })).toBe(false);
  expect(await profile.resolveApproverHint!(request)).toMatchObject({ hint: expect.stringContaining('@dev'), refs: ['group:team'] });
  const approval = () => currentProfile({ purpose: 'approval', approval: request });
  files['users.json'] = JSON.stringify({ ...hubUsers, groups: { team: ['retired'] } });
  const revoked = await approval();
  expect(await revoked.canApprove!({ ...request, userId: 50 })).toBe(false);
  expect(await revoked.resolveApproverHint!(request)).toMatchObject({ hint: expect.stringContaining('活跃的环境负责人'), refs: [] });
  files['users.json'] = JSON.stringify({ ...hubUsers, groups: {} });
  expect((await approval()).blockedMessage).toMatch(/users.json.*group:team/);
  files['users.json'] = '{';
  for (const profile of [await currentProfile(), await approval()]) {
    expect(profile.blockedMessage).toContain('users.json');
    expect(profile.enabledExtensionTools).toEqual([]);
  }
});

it('limits deterministic relay approvals to the bound release and a bot-only next station', async () => {
  const pack = { ...jumpserver, environments: {
    dev: { match: ['dev-host'], approverTier: 'standard', ownerRefs: ['bot'] },
    pre: { match: ['pre-host'], approverTier: 'standard', ownerRefs: ['bot'] },
    prod: { match: ['prod-host'], approverTier: 'prod', ownerRefs: ['group:team'] },
  }, validJobTargets: async () => true };
  const { profile, session, currentProfile } = await resolve(['role::release'], {}, [pack], { 'users.json': JSON.stringify(hubUsers) });
  const input = { project: 2, commit_sha: 'a'.repeat(40), tag: 'v1', environment: 'dev' };
  const check = (toolInput: typeof input) => profile.isDeterministicAutoApproved!({ ...approve, toolName: 'detent_spawn_issue', toolInput });
  expect(await check(input)).toBe(true);
  for (const environment of ['pre', 'prod']) expect(await check({ ...input, environment })).toBe(false);
  const bound = await currentProfile({ session: { ...session, sourceKey: 'project/3/release/' + 'b'.repeat(64) } });
  expect(await bound.isDeterministicAutoApproved!({ ...approve, toolName: 'detent_spawn_issue', toolInput: input })).toBe(false);
  const prod = { ...approve, toolName: 'detent_spawn_issue', toolInput: { ...input, environment: 'prod' } };
  expect(await profile.requiresHumanApproval!(prod)).toBe(true);
});

it('prioritizes explicit packs and requires tool selection when a caller supplies the profile', async () => {
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'Sync image');
  const gitlab = { getIssue: vi.fn(), hasApprovalPermission: vi.fn(async () => true) };
  const explicit = { name: ' Harbor-Sync ', enabled: true, approverTier: 'prod', tools: [tool('harbor-sync__mirror', 'write')] } as const;
  const other = { name: 'image-catalog', enabled: true, tools: [] };
  const resolveTurnProfile = vi.fn<TurnProfileResolver>(() => ({ readonly: false }));
  const resolve = createDeliveryTurnProfileResolver(loadDeliveryConfig({}), { capabilities: [explicit], resolveTurnProfile });
  const context = { session, repo, gitlab, capabilities: [{ name: 'harbor-sync', enabled: false, tools: [] }, other] };
  const approval = { ...approve, userId: 40, toolName: 'harbor-sync__mirror' };
  expect(await (await resolve(context)).canApprove!(approval)).toBe(false);
  expect(gitlab.hasApprovalPermission).not.toHaveBeenCalled();
  expect(resolveTurnProfile).toHaveBeenCalledWith(expect.objectContaining({ capabilities: [explicit, other] }));
  resolveTurnProfile.mockReturnValue({ enabledExtensionTools: [approval.toolName] });
  expect(await (await resolve(context)).canApprove!(approval)).toBe(true);
  expect(gitlab.hasApprovalPermission).toHaveBeenCalledExactlyOnceWith(1, 40, 40);
});

it('mounts a ready production pack without an SOP and denies its outstanding card after removal', async () => {
  const name = 'publish_artifact';
  const pack: DetentCapabilityPack = { name: 'artifacts', enabled: true, approverTier: 'prod', tools: [tool(name, 'write')] };
  const { profile, currentProfile } = await resolve(['role::artifacts'], {}, [pack], { '.claude/agents/artifacts.md': '---\nname: artifacts\ntools: []\nextension_tools: [publish_artifact]\n---\nPublish' });
  expect(profile.enabledExtensionTools).toEqual([name]);
  const request = { ...approve, toolName: name };
  expect(await profile.canApprove!(request)).toBe(false);
  expect(await profile.canApprove!({ ...request, userId: 40 })).toBe(true);
  pack.enabled = false;
  const revoked = await currentProfile({ purpose: 'approval', approval: request });
  expect(revoked.blockedMessage).toBeTruthy();
  expect(await (await currentProfile()).canApprove!({ ...request, userId: 40 })).toBe(false);
  pack.tools = [];
  const removed = await currentProfile({ purpose: 'approval', approval: request, lookupCoreToolPolicy: async () => undefined });
  expect(removed.blockedMessage).toBeTruthy();
});

it('notifies each project member once per denied production approval and stays silent for outsiders', async () => {
  const { notes, repo, config, gitlab, deliveryConfig } = await deliveryFixture(['role::release']);
  const run = vi.fn();
  const listProjectApprovers = vi.fn().mockResolvedValueOnce(['detent-bot', 'sre']).mockResolvedValueOnce(['bot']);
  const orchestrator = new SessionOrchestrator(config, repo, { ...gitlab, ...hubTree(agentTemplates), listProjectApprovers }, { run }, {
    resolveTurnProfile: createDeliveryTurnProfileResolver(deliveryConfig, { capabilities: [release] }),
  });
  const session = await repo.getOrCreateSession(hub.id, issue.iid, issue.title);
  await repo.updateSessionState(session.id, { status: 'WAITING_TOOL' });
  for (let i = 0; i < 2; i++) {
    const pending = await repo.createApprovalRequest(session.id, 'TOOL_USE', 'detent_create_release', {});
    await repo.updateApprovalNoteId(pending.id, i + 1);
    await dispatchWebhook(orchestrator, userNote('/approve', { id: 100, username: 'outside' }));
    expect(notes).toHaveLength(i);
    await Promise.all([1, 2].map(() => dispatchWebhook(orchestrator, userNote('/approve'))));
    expect(notes).toHaveLength(i + 1);
    expect(notes.at(-1)).toBe('> 🔒 @dev 无权审批该操作：需要 Hub 仓库 `org/project1`（或其父群组）的 Maintainer（40）及以上成员审批' +
      (i === 0 ? '。请 @sre 在审批卡上点 👍 放行。' : '（当前未查到非 Bot 成员，请在 `org/project1` 或其父群组添加 Maintainer 成员，或在 Hub users.json 配置 prod_approver 角色）。'));
    expect(await repo.getApproval(pending.id)).toMatchObject({ status: 'PENDING' });
    await repo.decideFixtureApproval(pending, 'EXPIRED', 'test');
  }
  expect(run).not.toHaveBeenCalled();
  expect(listProjectApprovers.mock.calls).toEqual([[1, 40], [1, 40]]);
});

function userNote(note: string, user = developer) {
  return { object_kind: 'note' as const, project: hub, user, issue, object_attributes: { id: 50, note, noteable_type: 'Issue' } };
}

it('exposes only declared role tools and fails closed on ambiguous or unknown roles', async () => {
  const source = [jumpserver, release];
  expect((await resolve(['role::release'], {}, source)).profile.enabledExtensionTools).not.toContain('jms_job');
  expect((await resolve(['role::env-ops','env::pre'], {}, source)).profile.enabledExtensionTools).toContain('jms_job');
  const { session, currentProfile } = await resolve(['role::release'], {}, source);
  for (const sourceKey of ['env-ops/' + session.id + '/prod', 'project/2/rollout/' + session.id + '/' + 'a'.repeat(40) + '/' + 'b'.repeat(64) + '/pre'])
    expect((await currentProfile({ session: { ...session, sourceKey } })).blockedMessage).toContain('已绑定环境');
  expect((await resolve(['role::unknown'], {}, source)).profile.blockedMessage).toBeTruthy();
  expect((await resolve(['role::release','role::env-ops'], {}, source)).profile.blockedMessage).toBeTruthy();
});
