import { randomBytes } from 'node:crypto';
import { expect, it, onTestFinished, vi } from 'vitest';
import { mkdir, mkdtemp, writeFile, readFile, rm, readdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { git, EphemeralSandbox } from '../src/workspace/ephemeral-sandbox.js';
import { PermissionGate } from '../src/agent/permission-gate.js';
import { z } from 'zod';
import type { ExtensionToolContext } from '../src/extensions.js';
import { createWorkspaceTools } from '../src/workspace/mcp-tools.js';
import { InMemoryDetentRepository } from './memory-repository.js';
import { loadConfig } from '../src/config.js';
import { GitLabError } from '../src/gitlab/client.js';

import { bareProjects } from './bare-projects.js';
function workspace(host: EphemeralSandbox, sandbox: Parameters<typeof createWorkspaceTools>[1], session: ExtensionToolContext['session'], plan = false) {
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
  const read = (ids: (number | null)[]) => tool.execute({ issue_iid: 5 }, {
    session, repo, workspaceRoot: sandbox.workspaceRoot, permissionMode: 'default', speakerIds: () => ids,
  });
  await expect(read([7])).rejects.toThrow('Reporter');
  canRead.mockResolvedValue(true);
  await expect(read([null])).rejects.toThrow('发言人');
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
    await writeFile(path.join(dir, 'tracked'), 'modified');
    await git(['add', 'tracked'], dir, first.agentHome);
    const binary = Buffer.from([0, 1, 0, 255]);
    await writeFile(path.join(dir, 'binary'), binary);
    const oversized = path.join(dir, 'oversized.bin');
    await writeFile(path.join(dir, 'compressed.bin'), Buffer.alloc(0x1000000));
    const original = randomBytes(0x1000000);
    await writeFile(oversized, original);
    await host.checkpointAndDestroySandbox(first, session.id);
    expect(await readdir(host.config.ephemeralRoot)).toEqual([]);
    expect((await repo.listActiveWorktrees(session.id))[0].uncommittedDiff).toContain('Detent-Chunked ');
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
    expect(await readdir(host.config.ephemeralRoot)).toEqual([]);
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
  session.approvalMode = 'turbo';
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
  expect((await repo.listActiveWorktrees(session.id))[0].lastCommitSha).toBe(picked);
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
