import { readFileSync } from 'node:fs';
import { expect, it, onTestFinished, vi } from 'vitest';
import {
  defineExtensionTool, SessionOrchestrator, type DetentCapabilityPack, type TurnProfileResolver,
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
    getRepositoryFile: vi.fn(async (_project: number, path: string) => files[path] ?? null),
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
  return { profile, gitlab, currentProfile };
}

it('uses the current assignees for unified closure and plan-mode close approval', async () => {
  const { gitlab, currentProfile } = await resolve([]);
  const bot = { id: 91, username: 'delivery-bot', name: 'Delivery' };
  const assignees = [{ ...bot, id: 92, username: 'other' }];
  const context = { gitlab: { ...gitlab, getBotIdentity: () => bot, getIssue: async () => ({ ...issue, labels: [], assignees }) } };
  const vote = { approvalType: 'TOOL_USE' as const, toolName: 'detent_close_issue', projectId: 1, userId: 30, username: 'dev' };
  const unassigned = await currentProfile(context);
  expect(unassigned).toMatchObject({ name: 'unified', assignedToBot: false, closePolicy: 'manual', allowPlanCloseApproval: false });
  expect(await unassigned.canApprove!(vote)).toBe(false);
  assignees.push(bot);
  const assigned = await currentProfile(context);
  expect(assigned).toMatchObject({ name: 'unified', assignedToBot: true, closePolicy: 'auto', allowPlanCloseApproval: true });
  expect(await assigned.canApprove!(vote)).toBe(true);
});

it('requires a listed project member or the configured production level, keeping normal Plan permissions', async () => {
  const approve = { projectId: 1, userId: 30, username: 'SrE', approvalType: 'TOOL_USE' as const, toolName: 'jms_job' };
  const { profile, gitlab } = await resolve([], {}, [jumpserver], { 'users.json': JSON.stringify(hubUsers) });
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

  const { profile: fallback } = await resolve([], {}, [jumpserver], {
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
  const { repo, gitlab, notes, config, deliveryConfig, client } = await deliveryFixture(['delivery::audit']);
  const run = vi.fn(async ({ gate, sandbox }: TurnInput) => {
    await gate.invokeExtension('mcp__detent__jms_exec', { asset_ids: ['web01'], commands: ['uptime'] });
    expect(await gate.preflight('Write', { file_path: sandbox.workspaceRoot + '/file' })).toMatchObject({ behavior: 'allow' });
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

const agentTemplates = Object.fromEntries(['release', 'audit', 'env-change', 'code-delivery', 'image-sync', 'onboarding'].map(name => {
  const file = 'skills/' + name + '/SKILL.md';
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
  const { profile } = await resolve(['delivery::release'], {}, [pack, releasePack], agentTemplates);
  expect(await profile.canApprove!(tag)).toBe(true);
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
  const { currentProfile, profile } = await resolve([], {}, [pack], files);
  expect(await profile.requiresHumanApproval!(request)).toBe(true);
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
  const { profile, currentProfile } = await resolve([], {}, [pack], {});
  expect(profile.enabledExtensionTools).toEqual([name]);
  const request = { ...approve, toolName: name };
  expect(await profile.canApprove!(request)).toBe(false);
  expect(await profile.canApprove!({ ...request, userId: 40 })).toBe(true);
  pack.enabled = false;
  const revoked = await currentProfile({ purpose: 'approval', approval: request });
  expect(revoked.blockedMessage).toBeTruthy();
  expect(await (await currentProfile()).canApprove!({ ...request, userId: 40 })).toBe(false);
});

it('notifies each project member once per denied production approval and stays silent for outsiders', async () => {
  const { notes, repo, config, gitlab, deliveryConfig } = await deliveryFixture(['delivery::release']);
  const run = vi.fn();
  const listProjectApprovers = vi.fn().mockResolvedValueOnce(['detent-bot', 'sre']).mockResolvedValueOnce(['bot']);
  const orchestrator = new SessionOrchestrator(config, repo, { ...gitlab, ...hubTree(agentTemplates), listProjectApprovers }, { run }, {
    resolveTurnProfile: createDeliveryTurnProfileResolver(deliveryConfig, { capabilities: [release] }),
  });
  const session = await repo.getOrCreateSession(hub.id, issue.iid, issue.title);
  await repo.updateSessionState(session.id, { status: 'WAITING_TOOL' });
  for (let i = 0; i < 2; i++) {
    const pending = await repo.createApprovalRequest(session.id, 'TOOL_USE', 'detent_create_release', {});
    await dispatchWebhook(orchestrator, userNote('/approve', { id: 100, username: 'outside' }));
    expect(notes).toHaveLength(i);
    await Promise.all([1, 2].map(() => dispatchWebhook(orchestrator, userNote('/approve'))));
    expect(notes).toHaveLength(i + 1);
    expect(notes.at(-1)).toBe('> 🔒 @dev 无权审批该操作：需要 Hub 仓库 `org/project1`（或其父群组）的 Maintainer（40）及以上成员审批' +
      (i === 0 ? '。请 @sre 在审批卡上点 👍 放行。' : '（当前未查到非 Bot 成员，请在 `org/project1` 或其父群组添加 Maintainer 成员，或在 Hub users.json 配置 prod_approver 角色）。'));
    expect(await repo.getApproval(pending.id)).toMatchObject({ status: 'PENDING' });
    await repo.resolveApprovalRequest(pending.id, 'EXPIRED', 'test');
  }
  expect(run).not.toHaveBeenCalled();
  expect(listProjectApprovers.mock.calls).toEqual([[1, 40], [1, 40]]);
});

function userNote(note: string, user = developer) {
  return { object_kind: 'note' as const, project: hub, user, issue, object_attributes: { id: 50, note, noteable_type: 'Issue' } };
}

it.each(['', 'delivery::audit', 'delivery::env-change', 'agent::unknown'])(
  'keeps tool availability and approval levels independent of labels (%j)', async label => {
    const { profile } = await resolve(label ? [label] : [], {}, [jumpserver, release]);
    expect(profile.blockedMessage).toBeUndefined();
    expect(profile.enabledExtensionTools).toContain('jms_job');
    expect(await profile.canApprove!(approve)).toBe(true);
    expect(await profile.canApprove!({ ...approve, toolName: 'detent_create_release' })).toBe(false);
    expect(await profile.canApprove!({ ...approve, toolName: 'detent_create_release', userId: 40 })).toBe(true);
  });
