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
  expect(gitlab.getIssue).toHaveBeenCalledWith(1, issue.iid);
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
  expect(await profile.resolveApproverHint!(approve)).toBe('生产审批人（Hub users.json 的 prod_approver 角色：@sre，需为 Hub 仓库 `ops/hub` 成员）');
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
    .toMatch(/Hub 仓库 `项目 #1`（或其父群组）的 Owner（50）及以上成员.*users.json.*prod_approver/);
  expect(logged).toHaveBeenCalledWith(expect.stringContaining('cannot read project'));
  expect(logged).toHaveBeenCalledWith(expect.stringContaining('cannot list members'));
});

it('completes inspections without Plan approval and enforces readonly on a default-mode resume', async () => {
  const { repo, gitlab, notes, config, deliveryConfig, client } = await deliveryFixture(['delivery::audit']);
  const run = vi.fn(async ({ gate, tools, sandbox }: TurnInput) => {
    await gate.invokeExtension('mcp__detent__jms_shell', { asset_ids: ['web01'], commands: ['uptime'] });
    for (const name of ['Write', 'Edit', 'Bash', 'mcp__detent__detent_create_mr', 'mcp__detent__jms_job'])
      expect(await gate.preflight(name, { file_path: sandbox.workspaceRoot + '/file', command: 'git status' })).toMatchObject({ behavior: 'deny' });
    await expect(tools.invoke('detent_create_mr', {})).rejects.toThrow('read-only');
    return 'Diagnostic report';
  });
  const orchestrator = new SessionOrchestrator(config, repo, gitlab, { run }, {
    resolveTurnProfile: createDeliveryTurnProfileResolver(deliveryConfig),
    capabilities: [{ name: 'jumpserver', enabled: true, tools: createJumpServerTools({ client, config: deliveryConfig }) }],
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
  const file = 'agents/' + name + '/AGENT.md';
  return [file, readFileSync(new URL('../../../examples/hub-workspace/' + file, import.meta.url), 'utf8')];
}));
function tool(name: string, policy: 'readonly' | 'always_approve') {
  return defineExtensionTool({ name, policy, description: name, schema: {}, execute: vi.fn() });
}
const release = { name: 'gitlab-release', enabled: true,
  tools: [tool('detent_list_tags', 'readonly'), tool('detent_create_release', 'always_approve')] };
const jumpserver = { name: 'jumpserver', enabled: true,
  tools: [tool('jms_shell', 'readonly'), tool('jms_job', 'always_approve')] };
const disabled = { ...jumpserver, enabled: false, setupHint: '请配置 JUMPSERVER_BASE_URL' };
const approve = { projectId: 1, userId: 30, username: 'dev', approvalType: 'TOOL_USE' as const, toolName: 'Bash' };

it('rechecks current asset membership, exclusions and the SOP tier before accepting a standard vote', async () => {
  const { client } = await deliveryFixture([]);
  const config = loadDeliveryConfig({});
  config.environments = { pre: { match: ['/DEFAULT/pre'], approverTier: 'standard' }, prod: { match: ['label:env:prod'], approverTier: 'prod' } };
  const preHost = { id: 'pre1', name: 'service', address: 'host', nodes: ['/DEFAULT/pre/app'] };
  const getAsset = vi.fn().mockResolvedValue(preHost);
  const pack = createJumpServerCapability('jumpserver', { config, client: { ...client, getAsset } });
  const releasePack = { ...release, approverTier: 'standard' as const };
  const args = { ...approve, toolName: 'jms_job', toolInput: { environment: 'pre', asset_ids: ['pre1'] } };
  const tag = { ...approve, toolName: 'detent_create_release' };
  const profileFor = async (files = agentTemplates) => (await resolve(['delivery::release'], {}, [pack, releasePack], files)).profile;
  const profile = await profileFor();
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
  getAsset.mockResolvedValue(preHost);
  const file = 'agents/release/AGENT.md';
  const prod = await profileFor({ ...agentTemplates, [file]: agentTemplates[file].replace('approver_tier: standard', 'approver_tier: prod') });
  expect(prod.workflow?.approverTier).toBe('prod');
  for (const request of [args, tag]) expect(await prod.canApprove!(request)).toBe(false);
});

it('rechecks owners on outstanding cards and fails closed after directory edits', async () => {
  const files = { 'users.json': JSON.stringify(hubUsers) };
  const request = { ...approve, username: 'DEV', toolName: 'jms_job', toolInput: { environment: 'pre', asset_ids: ['web01'] } };
  const pack = { ...jumpserver, environments: {
    pre: { match: ['web01'], approverTier: 'standard', ownerRefs: ['group:team'], owners: ['stale'] },
  }, validJobTargets: async () => true };
  const { currentProfile, profile } = await resolve([], {}, [pack], files);
  expect(await profile.canApprove!(request)).toBe(true);
  expect(await profile.canApprove!({ ...request, userId: 20 })).toBe(false);
  expect(await profile.resolveApproverHint!(request)).toContain('@dev');
  const approval = () => currentProfile({ purpose: 'approval', approval: request });
  files['users.json'] = JSON.stringify({ ...hubUsers, groups: { team: ['retired'] } });
  const revoked = await approval();
  expect(await revoked.canApprove!({ ...request, userId: 50 })).toBe(false);
  expect(await revoked.resolveApproverHint!(request)).toContain('活跃的环境负责人');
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
  const explicit = { name: ' Harbor-Sync ', enabled: true, approverTier: 'prod', tools: [tool('harbor-sync__mirror', 'always_approve')] } as const;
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
  const pack: DetentCapabilityPack = { name: 'artifacts', enabled: true, approverTier: 'prod', tools: [tool(name, 'always_approve')] };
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

it('reads a custom SOP from the configured branch on every resolution and applies its production tier', async () => {
  const file = 'agents/hotfix/AGENT.md';
  const files = { [file]: '---\nlabel: delivery::hotfix\nrequires: [gitlab-release]\napprover_tier: prod\n---\nUse hf-* tags.' };
  const { profile, currentProfile, gitlab } = await resolve(['delivery::hotfix'], {}, [release], files);
  expect(gitlab.listRepositoryTree).toHaveBeenCalledWith(1, 'agents', 'stable', true);
  expect(gitlab.getRepositoryFile).toHaveBeenCalledWith(1, 'agents/hotfix/AGENT.md', 'stable');
  expect(profile).toMatchObject({ name: 'hotfix', readonly: false, disableBash: true,
    enabledExtensionTools: ['detent_list_tags', 'detent_create_release'], extraSystemPrompt: '当前 Agent：agents/hotfix/AGENT.md\n\nUse hf-* tags.' });
  expect(profile.sandboxScope?.agentDir).toBe('hotfix');
  expect(await profile.canApprove!({ ...approve, toolName: 'detent_create_release' })).toBe(false);
  expect(await profile.canApprove!({ ...approve, toolName: 'detent_create_release', userId: 40 })).toBe(true);
  expect(await profile.canApprove!({ ...approve, approvalType: 'PLAN', toolName: 'Plan' })).toBe(true);
  files[file] += '\nVerify the release branch.';
  expect((await currentProfile()).extraSystemPrompt).toContain('Verify the release branch.');
});

it('reports optional capability availability and attaches only enabled tools', async () => {
  const { profile: code } = await resolve(['delivery::code'], {}, [release, disabled], agentTemplates);
  expect(code.enabledExtensionTools).toEqual([]);
  const { profile } = await resolve(['delivery::release'], {}, [release, disabled], agentTemplates);
  expect(profile.enabledExtensionTools).toEqual(release.tools.map(tool => tool.name));
  expect(profile.extraSystemPrompt?.split('\n').at(-1)).toBe('当前已启用扩展能力：gitlab-release；未启用：jumpserver');

  const file = 'agents/custom/AGENT.md';
  const { profile: explicit } = await resolve(['agent::custom'], {}, [release, jumpserver], {
    [file]: '---\nuses: [jumpserver, missing]\n---\nUse available tools.',
  });
  expect(explicit.enabledExtensionTools).toEqual(jumpserver.tools.map(tool => tool.name));
  expect(explicit.extraSystemPrompt?.split('\n').at(-1)).toBe('当前已启用扩展能力：jumpserver；未启用：missing');
});

it('resolves an Agent with local and shared Skills and enforces its production approval tier', async () => {
  const files: Record<string, string> = {
    'agents/Review/AGENT.md': '---\nrequires: [verification]\napprover_tier: prod\nclose_policy: approve\nshared_skills: [COMMON]\n---\nReview the changes.',
    'agents/Review/skills/ReviewDiff/SKILL.md': '---\nname: Review Diff\ndescription: Inspect the proposed changes.\n---\nFull local instructions.',
    'skills/Common/SKILL.md': '---\nname: Common Checks\ndescription: Apply the shared checks.\n---\nFull shared instructions.',
  };
  const gitlab = {
    ...hubTree(files),
    getIssue: vi.fn(async () => ({ ...issue, labels: [' AGENT::REVIEW '], assignees: [{ id: 91, username: 'delivery-bot', name: 'Delivery' }] })),
    isBotUser: (id?: number) => id === 91,
    hasApprovalPermission: vi.fn(async (_project: number, level: number, minimum = 30) => level >= minimum),
  } satisfies ProfileContext['gitlab'];
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, issue.iid, issue.title);
  const verification = { name: 'verification', enabled: true, tools: [tool('confirm_review', 'always_approve')] };
  const resolveProfile = createDeliveryTurnProfileResolver(loadDeliveryConfig({ DELIVERY_PROD_MIN_ACCESS_LEVEL: '45' }), {
    hubDefaultBranch: 'stable', capabilities: [verification],
  });
  const profile = await resolveProfile({ session, repo, gitlab });
  expect(profile).toMatchObject({
    name: 'review', assignedToBot: true, readonly: false, disableBash: true, closePolicy: 'approve', enabledExtensionTools: ['confirm_review'],
    sandboxScope: { agentDir: 'Review', sharedSkills: ['common'] },
  });
  expect(profile.extraSystemPrompt).toBe([
    '当前 Agent：agents/Review/AGENT.md', '', 'Review the changes.', '', '## 可用 Skills（命中子任务时请用 Read 读取完整规范）',
    '- Review Diff（agents/Review/skills/ReviewDiff/SKILL.md）：Inspect the proposed changes.',
    '- Common Checks（skills/Common/SKILL.md）：Apply the shared checks.',
  ].join('\n'));
  expect(gitlab.listRepositoryTree.mock.calls).toEqual([[1, 'agents', 'stable', true], [1, 'skills', 'stable', true]]);
  gitlab.getIssue.mockResolvedValueOnce({ ...issue, labels: [], assignees: [] });
  const unified = await resolveProfile({ session, repo, gitlab });
  expect(unified).toMatchObject({ name: 'unified', closePolicy: 'manual', disableBash: false, enabledExtensionTools: ['confirm_review'] });
  expect(unified.extraSystemPrompt).toContain('review（agents/Review/AGENT.md）');
  const approval = { ...approve, toolName: 'confirm_review' };
  expect(await profile.canApprove!(approval)).toBe(false);
  expect(gitlab.hasApprovalPermission).toHaveBeenLastCalledWith(1, 30, 45);
  expect(await profile.canApprove!({ ...approval, userId: 45 })).toBe(true);
  expect(await profile.canApprove!({ ...approval, approvalType: 'PLAN', toolName: 'Plan' })).toBe(true);
  expect(gitlab.hasApprovalPermission).toHaveBeenLastCalledWith(1, 30);
});

it('lists available Hub routes and gives setup instructions and ready alternatives for a missing pack', async () => {
  const { profile } = await resolve(['delivery::env-change'], {}, [release, disabled], agentTemplates);
  expect(profile).toMatchObject({ readonly: true, disableBash: true, enabledExtensionTools: [] });
  for (const text of ['jumpserver', disabled.setupHint, '### ⚪ 当前能力尚未开通', 'delivery::release', 'delivery::code', 'agent::image-sync'])
    expect(profile.blockedMessage).toContain(text);
  expect(await profile.canApprove!({ ...approve, userId: 50, toolName: 'jms_job' })).toBe(false);
  const { profile: unified, currentProfile } = await resolve([], {}, [release, disabled], agentTemplates);
  expect(unified).toMatchObject({ name: 'unified', readonly: false, disableBash: false, closePolicy: 'manual',
    enabledExtensionTools: ['detent_list_tags', 'detent_create_release'] });
  for (const menu of [unified.extraSystemPrompt, profile.blockedMessage]) {
    expect(menu).toContain('仅支持代码定版打 Tag 与 GitLab Release');
    expect(menu).not.toContain('部署至 dev/pre');
  }
  expect(unified.extraSystemPrompt).toContain('audit（未开通）：jumpserver：' + disabled.setupHint);
  expect(unified.extraSystemPrompt).toContain('code-delivery（agents/code-delivery/AGENT.md）');
  const approval = await currentProfile({ purpose: 'approval', approval: { approvalType: 'TOOL_USE', toolName: 'detent_create_release' } });
  expect(await approval.canApprove!({ ...approve, toolName: 'detent_create_release' })).toBe(false);
  expect(await approval.canApprove!({ ...approve, toolName: 'detent_create_release', userId: 40 })).toBe(true);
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

it('fits workflow display names into the execution audit column and retains the full SOP path', async () => {
  const name = 'environment-change-'.repeat(4);
  const file = 'agents/' + name + '/AGENT.md';
  const files = { [file]: '---\nlabel: delivery::env-change\nrequires: [jumpserver]\n---\nDeploy.' };
  const { profile } = await resolve(['delivery::env-change'], {}, [jumpserver], files);
  expect(profile.name).toBe(name.slice(0, 64));
  expect(profile.extraSystemPrompt).toContain(file);
});

it.each([
  ['agent::onboarding', 'detent_onboard_project'], ['delivery::env-change', 'detent_create_project'],
  ['delivery::release', 'detent_create_release'], ['delivery::env-change', 'jms_job'],
])('enforces the production gate and rechecks pending cards after a label switch for %s', async (label, toolName) => {
  const labels = [label];
  const files = Object.fromEntries(Object.entries(agentTemplates).map(([name, content]) => [name, content.replace('approver_tier: prod', 'approver_tier: standard')]));
  const capabilities = [jumpserver, release, { name: 'gitlab-onboarding', enabled: true,
    tools: [tool('detent_onboard_project', 'always_approve'), tool('detent_create_project', 'always_approve')] }];
  const { profile } = await resolve(labels, {}, capabilities, { ...files, 'users.json': JSON.stringify(hubUsers) });
  expect(await profile.canApprove!({ ...approve, toolName, userId: 50 })).toBe(false);
  expect(await profile.canApprove!({ ...approve, toolName, username: 'Sre', userId: 20 })).toBe(false);
  expect(await profile.canApprove!({ ...approve, toolName, username: 'Sre' })).toBe(true);
  const { profile: byLevel } = await resolve(labels, { DELIVERY_PROD_MIN_ACCESS_LEVEL: '50' }, capabilities, files);
  expect(await byLevel.canApprove!({ ...approve, toolName, userId: 40 })).toBe(false);
  expect(await byLevel.canApprove!({ ...approve, toolName, userId: 50 })).toBe(true);

  const { config, repo, gitlab, deliveryConfig } = await deliveryFixture(labels);
  const session = await repo.getOrCreateSession(1, issue.iid, issue.title);
  const pending = await repo.createApprovalRequest(session.id, 'TOOL_USE', toolName, {});
  const orchestrator = new SessionOrchestrator(config, repo, { ...gitlab, ...hubTree(files) }, { run: vi.fn() }, {
    resolveTurnProfile: createDeliveryTurnProfileResolver(deliveryConfig, { capabilities }),
  });
  for (const next of ['agent::image-sync', 'delivery::audit']) {
    labels[0] = next;
    await orchestrator.handleUserIntent(1, issue.iid, { type: 'APPROVE', userId: 8, username: 'sre' });
    expect(await repo.getApproval(pending.id)).toMatchObject({ status: 'PENDING' });
  }
});

it.each(['standard', 'prod'])('uses the %s approval tier for a readonly close request', async tier => {
  const file = 'agents/audit/AGENT.md';
  const files = { [file]: agentTemplates[file].replace('close_policy: auto', 'close_policy: approve')
    .replace('approver_tier: standard', 'approver_tier: ' + tier) };
  const { profile } = await resolve(['delivery::audit'], {}, [jumpserver], files);
  expect(profile).toMatchObject({ readonly: true, closePolicy: 'approve' });
  const request = { ...approve, toolName: 'detent_close_issue' };
  expect(await profile.canApprove!({ ...request, userId: 20 })).toBe(false);
  expect(await profile.canApprove!(request)).toBe(tier === 'standard');
  expect(await profile.canApprove!({ ...request, userId: 40 })).toBe(true);
});
