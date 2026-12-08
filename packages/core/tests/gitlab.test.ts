import { mkdtemp, mkdir, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it, expect, onTestFinished, vi } from 'vitest';
import { ToolTrace } from '../src/agent/tool-trace.js';
import { configuredSecrets, redactGitUrl, workspacePathFilter } from '../src/gitlab/redact.js';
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
it('bounds project discovery and merges concurrent reads while observing membership changes', async () => {
  const http = vi.fn(async (url: string | URL | Request) => {
    const path = new URL(String(url));
    if (path.pathname.endsWith('/projects')) return Response.json([{ id: 2 }, { id: 3 }], { headers: { 'x-next-page': path.searchParams.get('page') === '1' ? '2' : '' } });
    if (path.pathname.includes('/members/')) return Response.json({ access_level: 30 });
    return Response.json({ id: 2 });
  });
  const client = new GitLabClient(loadConfig({}), http);
  expect(await client.listProjects('', 2)).toHaveLength(2);
  expect(http.mock.calls).toHaveLength(1);
  expect(String(http.mock.calls[0][0])).toContain('per_page=2');
  await Promise.all([client.getProject(2), client.getProject(2)]);
  await Promise.all([client.getProjectMemberAccess(2, 7), client.getProjectMemberAccess(2, 7)]);
  expect(http).toHaveBeenCalledTimes(3);
  http.mockResolvedValueOnce(Response.json({ access_level: 10 }));
  expect(await client.hasApprovalPermission(2, 7, 20)).toBe(false);
});

it('keeps expected missing GitLab resources quiet and logs unexpected failures', async () => {
  const client = new GitLabClient(loadConfig({}), async () => new Response('', { status: 404 }));
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    expect(await client.getRepositoryFile(1, 'optional.md', 'main')).toBeNull();
    expect(await client.getTag(1, 'optional')).toBeNull();
    expect(await client.getBranch(1, 'feature')).toBeNull();
    expect(logs).not.toHaveBeenCalled();
    await expect(client.getProject(1)).rejects.toThrow('404');
    expect(logs).toHaveBeenCalledOnce();
  } finally { logs.mockRestore(); }
});
it('checks ordinary project metadata and privileged resources against the current Developer', async () => {
  const client = new GitLabClient(loadConfig({}));
  vi.spyOn(client, 'hasApprovalPermission').mockImplementation(async (_p, _u, level = 30) => level <= 30);
  for (const route of ['members', 'members/all/7', 'users', 'protected_branches', 'protected_tags', 'deployments', 'environments', 'events', 'approvals', 'approval_rules', 'forks', 'badges']) {
    const path = '/api/v4/projects/9/' + route;
    await expect(client.apiScope('GET', path, undefined, [7], true, 1)).resolves.toMatchObject({ project: 9 });
    await expect(client.apiScope('DELETE', path, undefined, [7], true, 1)).rejects.toThrow('访问权限');
  }
  for (const route of ['hooks', 'variables', 'integrations', 'services', 'access_tokens', 'deploy_tokens', 'deploy_keys', 'runners', 'remote_mirrors', 'export', 'pipelines/8/variables']) {
    await expect(client.apiScope('GET', '/api/v4/projects/9/' + route, undefined, [7], true, 1)).rejects.toThrow('访问权限');
  }
  for (const file of ['users.json', 'capabilities.json', '.claude%2Fsettings.json']) {
    await expect(client.apiScope('GET', '/api/v4/projects/1/repository/files/' + file, undefined, [7], true, 1)).rejects.toThrow('访问权限');
  }
});
it('filters bot and unsupported events before dispatching validated webhook data', async () => {
  const submit = vi.fn();
  const app = createWebhookApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'test' }), { isBotUser: id => id === 99 }, submit);
  const post = (payload: object) => app.inject({
    method: 'POST', url: '/webhooks/gitlab', headers: { 'x-gitlab-token': 'test' }, payload,
  });
  try {
    expect((await post({ object_kind: 'issue', user: { id: 99 } })).statusCode).toBe(200);
    const unhandled = await post({ object_kind: 'push' });
    expect(unhandled.statusCode).toBe(400);
    expect((await post({ object_kind: 'pipeline' })).statusCode).toBe(400);
    expect(submit).not.toHaveBeenCalled();
    const event = { object_kind: 'pipeline', project: { id: 1 }, object_attributes: { id: 2, ref: 'main', status: 'success' } };
    expect((await post({ ...event, extra: 'unused' })).statusCode).toBe(202);
    expect(submit.mock.calls[0][0]).toMatchObject({ kind: 'pipeline', pipelineId: 2, status: 'success' });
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
  expect(filter('Directory: ' + base + '; list: ' + base + '/')).toBe('Directory: .; list: ');
  expect(filter(base + '-other')).toBe(base + '-other');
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
  const note = 'example-secret\n/close';
  await client.createMergeRequestDiscussionNote(2, 3, 'a/b', note);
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
    'merge_requests/3/discussions/a%2Fb/notes',
    'repository/commits/abc/comments', 'issues', 'merge_requests',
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
  const config = loadConfig({ OCR_API_KEY: key });
  const writes: string[] = [];
  let status = 200;
  const client = new GitLabClient(config, async (_url, request) => {
    if (request?.body) writes.push(String(request.body));
    return Response.json({}, { status });
  });
  await client.createMergeRequestNote(2, 1, key + '\n/close');
  expect(JSON.parse(writes[0])).toEqual({ body: '***\n\\/close' });
  for (status of [403, 404]) expect(await client.getMergeRequestApprovals(2, 1)).toBeNull();
  status = 500;
  await expect(client.getMergeRequestApprovals(2, 1)).rejects.toMatchObject({ status: 500 });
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
  for (const push_events of [undefined, true, false, 'true']) {
    await client.api('POST', '/api/v4/projects/7/hooks', { url: '$detent_webhook', push_events, enable_ssl_verification: false, pipeline_events: false });
    expect(JSON.parse(String(http.mock.lastCall![1]!.body))).toMatchObject({ url: 'https://hub.test/webhooks/gitlab', token: 'hook-secret',
      enable_ssl_verification: true, pipeline_events: true, push_events: push_events === true });
  }
  await client.api('POST', '/api/v4/projects/7/hooks', { url: 'https://elsewhere.test' });
  expect(http.mock.lastCall![1]?.body).not.toContain('hook-secret');
  http.mockResolvedValueOnce(Response.json({ id: 5, slug: 'chat', active: true, properties: { url: 'https://chat.test/secret' } }));
  expect(await client.api('GET', '/api/v4/projects/7/integrations/chat')).toEqual({ id: 5, slug: 'chat', active: true });
  http.mockResolvedValueOnce(Response.json([{ id: 1, url: 'https://chat.test/secret' }, { id: 2, url: 'https://hub.test/webhooks/gitlab' }]));
  expect(await client.api('GET', '/api/v4/projects/7/hooks')).toEqual([{ id: 1, url: '***' }, { id: 2, url: 'https://hub.test/webhooks/gitlab' }]);
});

it('times each logical invocation once across SDK hooks, result delivery and interruption', () => {
  const trace = new ToolTrace(vi.fn(), text => text);
  const step = trace.handler('Read', { file: 'app' });
  expect(trace.sdkCall('sdk-id', 'Read', { file: 'app' })).toBe(step);
  trace.update(step, 'ok');
  const once = trace.summary();
  trace.update(step, 'ok');
  expect(trace.summary()).toEqual(once);
  trace.pending(trace.sdkCall('another', 'Grep', {}));
  trace.finish(false);
  expect(trace.summary().toolCalls).toBe(2);
  expect(trace.summary().toolMs).toBeGreaterThanOrEqual(0);
});

it('reads ordinary files by literal path, preserves 404s and bounds the batch before publishing content', async () => {
  const files = new Map([['src/版本 1.ts', 'credential-value'], ['large', '文'.repeat(4097)]]);
  const http = vi.fn(async (url: string | URL | Request) => {
    const u = new URL(String(url));
    if (u.pathname.includes('/members/all/')) return Response.json({ access_level: 20 });
    if (u.pathname.endsWith('/projects/2')) return Response.json({ id: 2, default_branch: 'feature/current' });
    const match = u.pathname.match(/\/files\/([^/]+)\/raw$/);
    if (!match) throw Error('Unexpected request ' + u.pathname);
    expect(u.searchParams.get('ref')).toBe('feature/current');
    const value = files.get(decodeURIComponent(match[1]));
    return new Response(value, { status: value === undefined ? 404 : 200 });
  });
  const client = new GitLabClient(loadConfig({ GITLAB_TOKEN: 'credential-value', GITLAB_HUB_PROJECT_ID: '2' }), http);
  const paths = ['src/版本 1.ts', 'missing', 'large'];
  const results = await client.readRepoFiles(2, undefined, paths, [7]);
  expect(results).toEqual([{ path: paths[0], status: 'ok', content: '***' }, { path: 'missing', status: 'not_found' },
    { path: 'large', status: 'too_large', truncated: true }]);
  const rawReads = () => http.mock.calls.filter(([url]) => String(url).includes('/raw?')).length;
  expect(rawReads()).toBe(3);
  for (const batch of [['src/index.ts', 'users.json'], ['../README.md'], Array(9).fill('a')])
    await expect(client.readRepoFiles(2, undefined, batch, [7])).rejects.toThrow();
  expect(rawReads()).toBe(3);
});

it('projects bounded, redacted overview fields from the project default branch', async () => {
  const http = vi.fn(async (url: string | URL | Request) => {
    const u = new URL(String(url));
    const route = u.pathname.split('/projects/2')[1];
    if (u.pathname.endsWith('/user')) return Response.json({ id: 1, username: 'bot' });
    if (u.pathname.includes('/members/all/')) return Response.json({ access_level: 30 });
    if (!route) return Response.json({ id: 2, default_branch: 'main', path_with_namespace: 'team/app' });
    if (route.includes('/files/')) return new Response(null, { status: 404 });
    if (route.endsWith('/branches/main')) return Response.json({ commit: { id: 'a'.repeat(40), title: 'credential-value' } });
    const rows: Record<string, object> = { '/repository/branches': { name: 'main', protected: true },
      '/repository/tags': { name: 'v1', commit: { id: 'a'.repeat(40) } }, '/releases': { tag_name: 'v1', name: 'stable' },
      '/pipelines': { id: 5, status: 'success', sha: 'a'.repeat(40) }, '/merge_requests': { iid: 3, title: 'fix' },
      '/repository/tree': { name: 'src', type: 'tree' } };
    if (!rows[route]) throw Error('Unexpected request ' + route);
    return Response.json(Array(45).fill({ ...rows[route], description: 'private field' }));
  });
  const client = new GitLabClient(loadConfig({ GITLAB_TOKEN: 'credential-value', GITLAB_HUB_PROJECT_ID: '2' }), http);
  await client.initBotIdentity();
  const result = await client.inspectProject(2, [7]);
  expect(result.head).toEqual({ sha: 'a'.repeat(40), title: '***' });
  expect(result.tags).toHaveLength(5);
  expect(result.releases).toHaveLength(5);
  expect(result.pipelines).toHaveLength(3);
  expect(result.openMergeRequests).toHaveLength(10);
  expect(result.rootEntries).toHaveLength(40);
  expect(JSON.stringify(result)).not.toMatch(/credential-value|private field/);
});

it('samples six distinct visible directories on their first page, caps paths and scopes OCR discovery', async () => {
  const dirs = ['.hidden', 'templates', 'templates', 'playbooks', 'c', 'd', 'e', 'f', 'g', '.opencodereview'];
  const visited: string[] = [];
  const http = vi.fn<typeof fetch>(async url => {
    const u = new URL(String(url));
    const route = u.pathname;
    if (route.endsWith('/user')) return Response.json({ id: 1, username: 'bot' });
    if (route.endsWith('/projects/2')) return Response.json({ id: 2, default_branch: 'main', path_with_namespace: 'team/app' });
    if (route.includes('/members/all/')) return Response.json({ access_level: 30 });
    if (route.includes('/files/') || route.endsWith('/branches/main')) return new Response(null, { status: 404 });
    if (!route.endsWith('/tree')) return Response.json([]);
    const dir = u.searchParams.get('path');
    if (!dir) return Response.json(dirs.map(name => ({ name, type: 'tree' })));
    if (dir === '.opencodereview') return Response.json([]);
    visited.push(dir);
    expect(u.searchParams.get('ref')).toBe('main');
    expect(u.searchParams.get('per_page')).toBe('20');
    expect(u.searchParams.get('page')).toBe('1');
    return Response.json([{ name: 'rule.json', type: 'blob' }, { name: 'alias', path: dir + '/credential-value', type: 'tree' },
      ...Array.from({ length: 21 }, (_, i) => ({ name: 'entry-' + i, type: 'blob' }))], { headers: { 'x-next-page': '2' } });
  });
  const client = new GitLabClient(loadConfig({ GITLAB_TOKEN: 'credential-value', GITLAB_HUB_PROJECT_ID: '2' }), http);
  await client.initBotIdentity();
  const view = await client.inspectProject(2, [7]);
  expect(visited.sort()).toEqual(['c','d','e','f','playbooks','templates']);
  expect(view.hasOcrRules).toBe(false);
  expect(view.shallowEntries).toHaveLength(60);
  expect(view.shallowEntries).toContainEqual({ path: 'templates/rule.json', type: 'blob' });
  expect(view.shallowEntries).toContainEqual({ path: 'playbooks/***', type: 'tree' });
  expect(view.shallowEntries.filter(entry => entry.path?.startsWith('templates/')).length).toBeLessThanOrEqual(20);
  expect(JSON.stringify(view)).not.toContain('credential-value');
});

it('reuses short-lived metadata, expires it, invalidates writes, and reads live votes', async () => {
  let level = 40, revision = 'old';
  const http = vi.fn(async (url: string | URL | Request) =>
    Response.json(String(url).includes('/members/') ? { access_level: level } : { id: 2, default_branch: revision }));
  const client = new GitLabClient(loadConfig({}), http);
  vi.useFakeTimers();
  try {
    await client.getProject(2, 'metadata');
    await client.getProjectMemberAccess(2, 7);
    level = 10;
    revision = 'new';
    expect(await client.getProjectMemberAccess(2, 7)).toBe(40);
    expect((await client.getProject(2, 'metadata')).default_branch).toBe('old');
    expect(http).toHaveBeenCalledTimes(2);
    expect(await client.hasApprovalPermission(2, 7, 20)).toBe(false);
    await client.api('POST', '/api/v4/projects/2/issues', { title: 'change' });
    expect(await client.getProjectMemberAccess(2, 7)).toBe(10);
    expect((await client.getProject(2, 'metadata')).default_branch).toBe('new');
    level = 30;
    vi.setSystemTime(Date.now() + 10001);
    expect(await client.getProjectMemberAccess(2, 7)).toBe(30);
  } finally { vi.useRealTimers(); }
});

it('holds at most five GET slots until their bodies settle and releases canceled waiters', async () => {
  const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
  const http = vi.fn(async () => new Response(new ReadableStream({ start(controller) { bodies.push(controller); } })));
  const client = new GitLabClient(loadConfig({}), http);
  const reads = Array.from({ length: 9 }, (_, i) => client.getProject(i + 1));
  await vi.waitFor(() => expect(bodies).toHaveLength(5));
  const aborted = new AbortController();
  const queued = client.getBranch(42, 'main', aborted.signal);
  aborted.abort(Error('case canceled'));
  await expect(queued).rejects.toThrow('case canceled');
  const finish = (c: ReadableStreamDefaultController<Uint8Array>) => { c.enqueue(Buffer.from('{}')); c.close(); };
  bodies.slice().forEach(finish);
  await vi.waitFor(() => expect(bodies).toHaveLength(9));
  bodies.slice(5).forEach(finish);
  await Promise.all(reads);
  expect(http).toHaveBeenCalledTimes(9);
});

it('checks files as one batch per distinct actor, retaining protected path and route validation', async () => {
  const http = vi.fn(async (url: string | URL | Request) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith('/projects/2')) return Response.json({ id: 2, default_branch: 'main' });
    if (path.includes('/members/all/')) return Response.json({ access_level: 20 });
    return new Response('data');
  });
  const client = new GitLabClient(loadConfig({ GITLAB_HUB_PROJECT_ID: '2' }), http);
  await client.readRepoFiles(2, 'main', ['a','b','c'], [7,7,8]);
  expect(http.mock.calls.filter(([url]) => String(url).includes('/members/all/'))).toHaveLength(2);
  for (const file of ['capabilities.json', 'ci/hooks/config', '.git/config', 'sub/%2F', 'terraform/state/value']) {
    await expect(client.readRepoFiles(2, 'main', ['a',file], [7])).rejects.toThrow();
  }
  await expect(client.readRepoFiles(2, 'main', ['a'], [7,null])).rejects.toThrow();
  expect(http.mock.calls.filter(([url]) => String(url).includes('/raw?'))).toHaveLength(3);
});

it('reads configuration presence from paginated tree entries, including a rules directory without a rule file', async () => {
  let rules = false;
  const http = vi.fn(async (url: string | URL | Request) => {
    const u = new URL(String(url)), route = u.pathname;
    if (route.endsWith('/projects/2')) return Response.json({ id: 2, default_branch: 'main', path_with_namespace: 'test/app' });
    if (route.endsWith('/user')) return Response.json({ id: 1, username: 'bot' });
    if (route.includes('/members/all/')) return Response.json({ access_level: 30 });
    if (route.includes('/projects/1/repository/files/') || route.endsWith('/branches/main')) return new Response(null, { status: 404 });
    if (route.includes('/repository/files/')) throw Error('Unexpected configuration file fetch');
    if (route.endsWith('/tree')) {
      if (u.searchParams.get('path')) return Response.json([{ name: rules ? 'rule.json' : 'README.md', type: 'blob' }]);
      if (u.searchParams.get('page') === '1') return Response.json(Array(100).fill({ name: 'src', type: 'tree' }), { headers: { 'x-next-page': '2' } });
      return Response.json([{ name: '.gitlab-ci.yml', type: 'blob' }, { name: '.opencodereview', type: 'tree' }]);
    }
    return Response.json([]);
  });
  const client = new GitLabClient(loadConfig({ GITLAB_HUB_PROJECT_ID: '1' }), http);
  await client.initBotIdentity();
  for (rules of [false, true]) {
    const view = await client.inspectProject(2, [7]);
    expect(view).toMatchObject({ hasCI: true, hasOcrRules: rules });
    expect(view.rootEntries).toHaveLength(40);
  }
});

it('does not restore a stale in-flight metadata read after a concurrent write or cache a failed GET', async () => {
  let done!: (r: Response) => void;
  const http = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise(resolve => { done = resolve; }))
    .mockResolvedValueOnce(Response.json({ id: 1 })).mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(Response.json({ id: 2, default_branch: 'new' }));
  const client = new GitLabClient(loadConfig({}), http);
  const old = client.getProject(2, 'metadata');
  await client.api('PUT', '/api/v4/projects/2', { name: 'rename' });
  done(Response.json({ id: 2, default_branch: 'old' }));
  await old;
  await expect(client.getProject(2, 'metadata')).rejects.toThrow('503');
  expect((await client.getProject(2, 'metadata')).default_branch).toBe('new');
});
