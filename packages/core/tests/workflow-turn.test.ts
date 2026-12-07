import { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { defineExtensionTool, GitLabClient, loadConfig, SessionOrchestrator } from '../src/index.js';
import type { TurnInput } from '../src/agent/runner.js';
import { EphemeralSandbox, git } from '../src/workspace/ephemeral-sandbox.js';
import { InMemoryDetentRepository } from './memory-repository.js';
import { bareProjects } from './bare-projects.js';

it('publishes the original label failure even when the failure label update also fails', async () => {
  const config = loadConfig({ DETENT_SECRET_API: 'private-test-token' });
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 2, 'issue');
  const gitlab = new GitLabClient(config);
  vi.spyOn(gitlab, 'getRepositoryFile').mockResolvedValue(null);
  const note = vi.spyOn(gitlab, 'createIssueNote').mockResolvedValue({ id: 1 });
  vi.spyOn(gitlab, 'syncIssueStatusLabel').mockRejectedValueOnce(Error('original label error'))
    .mockRejectedValue(Error('secondary private-test-token'));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  await new SessionOrchestrator(config, repo, gitlab, { run: vi.fn() }).resumeSession(session.id, 'start');
  expect(note.mock.lastCall?.[2]).toContain('original label error');
  expect(log).toHaveBeenCalledWith('[detent:turn-error-label] secondary ***');
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'FAILED', lockedByPod: null });
});

it('posts only redacted preflight guidance and preserves the stored permission mode', async () => {
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 2, 'issue');
  await repo.updateSessionState(session.id, { permissionMode: 'plan' });
  const config = loadConfig({});
  const client = new GitLabClient(config);
  vi.spyOn(client, 'getRepositoryFile').mockResolvedValue(null);
  const note = vi.spyOn(client, 'createIssueNote').mockResolvedValue({ id: 1 });
  const sync = vi.spyOn(client, 'syncIssueStatusLabel').mockResolvedValue();
  const prepare = vi.spyOn(EphemeralSandbox.prototype, 'prepareTurnSandbox');
  const run = vi.fn();
  try {
    const orchestrator = new SessionOrchestrator(config, repo, client, { run }, {
      resolveTurnProfile: () => ({ blockedMessage: '请配置 https://oauth2:secret@git/group/app' }),
    });
    await orchestrator.resumeSession(session.id, 'continue', { permissionMode: 'default' });
    expect(note.mock.calls).toEqual([[1, 2, '请配置 https://oauth2:***@git/group/app\n\n> 💡 发送 `/help` 可随时查看当前工作区的能力与指令。']]);
    expect(sync.mock.calls).toEqual([[1, 2, 'IDLE']]);
    expect(await repo.getSession(session.id)).toMatchObject({
      status: 'IDLE', permissionMode: 'plan', agentSessionId: null, activeNoteId: null, lockedByPod: null,
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  } finally {
    prepare.mockRestore();
  }
});

it('mounts Hub playbooks without symlinks and protects only root governance paths', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-workflow-'));
  try {
    const projects = await bareProjects(root);
    const seed = path.join(root, 'seed');
    await mkdir(path.join(seed, 'skills/release'), { recursive: true });
    await writeFile(path.join(seed, 'skills/release/SKILL.md'), '# Procedure');
    await symlink('../../AGENT.md', path.join(seed, 'skills/release/linked.md'));
    await mkdir(path.join(seed, '.claude/agents'), { recursive: true });
    await writeFile(path.join(seed, '.claude/agents/reviewer.md'), '# Review');
    await writeFile(path.join(seed, 'AGENTS.md'), 'canonical rules');
    await mkdir(path.join(seed, 'skills/second'));
    await writeFile(path.join(seed, 'skills/second/resource.txt'), 'additional skill resource');
    await git(['add', '.'], seed, root);
    await git(['commit', '-m', 'Add workflow'], seed, root);
    await git(['push', path.join(root, '1.git'), 'main'], seed, root);

    const config = loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns') });
    const gitlab = {
      ...projects, createIssueNote: vi.fn().mockResolvedValue({ id: 1 }), updateIssueNote: vi.fn(),
      syncIssueStatusLabel: vi.fn(), hasApprovalPermission: vi.fn(), getIssue: vi.fn(),
    };
    const repo = new InMemoryDetentRepository();
    const session = await repo.getOrCreateSession(1, 2, 'workflow');
    const tool = defineExtensionTool({ name: 'inspect', policy: 'readonly', description: 'Inspect', schema: {}, execute: vi.fn() });
    const runner = { async run({ gate, sandbox }: TurnInput) {
      expect([...gate.extensionTools.values()].map(tool => tool.name).sort()).toEqual([
        'base', 'detent_checkout_worktree', 'detent_close_worktree', 'detent_commit_and_push', 'detent_create_mr',
        'detent_get_mr_diff', 'detent_get_pipeline_job_log', 'detent_get_pipeline_status', 'detent_git_integrate', 'detent_list_mr_discussions', 'detent_list_projects', 'detent_merge_mr', 'detent_ocr_review', 'detent_read_hub_issue', 'detent_reply_mr_discussion', 'detent_spawn_issue', 'detent_sync_branch', 'detent_update_mr', 'inspect',
      ]);
      const workspace = sandbox.workspaceRoot;
      expect(await readdir(path.join(workspace, 'skills/release'))).toEqual(['SKILL.md']);
      expect(await readFile(path.join(workspace, 'AGENTS.md'), 'utf8')).toBe('canonical rules');
      expect(await readFile(path.join(workspace, 'CLAUDE.md'), 'utf8')).toBe('canonical rules');
      expect(await readFile(path.join(workspace, '.claude/agents/reviewer.md'), 'utf8')).toBe('# Review');
      expect(await readFile(path.join(workspace, '.claude/skills/second/resource.txt'), 'utf8')).toBe('additional skill resource');
      expect(await readFile(path.join(workspace, 'skills/release/SKILL.md'), 'utf8')).toBe('# Procedure');
      await symlink('.', path.join(workspace, 'alias'));
      for (const file_path of ['AGENTS.md', 'CLAUDE.md', '.claude/skills/release/SKILL.md', '.claude/agents/reviewer.md', 'AGENT.md', 'notify.json', 'capabilities.json', 'alias/CapAbilities.json', 'skills/release/SKILL.md', 'Agents/new.md', 'agent.MD', 'alias/Agents/new.md']) {
        for (const action of ['Edit', 'Write'])
          expect(await gate.preflight(action, { file_path }), file_path).toMatchObject({ behavior: 'deny' });
        expect(await gate.preflight('Read', { file_path }), file_path).toMatchObject({ behavior: 'allow' });
      }
      const directory = await gate.invokeExtension('mcp__detent__detent_checkout_worktree', { project: 1, branch_name: 'main' });
      for (const file_path of ['AGENT.md', 'workflows/ci.yml', 'notify.json', 'capabilities.json'].map(name => 'projects/' + directory + '/' + name))
        expect(await gate.preflight('Write', { file_path }), file_path).toMatchObject({ behavior: 'allow' });
      return 'verified';
    } };
    const orchestrator = new SessionOrchestrator(config, repo, gitlab, runner, {
      tools: [{ ...tool, name: 'base' }],
      capabilities: [
        { name: 'enabled', enabled: true, tools: [tool] },
        { name: 'disabled', enabled: false, tools: [{ ...tool, name: 'excluded' }] },
      ],
    });
    await orchestrator.resumeSession(session.id, 'verify', { permissionMode: 'default' });
    expect(gitlab.updateIssueNote.mock.lastCall?.[3]).toContain('verified');
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE' });
    expect(await readdir(config.ephemeralRoot)).toEqual(['.repo-cache']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('honors an explicit plan for a unified change and keeps ordinary diagnostic replies idle', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-unified-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const repo = new InMemoryDetentRepository();
  const config = loadConfig({ EPHEMERAL_ROOT: root, DETENT_SECRET_PRIVATE: 'server-only-value' });
  const gitlab = { ...await bareProjects(root), createIssueNote: vi.fn(async () => ({ id: 7 })),
    updateIssueNote: vi.fn(), syncIssueStatusLabel: vi.fn(), getIssue: vi.fn(), hasApprovalPermission: vi.fn(async () => true) };
  const run = vi.fn<((turn: TurnInput) => Promise<string>)>();
  const pod = new SessionOrchestrator(config, repo, gitlab, { run });
  const session = await repo.getOrCreateSession(1, 2, 'Inspect service');
  const actor = { username: 'dev', userId: 7 };
  run.mockResolvedValueOnce('Service is healthy.');
  await pod.resumeSession(session.id, 'inspect');
  expect(await repo.getLatestPendingApproval(session.id)).toBeNull();
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE' });

  run.mockImplementationOnce(async ({ gate, sandbox }) => {
    const plans = path.join(sandbox.agentHome, '.agent', 'plans');
    await mkdir(plans, { recursive: true });
    expect(await gate.preflight('Write', { file_path: path.join(plans, 'draft.md') })).toMatchObject({ behavior: 'allow' });
    await symlink(path.join(sandbox.workspaceRoot, 'AGENTS.md'), path.join(plans, 'redirect.md'));
    expect(await gate.preflight('Edit', { file_path: path.join(plans, 'redirect.md') })).toMatchObject({ behavior: 'deny' });
    for (const name of ['Write', 'Edit', 'mcp__detent__detent_commit_and_push', 'mcp__detent__detent_create_mr', 'Bash'])
      expect(await gate.preflight(name, { command: 'touch file', file_path: 'file' }))
        .toMatchObject({ behavior: 'deny', message: expect.stringContaining('ExitPlanMode') });
    expect(await gate.canUseTool('ExitPlanMode', { plan: 'server-only-value' })).toMatchObject({ behavior: 'deny', message: expect.stringContaining('凭证') });
    expect(await gate.preflight('ExitPlanMode', {})).toMatchObject({ behavior: 'deny' });
    const draft = path.join(plans, 'draft.md');
    for (const body of [' '.repeat(12), 'x'.repeat(16001), 'server-only-value']) {
      await writeFile(draft, body);
      expect(await gate.preflight('ExitPlanMode', {})).toMatchObject({ behavior: 'deny' });
    }
    await writeFile(draft, 'Change the config and run tests.');
    await writeFile(path.join(plans, 'empty.md'), '');
    await expect(gate.canUseTool('ExitPlanMode', {}))
      .rejects.toMatchObject({ approval: { approvalType: 'PLAN' } });
    return 'Waiting for review.';
  });
  await pod.handleUserIntent(1, 2, { ...actor, type: 'PLAN', comment: 'Fix config' });
  const card = await repo.getLatestPendingApproval(session.id);
  expect(card).toMatchObject({ approvalType: 'PLAN', toolInput: {} });
  expect(gitlab.updateIssueNote.mock.lastCall?.[3]).toContain('Change the config and run tests.');
  expect(gitlab.updateIssueNote.mock.lastCall?.[3]).not.toContain('Waiting for review.');
  run.mockImplementationOnce(async ({ gate }) => {
    expect(await gate.canUseTool('ExitPlanMode', { plan: 'Another plan' })).toMatchObject({ behavior: 'deny' });
    const directory = await gate.invokeExtension('mcp__detent__detent_checkout_worktree', { project: 1, branch_name: 'main' });
    expect(await gate.preflight('Edit', { file_path: 'projects/' + directory + '/config' })).toMatchObject({ behavior: 'allow' });
    return 'Implemented.';
  });
  await pod.handleUserIntent(1, 2, { ...actor, type: 'APPROVE', targetNoteId: card!.gitlabNoteId! });
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE', permissionMode: 'default' });
  run.mockImplementationOnce(async () => {
    await pod.handleUserIntent(1, 2, { ...actor, type: 'PROMPT', comment: 'Include rollout checks' });
    return 'First draft';
  }).mockImplementationOnce(async ({ gate }) => { await gate.canUseTool('ExitPlanMode', { plan: 'A specifically requested plan.' }); return ''; });
  await pod.handleUserIntent(1, 2, { ...actor, type: 'PLAN' });
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'WAITING_PLAN' });
  expect(gitlab.updateIssueNote.mock.lastCall?.[3]).toContain('A specifically requested plan.');
});
