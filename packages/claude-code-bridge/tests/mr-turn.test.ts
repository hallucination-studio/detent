import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { expect, it, vi } from 'vitest';
import { git } from '../../core/src/workspace/ephemeral-sandbox.js';
import { note, opened, setup } from '../../core/tests/mr-fixture.js';
import { ClaudeCodeRunner } from '../src/runner.js';
import { turnMcpClient } from './turn-mcp-client.js';

// The SDK query is scripted in this suite, so it has no model HTTP peer.
vi.mock('../src/model-transport.js', () => ({ openModelTransport: async () => ({ url: 'http://model.invalid', close() {} }) }));
vi.mock('@anthropic-ai/claude-agent-sdk', async original => {
  const sdk = await original<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...sdk, query: vi.fn() };
});

it('checks out the assigned source, registers only MR tools, resolves a real shallow merge conflict, and pushes only the source', async () => {
  const { root, config, repo, mr, gitlab, run, send, session, decide } = await setup();
  const seed = path.join(root, 'seed');
  const remote = path.join(root, '2.git');
  for (const branch of ['feature', 'main']) {
    await git(['switch', ...(branch === 'feature' ? ['-c'] : []), branch], seed, root);
    await writeFile(path.join(seed, 'tracked'), branch);
    await git(['commit', '-am', branch], seed, root);
    await git(['push', remote, branch], seed, root);
  }
  const targetBefore = await git(['rev-parse', 'main'], remote, root);
  run.mockImplementationOnce(async t => {
    expect(t.session.permissionMode).toBe('default');
    const [tree] = await repo.listActiveWorktrees(t.session.id);
    expect(tree).toMatchObject({ branchName: 'feature', baseBranch: 'main', status: 'ACTIVE' });
    const dir = path.join(t.sandbox.workspaceRoot, 'projects', tree.directoryName);
    expect((await readdir(t.sandbox.workspaceRoot)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md', 'projects']);
    expect(t.systemPrompt).toContain('评审或修改前读取工作区 AGENTS.md 和相关 Skill。');
    for (const text of ['GitLab MR org/project2 (#2)!1 · Review me', 'project: 2', 'Read、Glob、Grep 查看 projects/' + tree.directoryName, mr.title, mr.description!, 'feature → main', '草稿：是', '合并冲突：是', 'lint', 'tracked:7', tree.directoryName])
      expect(t.systemPrompt).toContain(text);
    expect(t.systemPrompt).not.toContain('test-secret');
    for (const command of ['npm test', 'git status', 'npm run check'])
      expect(await t.gate.canUseTool('Bash', { command })).toMatchObject({ behavior: 'allow' });
    expect(decide).not.toHaveBeenCalled();
    expect(await repo.getLatestPendingApproval(t.session.id)).toBeNull();
    const allowed = ['detent_commit_and_push', 'detent_get_pipeline_status', 'detent_get_pipeline_job_log'];
    const extensions = ['detent_get_mr_diff', 'detent_list_mr_discussions', 'detent_sync_target_branch',
      'detent_ocr_review', 'detent_list_open_mrs', 'detent_update_mr', 'detent_merge_mr'];
    for (const tool of ['detent_create_mr', 'detent_close_issue', 'detent_checkout_worktree', 'detent_close_worktree', 'detent_list_projects', 'detent_create_release', 'external__run'])
      expect(await t.gate.preflight('mcp__detent__' + tool, {})).toMatchObject({ behavior: 'deny' });
    const invoke = (tool: string) => t.gate.invokeExtension('mcp__detent__' + tool, {});
    const diff = String(await invoke(extensions[0]));
    expect(Buffer.byteLength(diff)).toBeLessThanOrEqual(32 * 1024);
    expect(diff).toContain('[diff truncated]');
    expect(diff).not.toContain('test-secret');
    expect(await invoke(extensions[1])).toMatchObject([{ id: 'thread-a', notes: [{ body: 'review ***', position: { new_line: 7 } }] }]);
    const push = (directory_name: string) => t.gate.invokeExtension('mcp__detent__detent_commit_and_push', { directory_name, commit_message: 'resolve conflict' });
    const sibling = await repo.upsertWorktree({ ...tree, targetProjectId: 3, directoryName: 'other' });
    await expect(push('other')).rejects.toThrow(/MR worktree/);
    await repo.archiveWorktree(sibling.id);
    await git(['switch', '-c', 'unexpected'], dir, root);
    await expect(push(tree.directoryName)).rejects.toThrow(/source branch/);
    await git(['switch', 'feature'], dir, root);
    expect(await invoke(extensions[2])).toEqual({ merged: false, conflictedFiles: ['tracked'] });
    expect(await readFile(path.join(dir, 'tracked'), 'utf8')).toContain('<<<<<<<');
    expect(await t.gate.preflight('Edit', { file_path: path.join(dir, 'tracked') })).toMatchObject({ behavior: 'allow' });
    await writeFile(path.join(dir, 'tracked'), 'resolved');
    vi.mocked(query).mockImplementationOnce(({ options }) => (async function* () {
      const client = await turnMcpClient(options!);
      expect((await client.list()).sort()).toEqual([...allowed, ...extensions, 'detent_watch', 'detent_unwatch'].sort());
      expect(options!.tools).toContain('AskUserQuestion');
      await client.call('detent_commit_and_push', { directory_name: tree.directoryName, commit_message: 'resolve conflict' });
      yield { type: 'result', session_id: t.session.agentSessionId, subtype: 'success', result: 'ok' };
    })() as ReturnType<typeof query>);
    await new ClaudeCodeRunner(config).run(t);
    return 'CI fixed';
  });
  expect((await send(opened)).statusCode).toBe(202);
  expect((await session()).status).toBe('IDLE');
  expect(await git(['show', 'feature:tracked'], remote, root)).toBe('resolved');
  expect(await git(['rev-parse', 'main'], remote, root)).toBe(targetBefore);
  expect(await git(['rev-parse', 'feature^2'], remote, root)).toBe(targetBefore);
  expect(gitlab.updateMergeRequestNote).toHaveBeenCalledWith(2, 1, expect.any(Number),
    expect.stringMatching(/CI fixed[\s\S]*<details><summary>🔍 工具调用轨迹（1 步）[\s\S]*detent_commit_and_push[\s\S]*<\/details>/));
  expect(gitlab.syncIssueStatusLabel).not.toHaveBeenCalled();
  expect(await readdir(config.ephemeralRoot)).toEqual([]);
}, 15000);

it('batches inline review and delivers hot steering to PostToolUse, replying in each discussion', async () => {
  const { repo, config, worker, run, gitlab, session } = await setup();
  const s = await repo.getOrCreateMrSession(2, 1, 'Review');
  await repo.acquireSessionLease(s.id, 'previous', 60);
  const review = async (index: number) => {
    await worker.handleMergeRequestNote({ ...note('change ' + index), object_kind: 'note',
      object_attributes: { ...note('').object_attributes, note: 'change ' + index, type: 'DiffNote', discussion_id: 'review-' + index,
        position: { new_path: 'tracked', new_line: index } } }, 'review/' + index);
  };
  await Promise.all([1, 2, 3].map(review));
  await worker.drain();
  await repo.releaseSessionLease(s.id, 'previous');
  run.mockImplementationOnce(async t => {
    expect(t.prompt).toContain('tracked:1 change 1\n\n@dev: tracked:2 change 2\n\n@dev: tracked:3 change 3');
    await review(4);
    vi.mocked(query).mockReturnValueOnce((async function* () {
      yield { type: 'result', session_id: t.session.agentSessionId, subtype: 'success', result: 'ok' };
    })() as ReturnType<typeof query>);
    await new ClaudeCodeRunner(config).run(t);
    const hook = vi.mocked(query).mock.lastCall![0].options!.hooks!.PostToolUse![0].hooks[0];
    const result = await hook({ hook_event_name: 'PostToolUse', cwd: t.sandbox.workspaceRoot, transcript_path: '',
      session_id: t.session.agentSessionId!, tool_use_id: 'read', tool_name: 'Read', tool_input: {}, tool_response: 'ok' }, undefined, { signal: t.controller.signal });
    expect(result).toMatchObject({ hookSpecificOutput: { additionalContext: '@dev: tracked:4 change 4' } });
    return 'review addressed';
  });
  await worker.wakeSession(s, 'inbox');
  expect((await session()).status).toBe('IDLE');
  expect(run).toHaveBeenCalledOnce();
  const body = gitlab.updateMergeRequestDiscussionNote.mock.lastCall?.at(-1);
  expect(body).toMatch(/review addressed[\s\S]*<details>[\s\S]*Read[\s\S]*<\/details>/);
  for (const index of [2, 3, 4]) expect(gitlab.createMergeRequestDiscussionNote).toHaveBeenCalledWith(2, 1, 'review-' + index, String(body).split('\n\n> 💡')[0]);
});
