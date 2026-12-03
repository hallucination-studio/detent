import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it, expect, onTestFinished, vi } from 'vitest';
import { ToolTrace } from '../src/agent/tool-trace.js';
import { configuredSecrets, redactGitUrl, workspacePathFilter } from '../src/gitlab/redact.js';
import { createMrChannel } from '../src/orchestrator/channel.js';
import { stripBotMention, hasBotMention, parseNoteIntent, parseEmojiIntent } from '../src/gitlab/command-parser.js';
import { GitLabClient } from '../src/gitlab/client.js';
import {
  escapeTableCell,
  formatUserError,
  NoteStreamer,
  renderSummary,
  describePlan, describeTool, renderInteraction,
} from '../src/gitlab/note-streamer.js';
import { loadConfig } from '../src/config.js';
import { createWebhookApp } from '../src/gitlab/webhook.js';

const actor = { username: 'dev', userId: 7 };
it('filters bot and unsupported events before dispatching validated webhook data', async () => {
  const submit = vi.fn();
  const app = createWebhookApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'test' }), { isBotUser: id => id === 99 }, submit);
  const post = (payload: object) => app.inject({
    method: 'POST', url: '/webhooks/gitlab', headers: { 'x-gitlab-token': 'test' }, payload,
  });
  try {
    expect((await post({ object_kind: 'issue', user: { id: 99 } })).statusCode).toBe(200);
    const unhandled = await post({ object_kind: 'push' });
    expect(unhandled.statusCode).toBe(200);
    expect(unhandled.json()).toEqual({ ignored: true });
    expect((await post({ object_kind: 'pipeline' })).statusCode).toBe(400);
    expect(submit).not.toHaveBeenCalled();
    const event = { object_kind: 'pipeline', project: { id: 1 }, object_attributes: { id: 2, ref: 'main', status: 'success' } };
    expect((await post({ ...event, extra: 'unused' })).statusCode).toBe(202);
    expect(submit).toHaveBeenCalledWith(expect.any(String), event);
  } finally {
    await app.close();
  }
});
it('parses exact commands and only treats standalone consent as approval while waiting', () => {
  for (const cmd of ['approve', 'reject', 'plan', 'abort', 'reset', 'status']) {
    expect(parseNoteIntent({ ...actor, noteBody: '/' + cmd, sessionStatus: 'IDLE' }).type).toBe(
      cmd.toUpperCase(),
    );
  }
  for (const cmd of ['approve', 'reject', 'plan'])
    expect(parseNoteIntent({ ...actor, noteBody: '/' + cmd + ' 说明', sessionStatus: 'IDLE' }).comment).toBe(
      '说明',
    );
  for (const word of ['同意', '批准', '通过', '可以', 'LGTM', 'approve']) {
    expect(parseNoteIntent({ ...actor, noteBody: word, sessionStatus: 'WAITING_TOOL' }).type).toBe('APPROVE');
    expect(parseNoteIntent({ ...actor, noteBody: word, sessionStatus: 'IDLE' }).type).toBe('PROMPT');
  }
  expect(parseNoteIntent({ ...actor, noteBody: '/approved', sessionStatus: 'WAITING_PLAN' }).type).toBe(
    'PROMPT',
  );
});
it.each([
  ['/use image-sync', 'PROMPT', '/use image-sync'],
  ['/useful image-sync', 'PROMPT', '/useful image-sync'],
])('parses %j as %s', (noteBody, type, comment) => {
  expect(parseNoteIntent({ ...actor, noteBody, sessionStatus: 'WAITING_TOOL' })).toEqual({ ...actor, type, comment });
});
it('binds emoji decisions to their note and ignores removals', () => {
  for (const [name, type] of [
    ['thumbsup', 'APPROVE'],
    ['+1', 'APPROVE'],
    ['thumbsdown', 'REJECT'],
    ['-1', 'REJECT'],
  ]) {
    expect(parseEmojiIntent({ ...actor, emojiName: name, noteId: 5 })).toMatchObject({
      targetNoteId: 5,
      type,
    });
    expect(parseEmojiIntent({ ...actor, emojiName: name, action: 'revoke', noteId: 5 })).toBeNull();
  }
});
it('uses the bot id or username and checks inherited membership', async () => {
  const http = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ id: 1, username: 'bot' }))
    .mockResolvedValueOnce(Response.json({ access_level: 20 }))
    .mockResolvedValueOnce(Response.json({ access_level: 30 }))
    .mockResolvedValueOnce(Response.json({ access_level: 30 }))
    .mockResolvedValueOnce(Response.json({ access_level: 40 }));
  const client = new GitLabClient(loadConfig({}), http);
  await client.initBotIdentity();
  expect(client.isBotUser(1)).toBe(true);
  expect(client.isBotUser(undefined, 'bot')).toBe(true);
  expect(client.isBotUser(9, 'user')).toBe(false);
  expect(await client.hasApprovalPermission(1, 7)).toBe(false);
  expect(await client.hasApprovalPermission(1, 7)).toBe(true);
  expect(await client.hasApprovalPermission(1, 7, 40)).toBe(false);
  expect(await client.hasApprovalPermission(1, 7, 40)).toBe(true);
  expect(http.mock.calls[1][0]).toContain('/projects/1/members/all/7');
});
it('lists distinct human approvers from only the first page of inherited project members', async () => {
  const members = [
    { id: 1, username: 'renamed-bot' }, { username: 'ci' }, { username: 'service', bot: true },
    { username: 'former', state: 'blocked' }, { username: 'dev', access_level: 30 }, { username: ' ' },
    { username: 'alice' }, { username: 'alice' }, { username: 'bob', access_level: 50 }, { username: 'carol' },
  ].map(member => ({ access_level: 40, ...member }));
  const http = vi.fn().mockResolvedValueOnce(Response.json({ id: 1, username: 'ci' }))
    .mockResolvedValueOnce(Response.json(members, { headers: { 'x-next-page': '2' } }));
  const client = new GitLabClient(loadConfig({}), http);
  await client.initBotIdentity();
  expect(await client.listProjectApprovers(5, 40, 2)).toEqual(['alice', 'bob']);
  expect(http).toHaveBeenLastCalledWith(expect.stringMatching(/\/projects\/5\/members\/all\?per_page=100$/), expect.objectContaining({ method: 'GET' }));
});
it('reads Issue labels and metadata by project and Issue IID', async () => {
  const issue = { id: 123, iid: 42, title: 'Review', description: null, labels: ['review'], state: 'opened' };
  const http = vi.fn().mockResolvedValue(Response.json(issue));
  const client = new GitLabClient(loadConfig({}), http);
  expect(await client.getIssue(5, 42)).toEqual(issue);
  expect(http).toHaveBeenCalledWith(expect.stringMatching(/\/projects\/5\/issues\/42$/), expect.objectContaining({ method: 'GET' }));
});
it('neutralizes quick actions and redacts credentials on both GitLab note endpoints', async () => {
  const http = vi.fn().mockResolvedValue(Response.json({ id: 9 }));
  const client = new GitLabClient(loadConfig({}), http);
  const body = 'https://oauth2:secret@git/repo\r/close\r\n \t/approve';
  await client.createIssueNote(1, 2, body);
  await client.updateIssueNote(1, 2, 9, body);
  for (const [, request] of http.mock.calls)
    expect(JSON.parse(request.body)).toEqual({ body: 'https://oauth2:***@git/repo\n\\/close\n \t\\/approve' });
});
it('redacts extension credentials in job traces and discussion replies, including a trace split by the length limit', async () => {
  const http = vi.fn();
  const config = { ...loadConfig({ JEV_API_KEY: 'decision-key' }), additionalSecrets: ['remote-token'] };
  const client = new GitLabClient(config, http);
  const padding = 'x'.repeat(15995);
  http.mockResolvedValueOnce(new Response('remote-token' + padding));
  expect(await client.getJobTrace(1, 42)).toBe('***' + padding);
  http.mockResolvedValueOnce(Response.json({ id: 7 }));
  await client.createMergeRequestDiscussionNote(1, 2, 'thread', 'remote-token decision-key\n/merge');
  expect(JSON.parse(http.mock.calls[1][1].body)).toEqual({ body: '*** ***\n\\/merge' });
});
it('closes the Issue by IID and applies the done label', async () => {
  const http = vi.fn().mockResolvedValue(Response.json({}));
  const client = new GitLabClient(loadConfig({}), http);
  await client.closeIssue(5, 42);
  await client.syncIssueStatusLabel(5, 42, 'DONE');
  expect(http.mock.calls[0]).toEqual([expect.stringMatching(/\/projects\/5\/issues\/42$/), expect.objectContaining({
    method: 'PUT', body: JSON.stringify({ state_event: 'close' }),
  })]);
  expect(JSON.parse(http.mock.calls[1][1].body)).toMatchObject({
    add_labels: 'detent::done', remove_labels: expect.stringContaining('detent::idle'),
  });
});
it('coalesces 20 events, serializes final flush and redacts approval cards and traces', async () => {
  vi.useFakeTimers();
  try {
    const url = 'https://oauth2:secret@git/repo';
    const update = vi.fn(async () => {});
    const streamer = new NoteStreamer(200, update, async () => renderSummary([], []));
    for (let i = 0; i < 20; i++) streamer.push({ id: String(i), name: 'Read', input: 'step ' + i, result: url });
    streamer.appendText('正在分析');
    await vi.advanceTimersByTimeAsync(200);
    await streamer.flush();
    expect(update).toHaveBeenCalledTimes(1);
    const body = update.mock.calls.flat().join('');
    for (const fragment of [
      '正在分析',
      '🔍 工具调用轨迹（20 步）',
      'step 19',
      '<details>',
      'oauth2:***@',
    ])
      expect(body).toContain(fragment);
    expect(body).not.toMatch(/secret|活跃 Worktrees|Merge Requests/);
    expect(renderSummary([], [])).toBe('');
    expect(renderInteraction(describePlan(url), 'plan', 'plan-id')).not.toContain('secret');
    expect(
      renderInteraction(describeTool({
        toolInput: { command: url }, toolName: 'Bash',
        approvalType: 'TOOL_USE',
      }), 'tool_use', 'a'),
    ).not.toContain('secret');
  } finally {
    vi.useRealTimers();
  }
});

it('renders separate invocations with relative sandbox paths, redacted MCP text and final statuses', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-trace-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'turn-11111111-2222-3333-4444-555555555555', 'workspace');
  const alias = path.join(root, 'alias');
  await mkdir(workspace, { recursive: true });
  await symlink(workspace, alias);
  const credentials = { GITLAB_TOKEN: 'git-secret', AGENT_API_KEY: 'model-secret', JEV_API_KEY: 'jev-secret',
    GITLAB_WEBHOOK_SECRET: 'hook-secret', MYSQL_PASSWORD: 'sql-secret' };
  const config = { ...loadConfig(credentials), additionalSecrets: ['extra-"secret'] };
  const secrets = configuredSecrets(config);
  const sensitive = [...Object.values(credentials), ...config.additionalSecrets].join(' ');
  const stream = new NoteStreamer(200, vi.fn(), async () => sensitive, secrets);
  stream.scopeWorkspace(alias);
  const previous = path.join(await realpath(root), 'turn-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 'workspace');
  stream.appendText('正在检查 ' + previous + '/projects/app；根目录 ' + path.dirname(previous) + '；账户 ' + path.dirname(previous) + '/home/user');
  const trace = new ToolTrace(step => stream.push(step), text => redactGitUrl(text, secrets), alias);
  const file = 'Hub  Workspace/AGENT.md';
  const result = { content: [{ type: 'text', text: (await realpath(workspace)) + '/report ' + sensitive }] };
  const names = ['Read', 'Read', 'mcp__detent__detent_list_projects', 'mcp__remote__scan'];
  for (const [index, name] of names.entries()) {
    const step = trace.sdkCall(String(index), name, { path: alias + '/' + file, value: sensitive });
    trace.pending(step);
    trace.update(step, result);
  }
  trace.pending(trace.handler('Write', {}));
  trace.finish(true);
  trace.pending(trace.handler('Glob', {}));
  trace.finish(false);

  const body = await stream.flush();
  const masked = '*** *** *** *** *** ***';
  for (const [index, name] of names.entries())
    expect(body).toContain((index + 1) + '. **`' + name.replace(/^mcp__detent__/, '') + '`**');
  expect(body).toContain('正在检查 projects/app；根目录 .；账户 home/user');
  expect(body).toContain(JSON.stringify({ path: file, value: masked }));
  expect(body).toContain('↳ `report ' + masked + '`');
  expect(body).toContain('⏸️ 等待审批');
  expect(body).toContain('⚠️ 轮次已中断');
  expect(body).not.toMatch(/detent-trace-|secret|⏳ 执行中/);
});

it.each(['/var/folders/work', '/tmp/work dir'])('hides both macOS spellings of the complete turn under %s', base => {
  const root = base + '/turn-12345678-1234-1234-1234-123456789abc';
  const filter = workspacePathFilter(root + '/workspace');
  const paths = ['','/home/config','/workspace/projects/a','/projects/b'].map(tail => '/private' + root + tail);
  expect(filter(paths.join(' '))).toBe('. home/config projects/a projects/b');
  expect(formatUserError(Error('ENOENT: ' + paths.join(' ')))).not.toMatch(/turn-|private\/|\/var\/|\/tmp\//);
});

it('limits long previews before fencing and keeps the first and last 30 numbered invocations', async () => {
  const stream = new NoteStreamer(200, vi.fn(), async () => '');
  const trace = new ToolTrace(step => stream.push(step), text => text.replaceAll('test-secret', '***'));
  const value = 'x'.repeat(290) + 'test-secret' + '😀'.repeat(20);
  for (let i = 1; i <= 63; i++) trace.update(trace.sdkCall(String(i), 'Read', { i, value }), value);
  const body = await stream.flush();
  expect(body).toContain('🔍 工具调用轨迹（63 步）');
  expect(body.match(/^\d+\. /gm)).toHaveLength(60);
  expect(body).toContain('…（中间省略 3 步）…');
  expect(body).toMatch(/30\. [^\n]+…`/);
  expect(body).toMatch(/34\. [^\n]+…`/);
  expect(body).not.toMatch(/^3[123]\. /m);
  expect(body).toContain('↳ `' + 'x'.repeat(290) + '***😀😀😀…`');
  expect(body).not.toMatch(/test-sec|�/);
});

it('publishes a text-only result without empty sections or executable quick actions', async () => {
  const update = vi.fn();
  const stream = new NoteStreamer(200, update, async () => '');
  await stream.flush('结果\r\n /close\r/label ~done\n\t/approve\n// keep comment\n/* keep block */');
  expect(update).toHaveBeenCalledExactlyOnceWith('结果\n \\/close\n\\/label ~done\n\t\\/approve\n// keep comment\n/* keep block */');
  expect(renderInteraction(describePlan('/close'), 'plan', 'plan-id')).toContain('\\/close');
});

it('renders numbered questions and escaped fallback tool inputs', () => {
  const tool = { id: 'approval-id', toolName: 'AskUserQuestion', approvalType: 'ASK_USER' } as const;
  const questions = [{ question: '哪个分支？\n /label', options: [
    { label: '默认分支 (推荐)', description: '沿用团队检查' }, { label: '产品分支', description: '只评审产品变更' },
  ] }, { question: '/close' }];
  const ask = renderInteraction(describeTool({ ...tool, toolInput: { questions } }), 'ask_user', tool.id);
  expect(ask).toContain('1. **默认分支 (推荐)** — 沿用团队检查\n2. **产品分支** — 只评审产品变更');
  expect(ask).toContain('直接回复“按推荐方案”或选项编号');
  expect(ask).not.toMatch(/^\s*\/|AskUserQuestion|approval-id|questions/m);

  const approval = { ...tool, approvalType: 'TOOL_USE' } as const;
  const card = (toolInput: Record<string, unknown>) => renderInteraction(describeTool({ ...approval, toolInput }, { approverHint: '项目负责人', description: '更新配置' }), 'tool_use', tool.id);
  const [summary, details] = card({ project: 'org/api', internal_flag: true }).split('<details><summary>调用参数</summary>');
  expect(summary).toMatch(/更新配置[\s\S]*org\/api[\s\S]*项目负责人/);
  expect(summary).not.toContain('internal_flag');
  expect(details).toContain('"internal_flag": true');
  expect(escapeTableCell('prod`|`svc', 'code')).toBe('`` prod`\\|`svc ``');
  expect(card({ args: ['```'] })).toContain('````json');
  expect(card({})).toContain('```json\n{}\n```');
});

it('recognizes standalone mentions outside code, quotes and email addresses', () => {
  const examples = ['`@bot`', '```sh\necho @bot\n```', '  > @bot /abort', 'dev@bot.com', 'x+@bot',
    '@bot-dev', '@bot.example', '@bot_2'];
  for (const text of examples) {
    expect(hasBotMention(text, 'bot')).toBe(false);
    expect(stripBotMention(text, 'bot')).toBe(text.trim());
  }
  expect(hasBotMention('(@BoT)', 'bot')).toBe(true);
  expect(stripBotMention('@Bot /abort', 'bot')).toBe('/abort');
  expect(hasBotMention('@bot')).toBe(false);
  expect(parseNoteIntent({ ...actor, sessionStatus: 'CODING', noteBody: '@BOT /abort', botUsername: 'bot' }).type).toBe('ABORT');
  for (const text of ['> @bot /abort', '`@bot /abort`', '@other /abort'])
    expect(parseNoteIntent({ ...actor, sessionStatus: 'CODING', noteBody: text, botUsername: 'bot' }).type).toBe('PROMPT');
});

it('sends bot terminal events exclusively to the resource watch lane and drops other bot events', async () => {
  const submit = vi.fn();
  const match = vi.fn(() => ({ key: 'extension', handle: vi.fn() }));
  const handleNormalizedEvent = vi.fn();
  const app = createWebhookApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'test' }), { isBotUser: id => id === 99 },
    submit, match, match, { handleNormalizedEvent });
  onTestFinished(() => app.close());
  const post = (kind: string, attrs: object = {}, extra: object = {}) => app.inject({ method: 'POST', url: '/webhooks/gitlab',
    headers: { 'x-gitlab-token': 'test' }, payload: { object_kind: kind, project: { id: 7 }, user: { id: 99, username: 'bot' },
      object_attributes: attrs, ...extra } });
  for (const kind of ['note', 'emoji', 'push', 'release', 'merge_request', 'issue'])
    expect((await post(kind, { action: 'update' })).json()).toEqual({ ignored: true });
  expect(submit).not.toHaveBeenCalled();
  const mr = { iid: 12, source_branch: 'work', target_branch: 'main', merge_commit_sha: 'abc' };
  await post('merge_request', { ...mr, state: 'merged', action: 'merge' });
  await post('merge_request', { ...mr, state: 'closed', action: 'close' });
  await post('issue', { iid: 13, title: 'Verify', state: 'closed', action: 'close' });
  await post('pipeline', { id: 50, ref: 'main', status: 'success' });
  await post('build', {}, { pipeline_id: 51 });
  await post('deployment', {}, { deployment_id: 61, environment: 'staging' });
  await post('tag_push', {}, { ref: 'refs/tags/v1' });
  expect(match).not.toHaveBeenCalled();
  expect(submit.mock.calls.map(([id, job]) => [id, job.key])).toEqual([12, 12, 13, 50, 51, 61, 'v1']
    .map(key => [expect.stringMatching(/:watch$/), 'watch/7/' + key]));
  for (const [, job] of submit.mock.calls) await job.handle();
  expect(handleNormalizedEvent.mock.calls.map(([e]) => e)).toMatchObject([
    { mr: { state: 'merged', sourceBranch: 'work', targetBranch: 'main', mergeCommitSha: 'abc' } }, { mr: { state: 'closed' } },
    { issue: { state: 'closed' } }, { pipelineId: 50 }, { pipelineId: 51 }, { deploymentId: 61, environment: 'staging' }, { ref: 'v1' },
  ]);
  expect(handleNormalizedEvent.mock.calls.every(([e]) => e.isBotActor)).toBe(true);
});

it('uses independent delivery IDs for watch, built-in, extension and policy handlers', async () => {
  const submit = vi.fn();
  const match = vi.fn<NonNullable<Parameters<typeof createWebhookApp>[3]>>(() => ({ key: 'extension', handle: vi.fn() }));
  const policy = vi.fn(() => ({ key: 'policy', handle: vi.fn() }));
  const app = createWebhookApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'test' }), { isBotUser: () => false }, submit,
    match, policy, { handleNormalizedEvent: vi.fn() });
  onTestFinished(() => app.close());
  const payload = { object_kind: 'issue', project: { id: 1 }, user: { id: 7, username: 'dev' },
    object_attributes: { action: 'open', iid: 12, title: 'Check' } };
  const res = await app.inject({ method: 'POST', url: '/webhooks/gitlab', headers: { 'x-gitlab-token': 'test' }, payload });
  expect(res.statusCode).toBe(202);
  expect(policy).not.toHaveBeenCalled();
  const builtinId = submit.mock.calls.find(([, job]) => job.object_kind === 'issue')![0];
  expect(submit.mock.calls.map(([id]) => id)).toEqual([builtinId + ':watch', builtinId, builtinId + ':ext']);

  submit.mockClear();
  match.mockReturnValueOnce(null);
  expect((await app.inject({ method: 'POST', url: '/webhooks/gitlab', headers: { 'x-gitlab-token': 'test' }, payload })).statusCode).toBe(202);
  expect(policy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ isBotActor: false, issue: expect.objectContaining({ iid: 12 }) }));
  expect(submit.mock.calls.map(([id]) => id)).toEqual([builtinId + ':watch', builtinId, builtinId + ':policy']);
});

it('uses MR and discussion endpoints and redacts all note writes', async () => {
  const calls: { path: string; method?: string; body?: string }[] = [];
  const client = new GitLabClient(loadConfig({ JEV_API_KEY: 'example-secret' }), async (url, init) => {
    calls.push({ path: new URL(String(url)).pathname, method: init?.method, body: init?.body?.toString() });
    if (new URL(String(url)).pathname.endsWith('/discussions')) return Response.json([{ id: 'thread', notes: [{
      id: 5, body: 'review', type: 'DiffNote', resolvable: true, resolved: false,
      position: { old_path: 'a.ts', new_path: 'b.ts', old_line: null, new_line: 8 },
    }] }]);
    return Response.json(init?.method === 'GET' ? [] : { id: 4 });
  });
  const mr = createMrChannel(client, 2, 3);
  const thread = createMrChannel(client, 2, 3, 'a/b');
  const note = 'example-secret\n/close';
  for (const channel of [mr, thread]) {
    expect(channel.approvalProjectId).toBe(2);
    await channel.createNote(note);
    await channel.updateNote(4, note);
    await channel.syncStatusLabel('DONE');
  }
  await client.createCommitComment(2, 'abc', note);
  await client.createIssue(2, { title: note, description: note, labels: ['alert'] });
  await client.createMergeRequest(2, { source_branch: 'feature', target_branch: 'main', title: note, description: note, assignee_ids: [42] });
  for (const call of calls) {
    expect(call.body).not.toContain('example-secret');
    expect(Object.values(JSON.parse(call.body!))).toContain('***\n\\/close');
  }
  expect(JSON.parse(calls.at(-1)!.body!).assignee_ids).toEqual([42]);
  await client.getMergeRequest(2, 3);
  await client.listOpenMergeRequestsByBranch(2, 'feature');
  await client.listMergeRequestDiffs(2, 3);
  const [discussion] = await client.listMergeRequestDiscussions(2, 3);
  const inlineNote = discussion.notes.find(note => note.type === 'DiffNote' && note.resolvable && !note.resolved);
  expect(inlineNote?.position).toEqual({ old_path: 'a.ts', new_path: 'b.ts', old_line: null, new_line: 8 });
  expect(calls.map(c => c.path.replace('/api/v4/projects/2/', ''))).toEqual([
    'merge_requests/3/notes', 'merge_requests/3/notes/4', 'merge_requests/3/discussions/a%2Fb/notes',
    'merge_requests/3/discussions/a%2Fb/notes/4', 'repository/commits/abc/comments', 'issues', 'merge_requests',
    'merge_requests/3', 'merge_requests', 'merge_requests/3/diffs', 'merge_requests/3/discussions',
  ]);
});

it('reads job traces only for the source branch or a pipeline belonging to the MR', async () => {
  const http = vi.fn();
  const client = new GitLabClient(loadConfig({ JEV_API_KEY: 'test-secret' }), http);
  const mr = { iid: 4, source_branch: 'feature', source_project_id: 3, target_project_id: 2, target_branch: 'main',
    state: 'opened' as const, title: 'change', web_url: '', description: null };
  await expect(client.getJobTrace(7, 1, mr)).rejects.toThrow('outside');
  expect(http).not.toHaveBeenCalled();
  http.mockResolvedValueOnce(Response.json({ pipeline: { id: 11, ref: 'feature' } })).mockResolvedValueOnce(new Response('test-secret'));
  expect(await client.getJobTrace(3, 1, mr)).toBe('***');
  http.mockResolvedValueOnce(Response.json({ pipeline: { id: 12, ref: 'refs/merge-requests/4/head' } }))
    .mockResolvedValueOnce(Response.json([{ id: 12, project_id: 2 }])).mockResolvedValueOnce(new Response('job output'));
  expect(await client.getJobTrace(2, 2, mr)).toBe('job output');
  http.mockResolvedValueOnce(Response.json({ pipeline: { id: 13, ref: 'main' } })).mockResolvedValueOnce(Response.json([{ id: 12 }]));
  await expect(client.getJobTrace(2, 3, mr)).rejects.toThrow('outside');
  expect(http.mock.calls.filter(([url]) => url.endsWith('/trace'))).toHaveLength(2);
});

it('accepts exact help commands and addressed help in English or Chinese', () => {
  const parse = (noteBody: string) => parseNoteIntent({ ...actor, sessionStatus: 'WAITING_PLAN', botUsername: 'bot', noteBody });
  for (const body of ['/help', '@bot /help', '@BOT HeLp  ', '@bot 帮助\n']) expect(parse(body)).toEqual({ ...actor, type: 'HELP' });
  for (const body of ['help', '帮助', '@other help', '@bot help me', '`@bot help`', '> @bot 帮助', '/help more'])
    expect(parse(body).type).toBe('PROMPT');
});

it('normalizes public callback bases and rejects credential-bearing or ambiguous URLs', () => {
  for (const suffix of ['', '/', '/webhooks/gitlab///'])
    expect(loadConfig({ DETENT_PUBLIC_URL: ' https://example.com/detent' + suffix + ' ' }).detentPublicUrl).toBe('https://example.com/detent');
  for (const url of ['file:///tmp', 'https://user:key@example.com', 'https://host/?', 'https://host/#', 'bad'])
    expect(() => loadConfig({ DETENT_PUBLIC_URL: url })).toThrow();
});

it('explains the turn limit and missing result, and redacts technical error details', () => {
  expect(formatUserError(Error('Agent run failed: error_max_turns'))).toContain('单轮步数上限');
  expect(formatUserError(Error('Agent ended without a result'))).toContain('回复“继续”重试');
  const formatted = formatUserError(Error('private-value\n    at task(a:2)'), ['private-value']);
  expect(formatted).toMatch(/<details>[\s\S]*\*\*\*/);
  expect(formatted).not.toContain('private-value');
});

it('redacts OCR credentials in MR writes and tolerates only unsupported approvals responses', async () => {
  const key = 'private-review-key';
  const config = loadConfig({ OCR_API_KEY: key, OCR_BASE_URL: 'https://ocr.example/api', OCR_TIMEOUT_MS: '2000' });
  const writes: string[] = [];
  let status = 200;
  const client = new GitLabClient(config, async (_url, request) => {
    if (request?.body) writes.push(String(request.body));
    return Response.json({}, { status });
  });
  await client.updateMergeRequest(2, 1, { title: key, description: 'details\n/close' });
  await client.createMergeRequestDiffDiscussion(2, 1, { body: key, position: {
    position_type: 'text', base_sha: 'base', start_sha: 'start', head_sha: 'head', new_path: 'file', new_line: 2,
  } });
  await client.mergeMergeRequest(2, 1, 'legacy-sha');
  expect(writes.join('')).not.toContain(key);
  expect(JSON.parse(writes[0])).toEqual({ title: '***', description: 'details\n\\/close' });
  expect(JSON.parse(writes[2])).toEqual({ sha: 'legacy-sha' });
  for (status of [403, 404]) expect(await client.getMergeRequestApprovals(2, 1)).toBeNull();
  status = 500;
  await expect(client.getMergeRequestApprovals(2, 1)).rejects.toMatchObject({ status: 500 });
  expect(() => loadConfig({ OCR_BASE_URL: 'https://user:password@ocr.example' })).toThrow();
  expect(() => loadConfig({ OCR_TIMEOUT_MS: '0' })).toThrow();
});

it('confines generic requests to v4, pins hook credentials and scrubs returned secrets', async () => {
  const config = loadConfig({ GITLAB_TOKEN: 'parent-token', GITLAB_WEBHOOK_SECRET: 'hook-secret', DETENT_PUBLIC_URL: 'https://hub.test' });
  const http = vi.fn<typeof fetch>(async () => Response.json({ access_token: 'newly-issued', message: 'parent-token',
    api_key: 'third-party-key', webhook: 'https://private.test/abcd', remote: 'https://oauth2:other@git.test/a', nested: [{ value: 'masked-ci-secret' }] }));
  const client = new GitLabClient(config, http);
  for (const path of ['https://other.test/api/v4/user', '//other.test', '/api/v4/../user', '/api/v4/%2e%2e%2fuser',
    '/api/v4/%252e%252e/user', '/api/v4/projects/7?sudo=admin', '/api/v4/projects/7/repository/compare?from_project_id=99'])
    await expect(client.api('GET', path)).rejects.toThrow();
  await expect(client.api('POST', '/api/v4/projects/7/hooks', { sudo: 'admin' })).rejects.toThrow('覆盖');
  expect(http).not.toHaveBeenCalled();
  await client.api('POST', '/api/v4/projects/7/issues/1/notes', { body: 'reviewed\n/close' });
  expect(JSON.parse(String(http.mock.lastCall![1]?.body)).body).toBe('reviewed\n\\/close');
  const result = await client.api('GET', '/api/v4/projects/org%2Frepo');
  expect(result).toEqual({ access_token: '***', message: '***', api_key: '***', webhook: '***', remote: 'https://oauth2:***@git.test/a', nested: [{ value: '***' }] });
  await client.api('POST', '/api/v4/projects/7/hooks', { url: '$detent_webhook' });
  expect(JSON.parse(String(http.mock.lastCall![1]!.body))).toMatchObject({ url: 'https://hub.test/webhooks/gitlab', token: 'hook-secret' });
  await client.api('POST', '/api/v4/projects/7/hooks', { url: 'https://elsewhere.test' });
  expect(http.mock.lastCall![1]?.body).not.toContain('hook-secret');
  http.mockResolvedValueOnce(Response.json({ id: 5, slug: 'chat', active: true, properties: { url: 'https://chat.test/secret' } }));
  expect(await client.api('GET', '/api/v4/projects/7/integrations/chat')).toEqual({ id: 5, slug: 'chat', active: true });
  http.mockResolvedValueOnce(Response.json([{ id: 1, url: 'https://chat.test/secret' }, { id: 2, url: 'https://hub.test/webhooks/gitlab' }]));
  expect(await client.api('GET', '/api/v4/projects/7/hooks')).toEqual([{ id: 1, url: '***' }, { id: 2, url: 'https://hub.test/webhooks/gitlab' }]);
});
