import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { EphemeralSandbox, git } from '../src/workspace/ephemeral-sandbox.js';
import { createMrTools } from '../src/workspace/mr-tools.js';
import { GitLabClient, type LiveMr } from '../src/gitlab/client.js';
import { setup } from './mr-fixture.js';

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
  const session = await repo.getOrCreateMrSession(2, 1, mr.title);
  const sandbox = await host.prepareTurnSandbox(session);
  vi.stubEnv('PATH', root + path.delimiter + process.env.PATH);
  try {
    const tree = await host.ensureMrWorktree(sandbox, session.id, { sourceProjectId: 3, sourceBranch: 'feature', targetBranch: 'main' });
    const tool = createMrTools(gitlab, mr, host, sandbox, tree).find(t => t.name === 'detent_ocr_review')!;
    const ctx = { session, repo, permissionMode: session.permissionMode, workspaceRoot: sandbox.workspaceRoot };
    const result = await tool.execute({ blocking_severities: ['medium'] }, ctx);
    const message = [base, '.opencodereview/rule.json', 'tracked', '[Target Repo]', 'repository', '', '[Hub Project]', 'target project', '', '[Hub Global]', 'global'].join('\n');
    expect(result).toMatchObject({ status: 'BLOCKED', findings: [{ message }], blockingFindings: [{ message }] });
    expect(await tool.execute({ base_ref: base, head_ref: 'HEAD' }, ctx)).toMatchObject({ status: 'PASSED', blockingFindings: [] });
    expect(await tool.execute({ base_ref: 'missing-ref' }, ctx)).toMatchObject({ status: 'ERROR', error: expect.any(String), findings: [], blockingFindings: [] });
  } finally {
    vi.unstubAllEnvs();
    await host.checkpointAndDestroySandbox(sandbox, session.id);
  }
}, 15_000);

it('scopes MR edits and refuses a production rename, a live retarget, incomplete diffs and an unready head before merging', async () => {
  const { gitlab, mr, config, repo } = await setup(false);
  const current: LiveMr = { ...mr, changes_count: '1', has_conflicts: false, head_pipeline: null };
  const neighbor = { ...current, iid: 2, title: 'Another MR' };
  let diffs = [{ old_path: 'env/prod.yaml', new_path: 'env/test.yaml', diff: '' }];
  const api = new GitLabClient(config, async (url, init) => {
    const { pathname, searchParams } = new URL(String(url));
    const endpoint = '/api/v4/projects/2/merge_requests';
    if (pathname === endpoint) return Response.json([current, neighbor].filter(m => m.state === 'opened' &&
      m.target_branch === searchParams.get('target_branch') && m.labels?.includes(searchParams.get('labels')!)));
    if (pathname === endpoint + '/1/diffs') return Response.json(diffs);
    if (pathname === endpoint + '/1/merge') {
      const input = JSON.parse(String(init?.body));
      if (input.sha !== current.sha) return new Response(null, { status: 409 });
      current.state = 'merged';
      return Response.json({ state: current.state, sha: input.sha, squash_commit_sha: input.squash ? 'squashed' : null });
    }
    if (pathname !== endpoint + '/1') throw Error('Unexpected MR target ' + pathname);
    if (init?.method === 'PUT') {
      const { title, target_branch, add_labels } = JSON.parse(String(init.body));
      Object.assign(current, { title, target_branch, labels: add_labels.split(',') });
    }
    return Response.json(current);
  });
  const host = new EphemeralSandbox(config, repo, gitlab);
  const session = await repo.getOrCreateMrSession(2, 1, mr.title);
  const sandbox = await host.prepareTurnSandbox(session);
  try {
    const tree = await host.ensureMrWorktree(sandbox, session.id, { sourceProjectId: 2, sourceBranch: 'feature', targetBranch: 'main' });
    const tools = createMrTools(api, mr, host, sandbox, tree);
    const ctx = { session, repo, permissionMode: session.permissionMode, workspaceRoot: sandbox.workspaceRoot };
    const merge = tools.find(t => t.name === 'detent_merge_mr')!;
    const update = tools.find(t => t.name === 'detent_update_mr')!;
    const list = tools.find(t => t.name === 'detent_list_open_mrs')!;
    expect(await merge.guard!({}, ctx)).toMatchObject({ ok: false, reason: expect.stringContaining('生产') });
    diffs = [{ old_path: 'app.ts', new_path: 'app.ts', diff: '' }];
    expect(await merge.guard!({}, ctx)).toEqual({ ok: true });
    await update.execute({ title: 'Retarget', target_branch: 'Production', add_labels: 'ready' }, ctx);
    expect(await merge.guard!({}, ctx)).toMatchObject({ ok: false, reason: expect.stringContaining('生产') });
    await expect(merge.execute({}, ctx)).rejects.toThrow('生产');
    expect(await list.execute({ target_branch: 'Production', label: 'ready' }, ctx)).toMatchObject([{ iid: 1, title: 'Retarget' }]);
    current.target_branch = 'main';
    current.changes_count = '2';
    await expect(merge.execute({}, ctx)).rejects.toThrow('完整');
    current.changes_count = '1';
    current.head_pipeline = { id: 11, ref: 'feature', status: 'pending' };
    await expect(merge.execute({}, ctx)).rejects.toThrow('流水线');
    expect(current.state).toBe('opened');
    current.sha = 'new-head';
    current.head_pipeline.status = 'success';
    expect(await merge.execute({ squash: true }, ctx)).toMatchObject({ state: 'merged', sha: 'new-head', squash_commit_sha: 'squashed' });
    expect(neighbor.state).toBe('opened');
  } finally {
    await host.checkpointAndDestroySandbox(sandbox, session.id);
  }
});
