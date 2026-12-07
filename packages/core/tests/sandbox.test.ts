import { randomBytes, randomInt } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import { mkdir, mkdtemp, writeFile, readFile, rename, rm, readdir, stat, symlink } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { git, EphemeralSandbox } from '../src/workspace/ephemeral-sandbox.js';
import { PermissionGate } from '../src/agent/permission-gate.js';
import { z } from 'zod';
import { defineExtensionTool, type ExtensionToolContext } from '../src/extensions.js';
import { createWorkspaceTools } from '../src/workspace/mcp-tools.js';
import { InMemoryDetentRepository } from './memory-repository.js';
import { loadConfig } from '../src/config.js';
import { GitLabError } from '../src/gitlab/client.js';

import { setup as mrFixture } from './mr-fixture.js';
import { SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import { WatchEngine } from '../src/orchestrator/watch-engine.js';
import { createMySqlPool, initMySqlSchema } from '../src/db/mysql.js';
import { MySqlDetentRepository } from '../src/db/repository.js';
import type { AgentRunner } from '../src/agent/runner.js';
import { bareProjects } from './bare-projects.js';
function workspace(host: EphemeralSandbox, sandbox: NonNullable<Parameters<typeof createWorkspaceTools>[1]>, session: ExtensionToolContext['session'], plan = false) {
  const tools = createWorkspaceTools(host, sandbox, session.id, plan);
  return (name: string, input: Record<string, unknown>) => {
    const tool = tools.find(tool => tool.name === name)!;
    return tool.execute(z.object(tool.schema).parse(input), { repo: host.repo, workspaceRoot: sandbox.workspaceRoot, session, permissionMode: plan ? 'plan' : 'default' });
  };
}

it('scopes referenced issue evidence to the current Hub and a verified reader', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-evidence-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'Follow-up');
  const getIssue = vi.fn(async () => ({ id: 2, iid: 5, state: 'closed' as const, title: 'Inspection', description: 'verified', labels: [] }));
  const gitlab = { ...await bareProjects(root), getIssue, listIssueNotes: async () => [
    { id: 1, internal: true, body: 'private note' }, { id: 2, system: true, body: 'assignment event' }, { id: 3, body: 'checked' },
  ] };
  const canRead = vi.fn(async () => false);
  const host = new EphemeralSandbox(loadConfig({ EPHEMERAL_ROOT: root }), repo, gitlab, undefined, canRead);
  const sandbox = await host.turnPaths();
  const tool = createWorkspaceTools(host, sandbox, session.id).find(tool => tool.name === 'detent_read_hub_issue')!;
  const read = (ids: readonly number[]) => tool.execute({ issue_iid: 5 }, {
    session, repo, workspaceRoot: sandbox.workspaceRoot, permissionMode: 'default', speakerIds: () => ids,
  });
  await expect(read([7])).rejects.toThrow('Reporter');
  canRead.mockResolvedValue(true);
  await expect(read([])).rejects.toThrow('发言人');
  expect(getIssue).not.toHaveBeenCalled();
  expect(await read([7])).toMatchObject({ iid: 5, state: 'closed', notes: [{ id: 3, body: 'checked' }] });
  expect(getIssue).toHaveBeenCalledExactlyOnceWith(1, 5);
});

it('restores two projects and binary, staged and untracked changes in another pod', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-git-'));
  try {
    const gitlab = await bareProjects(root);
    const repo = new InMemoryDetentRepository();
    const session = await repo.getOrCreateSession(1, 42, 'test');
    const host = new EphemeralSandbox(loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns') }), repo, { ...gitlab, getBranch: async () => null });
    const first = await host.prepareTurnSandbox(session);
    const plan = workspace(host, first, session, true);
    await expect(plan('detent_checkout_worktree', { project: 2, branch_name: 'feat/42' }))
      .rejects.toThrow('当前为只读/方案阶段，仅允许检出现有远端分支（如 main）阅读代码；创建新特性分支请先提交方案并等待审批。');
    const tools = workspace(host, first, session);
    for (const project of [2, 3])
      expect(await tools('detent_checkout_worktree', { project, branch_name: 'feat/42', include_revision: true }))
        .toMatchObject({ directoryName: expect.any(String), commitSha: null, protected: null });
    await expect(plan('detent_checkout_worktree', { project: 2, branch_name: 'feat/42' })).rejects.toThrow('只读');
    expect(await git(['branch', '--list', 'feat/42'], path.join(root, '2.git'), root)).toBe('');
    const [t] = await repo.listActiveWorktrees(session.id);
    const dir = await host.projectDir(first, t.directoryName);
    const cache = path.join(host.config.ephemeralRoot, '.repo-cache');
    expect((await stat(cache)).mode & 0o777).toBe(0o700);
    await expect(stat(path.join(dir, '.git/objects/info/alternates'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(path.join(dir, '.git/config'), 'utf8')).not.toContain(cache);
    const bare = await readdir(cache);
    expect(bare).toHaveLength(3);
    for (const name of bare) {
      const repo = path.join(cache, name);
      expect(await git(['rev-parse', '--is-bare-repository'], repo, root)).toBe('true\n');
      expect(await git(['show-ref', '--heads'], repo, root)).toContain('refs/heads/main');
      expect(await readFile(path.join(repo, 'config'), 'utf8')).not.toMatch(/extraheader|url\s*=/i);
    }
    await rename(cache, cache + '-offline');
    try {
      expect(await git(['fsck', '--full'], dir, first.agentHome)).toBe('');
      await writeFile(path.join(dir, 'tracked'), 'modified');
      expect(await git(['diff'], dir, first.agentHome)).toContain('+modified');
      await git(['commit', '-am', 'local edit'], dir, first.agentHome);
      expect(await git(['status', '--porcelain'], dir, first.agentHome)).toBe('');
    } finally { await rename(cache + '-offline', cache); }
    const binary = Buffer.from([0, 1, 0, 255]);
    await writeFile(path.join(dir, 'binary'), binary);
    const oversized = path.join(dir, 'oversized.bin');
    await writeFile(path.join(dir, 'compressed.bin'), Buffer.alloc(0x1000000));
    const original = randomBytes(0x1000000);
    await writeFile(oversized, original);
    await host.checkpointAndDestroySandbox(first, session.id);
    expect(await readdir(host.config.ephemeralRoot)).toEqual(['.repo-cache']);
    expect((await repo.listActiveWorktrees(session.id))[0].uncommittedDiff).toContain('GIT binary patch');
    const podB = new EphemeralSandbox(host.config, repo, gitlab);
    const next = await podB.prepareTurnSandbox(session);
    expect(next.rootDir).not.toBe(first.rootDir);
    const restored = await podB.projectDir(next, t.directoryName);
    expect(await readFile(path.join(restored, 'tracked'), 'utf8')).toBe('modified');
    expect(original.equals(await readFile(path.join(restored, 'oversized.bin')))).toBe(true);
    expect((await readFile(path.join(restored, 'compressed.bin'))).length).toBe(0x1000000);
    expect(await readFile(path.join(restored, 'binary'))).toEqual(binary);
    expect(await readFile(path.join(next.workspaceRoot, 'AGENTS.md'), 'utf8')).toBe('hub rules');
    const nextTools = workspace(podB, next, session);
    await nextTools('detent_close_worktree', { directory_name: t.directoryName });
    expect(await repo.listActiveWorktrees(session.id)).toHaveLength(1);
    await nextTools('detent_checkout_worktree', {
      project: t.targetProjectId,
      branch_name: t.branchName,
    });
    expect(await readFile(path.join(restored, 'binary'))).toEqual(binary);
    await nextTools('detent_commit_and_push', {
      directory_name: t.directoryName,
      commit_message: 'feature',
    });
    await podB.checkpointAndDestroySandbox(next, session.id);
    expect((await repo.listActiveWorktrees(session.id))[0].uncommittedDiff).toBeNull();
    expect(await readdir(host.config.ephemeralRoot)).toEqual(['.repo-cache']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

it.each([
  { branch: 'main', base: undefined },
  { branch: 'release', base: 'release' },
  { branch: 'main', base: 'release' },
])('rejects a coding turn push to $branch checked out during planning with base $base', async ({ branch, base }) => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-base-branch-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const gitlab = await bareProjects(root);
  const remote = path.join(root, '2.git');
  await git(['branch', 'release', 'main'], remote, root);
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'test');
  const host = new EphemeralSandbox(loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns') }), repo, gitlab);
  const sandbox = await host.prepareTurnSandbox(session);
  onTestFinished(() => host.destroy(sandbox));
  const plan = workspace(host, sandbox, session, true);
  await plan('detent_checkout_worktree', { project: 2, branch_name: branch, base_branch: base });
  const [tree] = await repo.listActiveWorktrees(session.id);
  const dir = await host.projectDir(sandbox, tree.directoryName);
  await writeFile(path.join(dir, 'tracked'), 'modified');
  session.permissionMode = 'default';
  session.approvalMode = 'auto';
  const gate = new PermissionGate({ config: host.config, repo, session, workspaceRoot: sandbox.workspaceRoot,
    controller: new AbortController(), speakerAuthorized: true, checkpoint: async () => {},
    channel: { createNote: async () => { throw Error('Unexpected approval'); }, syncStatusLabel: async () => {} },
    extensionTools: createWorkspaceTools(host, sandbox, session.id, false) });
  expect(await gate.preflight('mcp__detent__detent_commit_and_push', { directory_name: tree.directoryName, commit_message: 'change' }))
    .toMatchObject({ behavior: 'deny', message: expect.stringContaining('基线分支') });
  const coding = workspace(host, sandbox, session);
  await expect(coding('detent_commit_and_push', { directory_name: tree.directoryName, commit_message: 'change' }))
    .rejects.toThrow('禁止直接推送到基线分支 ' + branch);
  expect((await git(['status', '--porcelain'], dir, sandbox.agentHome)).trimEnd()).toBe(' M tracked');
  expect((await git(['rev-parse', 'refs/heads/' + branch], remote, root)).trim()).toBe(tree.lastCommitSha);
});

it('integrates commits from a shallow remote and aborts a conflicting series as a unit', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-integrate-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const projects = await bareProjects(root);
  const seed = path.join(root, 'seed');
  const source = (...args: string[]) => git(args, seed, root);
  await source('switch', '-c', 'develop');
  await writeFile(path.join(seed, 'tracked'), 'first');
  await source('commit', '-am', 'First change', '--author=Dev <dev@example.org>');
  const first = (await source('rev-parse', 'HEAD')).trim();
  await writeFile(path.join(seed, 'tracked'), 'second');
  await source('commit', '-am', 'Second change');
  await source('switch', '-c', 'alternative', 'main');
  await writeFile(path.join(seed, 'tracked'), 'incompatible');
  await source('commit', '-am', 'Conflicting change');
  await source('push', path.join(root, '2.git'), 'develop', 'alternative');
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'integrate');
  const host = new EphemeralSandbox(loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns') }), repo, projects);
  const sandbox = await host.prepareTurnSandbox(session);
  const tools = workspace(host, sandbox, session);
  await tools('detent_checkout_worktree', { project: 2, branch_name: 'feature' });
  const [tree] = await repo.listActiveWorktrees(session.id);
  const dir = await host.projectDir(sandbox, tree.directoryName);
  const integrate = (mode: string, refs: string[]) => tools('detent_git_integrate', { directory_name: tree.directoryName, mode, refs });
  const local = (...args: string[]) => git(args, dir, sandbox.agentHome).then(s => s.trim());
  const base = await local('rev-parse', 'HEAD');
  expect(await integrate('cherry-pick', [first, 'alternative'])).toMatchObject({ ok: false, conflictedFiles: ['tracked'] });
  expect(await local('rev-parse', 'HEAD')).toBe(base);
  expect(await local('status', '--porcelain')).toBe('');
  await integrate('cherry-pick', [first, 'develop']);
  const picked = await local('rev-parse', 'HEAD');
  expect(await local('log', '-2', '--format=%ae %B')).toContain('dev@example.org First change\n\n(cherry picked from commit ' + first + ')');
  expect((await repo.listActiveWorktrees(session.id))[0].lastCommitSha).toBe(base);
  for (const mode of ['revert', 'merge']) {
    expect(await integrate(mode, ['alternative'])).toEqual({ ok: false, conflictedFiles: ['tracked'] });
    expect(await local('rev-parse', 'HEAD')).toBe(picked);
    expect(await local('status', '--porcelain')).toBe('');
  }
  await integrate('revert', [picked, await local('rev-parse', 'HEAD^')]);
  expect(await readFile(path.join(dir, 'tracked'), 'utf8')).toBe('before');
  const reverted = await local('rev-parse', 'HEAD');
  await integrate('merge', ['develop']);
  expect(await local('show', '-s', '--format=%P', 'HEAD')).toBe(reverted + ' ' + (await source('rev-parse', 'develop')).trim());
  expect(await readFile(path.join(dir, 'tracked'), 'utf8')).toBe('second');
  const merged = await local('rev-parse', 'HEAD');
  await tools('detent_commit_and_push', { directory_name: tree.directoryName, commit_message: 'Publish integrated history' });
  await writeFile(path.join(dir, 'new-file'), 'pending edit');
  await host.checkpointAndDestroySandbox(sandbox, session.id);
  const restored = await host.prepareTurnSandbox(session);
  onTestFinished(() => host.destroy(restored));
  const nextDir = await host.projectDir(restored, tree.directoryName);
  expect((await git(['rev-parse', 'HEAD'], nextDir, restored.agentHome)).trim()).toBe(merged);
  expect(await readFile(path.join(nextDir, 'new-file'), 'utf8')).toBe('pending edit');
  await workspace(host, restored, session)('detent_commit_and_push', { directory_name: tree.directoryName, commit_message: 'Include pending edit' });
  expect((await git(['rev-parse', 'feature^'], path.join(root, '2.git'), root)).trim()).toBe(merged);
}, 15000);

it('projects only shared conventions from the configured Hub into MR workspaces', async ({ onTestFinished }) => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-mr-hub-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const gitlab = await bareProjects(root);
  const seed = path.join(root, 'seed');
  for (const dir of ['skills/shared', 'agents/local', '.agent']) {
    await mkdir(path.join(seed, dir), { recursive: true });
    await writeFile(path.join(seed, dir, 'guide.md'), dir);
  }
  await mkdir(path.join(seed, '.claude'));
  const permissions = { deny: ['Read(./private/**)'], ask: ['Bash(npm run publish)'] };
  await writeFile(path.join(seed, '.claude/settings.json'), JSON.stringify({ permissions: { ...permissions, allow: ['Bash'] }, env: { DEBUG: '1' } }));
  await symlink('../../tracked', path.join(seed, 'skills/shared/link'));
  await git(['add', '.'], seed, root);
  await git(['commit', '-m', 'Shared conventions'], seed, root);
  await git(['push', path.join(root, '3.git'), 'main'], seed, root);
  const repo = new InMemoryDetentRepository();
  const mr = await repo.getOrCreateSession(3, 42, 'review');
  const config = loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns'), GITLAB_HUB_PROJECT_ID: '3' });
  const host = new EphemeralSandbox(config, repo, gitlab);
  const sandbox = await host.prepareTurnSandbox(mr);
  expect(sandbox.hubPermissions).toEqual(permissions);
  expect((await readdir(sandbox.workspaceRoot)).sort()).toEqual(['.claude', 'AGENTS.md', 'CLAUDE.md', 'projects', 'skills']);
  expect(await readFile(path.join(sandbox.workspaceRoot, 'AGENTS.md'), 'utf8')).toBe('hub rules');
  expect(await readdir(path.join(sandbox.workspaceRoot, 'skills/shared'))).toEqual(['guide.md']);
  expect(await readFile(path.join(sandbox.workspaceRoot, 'skills/shared/guide.md'), 'utf8')).toBe('skills/shared');
  await host.destroy(sandbox);
});

it('fails closed when the configured MR Hub or its root permissions cannot be read', async ({ onTestFinished }) => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-mr-no-hub-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const gitlab = await bareProjects(root);
  const repo = new InMemoryDetentRepository();
  const mr = await repo.getOrCreateSession(3, 42, 'review');
  const host = new EphemeralSandbox(loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns') }), repo, gitlab);
  const getProject = vi.spyOn(gitlab, 'getProject');
  for (const status of [403, 404, 500]) {
    getProject.mockRejectedValueOnce(new GitLabError(status));
    await expect(host.prepareTurnSandbox(mr)).rejects.toThrow(String(status));
  }
  vi.spyOn(host, 'clone').mockRejectedValueOnce(Error('disk full'));
  await expect(host.prepareTurnSandbox(mr)).rejects.toThrow('disk full');
  expect(await readdir(host.config.ephemeralRoot)).toEqual([]);
});

async function turnFixture() {
  const fixture = await mrFixture();
  const session = await fixture.repo.getOrCreateSession(1, 2, 'apply');
  const run = vi.fn<AgentRunner['run']>().mockResolvedValue('verified');
  return { ...fixture, session, run };
}

it.each([
  { batch: 'human', readers: [1, 2, 3], speakers: [7], authorized: true },
  { batch: 'continuation', readers: [1, 2, 3], speakers: [7], authorized: true },
  { batch: 'system', readers: [1, 2], speakers: [], authorized: false },
  { batch: 'mixed', readers: [1, 2], speakers: [], authorized: false },
  { batch: 'hot system', readers: [1, 2], speakers: [], authorized: false },
  { batch: 'hot human', readers: [1, 2, 3], speakers: [7], authorized: true },
  { batch: 'mixed revoked', readers: [1, 2], speakers: [], authorized: false },
  { batch: 'two humans', readers: [1, 3], speakers: [8], authorized: false },
])('enforces the project, write and continuation scope for $batch', async ({ batch, readers, speakers, authorized }) => {
  const { repo, session, config, gitlab, run } = await turnFixture();
  const user = defineExtensionTool({ name: 'who', schema: {}, description: '', policy: 'readonly',
    execute: async (_input, ctx) => ctx.speakerIds!() });
  const client = { ...gitlab, hasApprovalPermission: async (project: number, user: number, level?: number) =>
    !(project === 2 && (batch === 'mixed revoked' || user === 8)) && !(user === 8 && level === undefined) };
  const worker = new SessionOrchestrator(config, repo, client, { run }, { tools: [user] });
  gitlab.listProjects.mockResolvedValue([1, 2, 3].map(id => ({ id })));
  await repo.upsertMergeRequest({ sessionId: session.id, targetProjectId: 2, targetProjectPath: 'org/project2',
    mrIid: 3, mrState: 'opened', mrWebUrl: '', mrTitle: 'review', sourceBranch: 'feature', targetBranch: 'main',
    worktreeId: null, latestPipelineId: null, latestPipelineStatus: null });
  await repo.updateSessionState(session.id, { continuationSpeakerId: 7 });
  const enqueue = (kind: 'system' | 'note', senderId?: number) => repo.enqueueSessionInbox({ sessionId: session.id,
    eventId: kind + senderId, sourceKind: kind, content: kind, senderId, continuesTurn: batch === 'continuation' });
  if (['human', 'two humans', 'mixed', 'mixed revoked', 'hot system'].includes(batch)) await enqueue('note', 7);
  if (batch === 'two humans') await enqueue('note', 8);
  if (['system', 'mixed', 'mixed revoked', 'continuation', 'hot human'].includes(batch)) await enqueue('system');
  let result;
  run.mockImplementationOnce(async ({ gate, drainInbox }) => {
    if (batch.startsWith('hot ')) {
      if (batch === 'hot human') await enqueue('note', 7);
      else await enqueue('system');
      await drainInbox!();
    }
    const projects = await gate.invokeExtension('mcp__detent__detent_list_projects', {}) as { id: number }[];
    result = { readers: projects.map(project => project.id), speakers: await gate.invokeExtension('mcp__detent__who', {}),
      write: await gate.preflight('mcp__detent__detent_create_mr', {}), saved: (await repo.getSession(session.id))?.continuationSpeakerId };
    return 'checked';
  });
  await worker.wakeSession(session, 'inbox');
  expect(result).toEqual({ readers, speakers, write: authorized ? { behavior: 'allow', updatedInput: {} } : 'manual', saved: speakers[0] ?? null });
});

it('registers a watch on issue open and resumes it with the persisted opener', async () => {
  const { repo, config, session, gitlab, run } = await turnFixture();
  const issue = { id: 1, iid: 2, title: 'watch', state: 'opened' as const, labels: [], description: '' };
  gitlab.getIssue.mockResolvedValue(issue);
  const engine = new WatchEngine({ config, repo, gitlab, wakeQueuedIssue: s => worker.wakeSession(s, 'inbox') });
  const worker: SessionOrchestrator = new SessionOrchestrator(config, repo, gitlab, { run }, {}, engine);
  run.mockImplementationOnce(async ({ gate }) => {
    await gate.invokeExtension('mcp__detent__detent_watch', { kind: 'issue', project: 2, iid: 2, reason: 'Verify result' });
    return 'waiting';
  });
  await worker.handleIssueOpened({ project: await gitlab.getProject(1), object_kind: 'issue', user: { id: 7, username: 'owner' },
    object_attributes: { ...issue, action: 'open' } });
  expect(await repo.getSession(session.id)).toMatchObject({ continuationSpeakerId: 7, status: 'IDLE' });
  expect(await repo.listSessionWatches(session.id, true)).toHaveLength(1);
  let permission;
  run.mockImplementationOnce(async ({ gate }) => {
    permission = await gate.preflight('mcp__detent__detent_create_mr', {});
    return 'verified';
  });
  await engine.handleNormalizedEvent({ kind: 'issue', project: { id: 2 }, issue: { iid: 2, assignees: [] },
    action: 'close', eventId: 'closed', summary: 'closed', raw: {} });
  expect(permission).toEqual({ behavior: 'allow', updatedInput: {} });
});

it('resolves core tool policies without touching the ephemeral root', async () => {
  const { repo, session, config, gitlab, run } = await turnFixture();
  const worker = new SessionOrchestrator(config, repo, gitlab, { run }, { resolveTurnProfile: async ({ lookupCoreToolPolicy }) => {
    expect(await lookupCoreToolPolicy!('detent_create_mr')).toBe('workspace');
    expect(await lookupCoreToolPolicy!('detent_spawn_issue')).toBe('write');
    return {};
  } });
  await worker.isExtensionToolEnabled(session, 'detent_create_mr');
  await expect(stat(config.ephemeralRoot)).rejects.toMatchObject({ code: 'ENOENT' });
});

it.each([
  ['detent_reply_mr_discussion', { project: 2, mr_iid: 3, discussion_id: 'thread', body: 'ready' }, 1],
  ['detent_merge_mr', { project: 2, mr_iid: 3, source_branch: 'feature', target_branch: 'main' }, 1],
  ['detent_spawn_issue', { project: 2, commit_sha: 'a'.repeat(40), environment: 'dev', tag: 'v1' }, 2],
  ['detent_commit_and_push', { directory_name: 'app', commit_message: 'ready' }, 2],
] as const)('hydrates only the required workspace for approved %s', async (name, input, expectedSandboxes) => {
  const { repo, session, gitlab, mr, config, run } = await turnFixture();
  const hydrated = vi.spyOn(EphemeralSandbox.prototype, 'prepareTurnSandbox');
  onTestFinished(() => hydrated.mockRestore());
  const target = { targetProjectId: 2, targetProjectPath: 'org/project2', sessionId: session.id };
  const tree = { ...target, directoryName: 'app', branchName: 'feature', baseBranch: 'main', status: 'ACTIVE' as const,
    repoHttpUrl: (await gitlab.getProject(2)).http_url_to_repo, lastCommitSha: null, uncommittedDiff: null };
  await repo.upsertWorktree(tree);
  await repo.upsertMergeRequest({ ...target, mrIid: 3, mrState: 'opened', mrWebUrl: '', mrTitle: 'review',
    sourceBranch: 'feature', targetBranch: 'main', worktreeId: null, latestPipelineId: null, latestPipelineStatus: null });
  const sha = 'a'.repeat(40);
  gitlab.getTag.mockResolvedValue({ name: 'v1', commit: { id: sha } });
  gitlab.listPipelines.mockResolvedValue([{ sha, ref: 'v1', status: 'success' }]);
  gitlab.mergeMergeRequest.mockResolvedValue({ state: 'merged', merge_commit_sha: sha });
  const api = { ...gitlab, listPipelinesBySha: async () => [], findOrCreateRoleIssue: async () => ({ id: 77, iid: 77, title: 'Deploy', description: '', state: 'opened' as const, labels: [] }),
    getMergeRequest: async () => ({ ...mr, iid: 3, state: 'opened' as const, has_conflicts: false, draft: false, changes_count: '1', head_pipeline: null }) };
  const worker = new SessionOrchestrator(config, repo, api, { run }, {
    resolveTurnProfile: () => ({ name: 'release', canBotMergeMr: async () => ({ ok: true }) }),
  });
  const card = await repo.createApprovalRequest(session.id, 'TOOL_USE', name, input);
  await repo.updateApprovalNoteId(card.id, 10);
  await repo.updateSessionState(session.id, { status: 'WAITING_TOOL' });
  await worker.handleUserIntent(1, 2, { type: 'APPROVE', username: 'dev', userId: 7, targetNoteId: 10 });
  expect(await repo.getApproval(card.id)).toMatchObject({ dispatchState: 'COMPLETED' });
  if (name === 'detent_reply_mr_discussion') expect(gitlab.createMergeRequestDiscussionNote).toHaveBeenCalledWith(2, 3, 'thread', 'ready');
  if (name === 'detent_merge_mr') expect(gitlab.mergeMergeRequest).toHaveBeenCalledOnce();
  await worker.drain();
  if (name === 'detent_spawn_issue') {
    expect(await repo.getSessionByIssue(1, 77)).toMatchObject({ continuationSpeakerId: 7, status: 'IDLE' });
    expect(run.mock.calls.some(([turn]) => turn.session.hubIssueIid === 77 && turn.prompt.includes('来源工单 #2'))).toBe(true);
  }
  expect(run).toHaveBeenCalledTimes(name === 'detent_spawn_issue' ? 2 : 1);
  expect(hydrated).toHaveBeenCalledTimes(expectedSandboxes); // The resumed agent owns the last sandbox.
});

it.runIf(process.env.DETENT_TEST_MYSQL === '1')('persists one human speaker under the lease and clears it on reset', async () => {
  const pool = createMySqlPool(loadConfig(process.env));
  try {
    await initMySqlSchema(pool);
    const repo = new MySqlDetentRepository(pool);
    const session = await repo.getOrCreateSession(randomInt(1, 2 ** 30), 1, 'principal');
    expect(session.continuationSpeakerId).toBeNull();
    await repo.acquireSessionLease(session.id, 'owner', 30);
    await repo.updateSessionState(session.id, { continuationSpeakerId: 7 }, 'owner');
    expect((await repo.getSession(session.id))?.continuationSpeakerId).toBe(7);
    await repo.resetTranscript(session.id, 'owner');
    expect((await repo.getSession(session.id))?.continuationSpeakerId).toBeNull();
    await repo.releaseSessionLease(session.id, 'owner');
  } finally { await pool.end(); }
});
