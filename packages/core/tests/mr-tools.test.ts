import { PermissionGate } from '../src/agent/permission-gate.js';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { EphemeralSandbox, git } from '../src/workspace/ephemeral-sandbox.js';
import { createMrTools } from '../src/workspace/mr-tools.js';
import { createWorkspaceTools } from '../src/workspace/mcp-tools.js';
import { createRelayTools } from '../src/workspace/relay-tools.js';
import { type LiveMr } from '../src/gitlab/client.js';
import { setup } from './mr-fixture.js';

function register(repo: Awaited<ReturnType<typeof setup>>['repo'], sessionId: string, mr: LiveMr) {
  return repo.upsertMergeRequest({ sessionId, worktreeId: null, targetProjectId: mr.target_project_id, targetProjectPath: 'org/project2',
    mrIid: mr.iid, mrTitle: mr.title, mrWebUrl: mr.web_url, sourceBranch: mr.source_branch, targetBranch: mr.target_branch,
    mrState: mr.state, latestPipelineId: null, latestPipelineStatus: null });
}

it('looks up a full commit SHA and returns the global pipeline ID and jobs', async () => {
  const { gitlab, config, repo } = await setup();
  const sha = 'a'.repeat(40);
  const session = await repo.getOrCreateSession(1, 2, 'Release');
  const listPipelinesBySha = vi.fn().mockResolvedValue([{ id: 75, sha, ref: 'main', status: 'success' }]);
  const host = new EphemeralSandbox(config, repo, { ...gitlab, listPipelinesBySha });
  const tool = createWorkspaceTools(host, undefined, session.id, true).find(t => t.name === 'detent_get_pipeline_status')!;
  for (const input of [{ sha }, { ref_or_mr_iid: sha }]) {
    expect(await tool.execute({ project: 2, ...input }, { session, repo, workspaceRoot: '', permissionMode: session.permissionMode }))
      .toMatchObject({ pipelineId: 75, jobs: [{ id: 33 }] });
  }
  expect(listPipelinesBySha).toHaveBeenCalledWith(2, sha);
  expect(gitlab.listPipelines).not.toHaveBeenCalled();
});

it('allows repeated edits to registered open MRs in auto', async () => {
  const { root, config, repo, gitlab, mr } = await setup();
  const session = await repo.getOrCreateSession(1, 2, 'Review');
  const host = new EphemeralSandbox(config, repo, gitlab);
  const tools = createMrTools(host, { workspaceRoot: root, rootDir: root, agentHome: root }, session.id);
  const gate = new PermissionGate({ config, repo, session, gitlab, workspaceRoot: root,
    extensionTools: tools, controller: new AbortController(), checkpoint: vi.fn(), speakerAuthorized: true });
  session.approvalMode = 'auto';
  const target = { project: mr.target_project_id, mr_iid: mr.iid };
  const args = { ...target, discussion_id: 'thread-a', body: '已修复' };
  const reply = 'mcp__detent__detent_reply_mr_discussion';
  await expect(gate.invokeExtension(reply, args)).rejects.toThrow('登记');
  await register(repo, session.id, mr);
  mr.target_branch = 'prod';
  expect(await gate.preflight(reply, args)).toMatchObject({ behavior: 'allow' });
  mr.target_branch = 'main';
  await gate.invokeExtension(reply, args);
  expect(gitlab.createMergeRequestDiscussionNote).toHaveBeenCalledWith(target.project, mr.iid, 'thread-a', '已修复');
  gitlab.updateMergeRequest.mockResolvedValue({ iid: mr.iid, title: '已核验' });
  await gate.invokeExtension('mcp__detent__detent_update_mr', { ...target, title: '已核验' });
  expect(gitlab.updateMergeRequest).toHaveBeenCalledOnce();
  expect(await repo.getLatestApproval(session.id)).toBeNull();
  expect(await gate.preflight(reply, args)).toMatchObject({ behavior: 'allow' });
  mr.state = 'closed';
  await expect(gate.invokeExtension(reply, args)).rejects.toThrow('开放');
  expect(gitlab.createMergeRequestDiscussionNote).toHaveBeenCalledTimes(1);
});

it('reviews the fork head against its actual merge base using all three rule layers', async () => {
  const { root, gitlab, mr, repo, config } = await setup();
  mr.source_project_id = 3;
  const seed = path.join(root, 'seed');
  const local = (...args: string[]) => git(args, seed, root);
  const base = (await local('rev-parse', 'HEAD')).trim();
  await local('checkout', '-b', 'feature');
  await mkdir(path.join(seed, '.opencodereview'));
  await writeFile(path.join(seed, '.opencodereview/rule.json'), JSON.stringify({ rules: [{ path: 'tracked', rule: 'repository' }] }));
  await writeFile(path.join(seed, 'tracked'), 'feature change');
  await local('add', '.');
  await local('commit', '-m', 'feature');
  await local('push', path.join(root, '3.git'), 'feature');
  await local('checkout', 'main');
  await local('commit', '--allow-empty', '-m', 'target advanced');
  await local('push', path.join(root, '2.git'), 'main');

  gitlab.listMergeRequestDiffs.mockResolvedValue([{ old_path: 'tracked', new_path: 'tracked', diff: '' }]);
  gitlab.getRepositoryFile.mockImplementation(async (_project, file) => {
    const rule = file === 'workflows/ocr/projects/org/project2.json' ? 'target project' : file === 'workflows/ocr/global-rule.json' ? 'global' : '';
    return rule ? JSON.stringify({ rules: [{ path: '*', rule }] }) : null;
  });
  await writeFile(path.join(root, 'ocr'), '#!' + process.execPath + '\n' + `
    const { readFileSync } = require('node:fs');
    const { execFileSync } = require('node:child_process');
    const arg = name => process.argv[process.argv.indexOf(name) + 1];
    const rules = JSON.parse(readFileSync(arg('--rule'))).rules;
    const files = execFileSync('git', ['diff', '--name-only', arg('--from'), arg('--to')], {cwd: arg('--repo'), encoding: 'utf8'});
    console.log(JSON.stringify([{severity: 'medium', message: [arg('--from'), files.trim(), rules[0].rule].join('\\n')}]));
  `, { mode: 0o700 });
  const host = new EphemeralSandbox(config, repo, gitlab);
  const session = await repo.getOrCreateSession(1, 1, mr.title);
  const sandbox = await host.prepareTurnSandbox(session);
  vi.stubEnv('PATH', root + path.delimiter + process.env.PATH);
  try {
    await register(repo, session.id, mr);
    const tool = createMrTools(host, sandbox, session.id).find(t => t.name === 'detent_ocr_review')!;
    const args = { project: 2, mr_iid: mr.iid };
    const ctx = { session, repo, permissionMode: session.permissionMode, workspaceRoot: sandbox.workspaceRoot };
    const result = await tool.execute({ ...args, blocking_severities: ['medium'] }, ctx);
    const message = [base, '.opencodereview/rule.json', 'tracked', '[Target Repo]', 'repository', '', '[Hub Project]', 'target project', '', '[Hub Global]', 'global'].join('\n');
    expect(result).toMatchObject({ status: 'BLOCKED', findings: [{ message }], blockingFindings: [{ message }] });
    expect(await tool.execute({ ...args, base_ref: base, head_ref: 'HEAD' }, ctx)).toMatchObject({ status: 'PASSED', blockingFindings: [] });
    expect(await tool.execute({ ...args, base_ref: 'missing-ref' }, ctx)).toMatchObject({ status: 'ERROR', error: expect.any(String), findings: [], blockingFindings: [] });
  } finally {
    vi.unstubAllEnvs();
    await host.checkpointAndDestroySandbox(sandbox, session.id);
  }
}, 15_000);

it('refuses stale branch approvals, unsafe renames, incomplete diffs and a green pipeline for an old SHA', async () => {
  const { gitlab, mr, config, repo } = await setup(false);
  const live: LiveMr = { ...mr, changes_count: '1', has_conflicts: false, head_pipeline: null };
  const pipelines = vi.fn().mockResolvedValue([]);
  const api = { ...gitlab, getMergeRequest: async () => live, listPipelinesBySha: pipelines,
    mergeMergeRequest: vi.fn().mockResolvedValue({ state: 'merged', merge_commit_sha: 'merged', sha: live.sha }) };
  const host = new EphemeralSandbox(config, repo, api);
  const session = await repo.getOrCreateSession(1, 10, 'Review');
  const sandbox = await host.prepareTurnSandbox(session);
  try {
    await register(repo, session.id, mr);
    const tool = createMrTools(host, sandbox, session.id, async () => ({ ok: true })).find(t => t.name === 'detent_merge_mr')!;
    const ctx = { session, repo, permissionMode: session.permissionMode, workspaceRoot: sandbox.workspaceRoot };
    const input = { project: 2, mr_iid: mr.iid, source_branch: mr.source_branch, target_branch: mr.target_branch };
    const invoke = () => tool.execute(input, ctx);
    live.target_branch = 'other';
    await expect(invoke()).rejects.toThrow('快照');
    live.target_branch = mr.target_branch;
    gitlab.listMergeRequestDiffs.mockResolvedValue([{ old_path: 'production/app.yaml', new_path: 'app.yaml', diff: '' }]);
    await expect(invoke()).rejects.toThrow('生产');
    gitlab.listMergeRequestDiffs.mockResolvedValue([{ old_path: 'app.ts', new_path: 'app.ts', diff: '' }]);
    live.changes_count = '2';
    await expect(invoke()).rejects.toThrow('完整');
    live.changes_count = '1';
    await expect(tool.execute(input, { ...ctx, session: { ...session, sourceKey: 'project/2/branch-promote' } })).rejects.toThrow('流水线');
    live.head_pipeline = { id: 2, ref: mr.source_branch, sha: 'stale', status: 'success' };
    await expect(invoke()).rejects.toThrow('流水线');
    live.head_pipeline.sha = live.sha;
    pipelines.mockResolvedValueOnce([{ ...live.head_pipeline, status: 'running' }]);
    await expect(invoke()).rejects.toThrow('流水线');
    expect(api.mergeMergeRequest).not.toHaveBeenCalled();
    pipelines.mockResolvedValue([live.head_pipeline]);
    api.mergeMergeRequest.mockResolvedValueOnce({ state: 'merged', merge_commit_sha: null, squash_commit_sha: 'squashed', sha: live.sha });
    expect(await invoke()).toMatchObject({ merged: true, mergeCommitSha: 'squashed' });
    expect(api.mergeMergeRequest).toHaveBeenCalledExactlyOnceWith(2, mr.iid, live.sha, undefined);
  } finally { await host.destroy(sandbox); }
});

it.each(['success', 'running', 'failed'])('handles a current-SHA pipeline reaching %s', async status => {
  const { gitlab, mr, config, repo } = await setup(false);
  const session = await repo.getOrCreateSession(1, 10, 'Deploy');
  await register(repo, session.id, mr);
  const start = Date.now();
  const pipeline = () => ({ ...mr.head_pipeline, sha: mr.sha, status: Date.now() >= start + 2000 ? status : 'running' });
  const api = { ...gitlab, getMergeRequest: async () => ({ ...mr, changes_count: '1', has_conflicts: false, head_pipeline: pipeline() }),
    listPipelinesBySha: async () => [pipeline()] };
  api.mergeMergeRequest.mockResolvedValue({ state: 'merged', merge_commit_sha: 'green' });
  const host = new EphemeralSandbox(config, repo, api);
  const merge = createMrTools(host, undefined, session.id, async () => ({ ok: true }))[0];
  const registerWatches = vi.fn().mockResolvedValue({ watching: true, supersededCount: 1, activeWatchCount: 2 });
  const ctx = { session, repo, workspaceRoot: '', permissionMode: session.permissionMode, watchEngine: { registerWatches } };
  const call = merge.execute({ project: 2, mr_iid: mr.iid, source_branch: mr.source_branch, target_branch: mr.target_branch, environment: 'dev' }, ctx);
  if (status === 'failed') await expect(call).rejects.toThrow('failed');
  else expect(await call).toMatchObject(status === 'success' ? { merged: true, mergeCommitSha: 'green' }
    : { merged: false, pendingPipelineId: mr.head_pipeline.id, status: 'running', watching: true, asyncCallback: true, supersededCount: 1, activeWatchCount: 2 });
  expect(api.mergeMergeRequest).toHaveBeenCalledTimes(status === 'success' ? 1 : 0);
  if (status === 'running') expect(registerWatches).toHaveBeenCalledWith(ctx, expect.objectContaining({ project: 2, iid: mr.head_pipeline.id, kind: 'pipeline' }));
}, 15000);

it('syncs only the clean remote merge tree, preserves both ordered parents and rejects stale tips', async () => {
  const { root, config, repo, gitlab } = await setup();
  const seed = path.join(root, 'seed');
  const remote = path.join(root, '2.git');
  const local = (...args: string[]) => git(args, seed, root);
  const readRef = async (ref: string) => (await git(['rev-parse', ref], remote, root)).trim();
  await local('checkout', '-b', 'develop');
  await writeFile(path.join(seed, 'dev-only'), 'develop');
  await local('add', '.');
  await local('commit', '-m', 'develop work');
  await local('push', remote, 'develop');
  await local('checkout', 'main');
  await writeFile(path.join(seed, 'main-only'), 'human merge');
  await local('add', '.');
  await local('commit', '-m', 'human work');
  await local('push', remote, 'main');
  const main = await readRef('main'), develop = await readRef('develop');
  const session = await repo.getOrCreateSession(1, 11, 'backflow', 'project/2/branch-sync');
  const getBranch = vi.fn(async (_id: number, ref: string) => ({ protected: ref === 'main', commit: { id: await readRef(ref) } }));
  const host = new EphemeralSandbox(config, repo, { ...gitlab, getBranch });
  const sandbox = await host.prepareTurnSandbox(session);
  try {
    const sync = createRelayTools(host, sandbox)[0];
    const ctx = { session, repo, workspaceRoot: sandbox.workspaceRoot, profileName: 'branch-sync', permissionMode: session.permissionMode };
    const args = { project: 2, main_sha: main, develop_sha: develop };
    expect(await sync.guard!(args, ctx)).toMatchObject({ ok: true });
    expect(await sync.guard!({ ...args, project: 3 }, ctx)).toMatchObject({ ok: false });
    await expect(sync.execute({ ...args, main_sha: develop }, ctx)).rejects.toThrow('分支已移动');
    expect(await readRef('develop')).toBe(develop);
    await sync.execute(args, ctx);
    expect(await readRef('develop^1')).toBe(develop);
    expect(await readRef('develop^2')).toBe(main);
    expect(await git(['ls-tree', '--name-only', 'develop'], remote, root)).toBe('AGENT.md\ndev-only\nmain-only\ntracked\n');
    await expect(sync.execute(args, ctx)).rejects.toThrow('分支已移动');
  } finally { await host.destroy(sandbox); }
}, 30000);
