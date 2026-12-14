import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdtemp, mkdir, readFile, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { extractTurnResponse, hasPersistedSession } from '../src/worker.js';
import { issueRunner } from '../src/runner.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const patch = fileURLToPath(new URL('../../dsh/ops.patch.yml', import.meta.url));
const deliveryTools = [
  'read_issue_context', 'find_lessons', 'propose_release', 'record_lesson', 'propose_sop_change', 'propose_skill_change',
];
const deliveryNames = deliveryTools.map((name) => 'mcp__delivery__' + name);
const allowed = new Set([
  'skill',
  'subagent',
  'subagent_fork',
  'send_message',
  'wait_agent',
  'list_agents',
  'todo_write',
  ...deliveryNames,
]);

it('preserves the root analysis across a subagent-settled splice without exposing tool steps or thinking', () => {
  const message = (...content: unknown[]) => ({ type: 'assistant/message', data: { message: { content } } });
  const text = (text: string) => ({ type: 'text', text });
  const steps = [
    message(text('intermediate'), { type: 'tool-call' }),
    message({ type: 'tool_use' }, text('tool step')),
    message({ type: 'reasoning', text: 'internal' }, text('   ')),
  ];
  const primary = '根因分析。'.repeat(800);
  const analysis = message({ type: 'thinking', text: 'private' }, text(primary), text('结论。'));
  expect(extractTurnResponse(steps, 'fallback')).toBe('fallback');
  expect(extractTurnResponse([...steps, analysis], 'fallback')).toBe(primary + '结论。');
  expect(extractTurnResponse([
    ...steps, analysis, message(text(' ' + primary + '结论。\n')),
    { type: 'agent/inbox/spliced', data: { inserted: [{ type: 'subagent-settled' }] } },
    message({ type: 'reasoning', text: 'internal' }, text('补充证据。')),
  ], '补充证据。')).toBe(primary + '结论。\n\n补充证据。');
});

async function jsonBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// A deterministic provider reply keeps the real SDK turn entirely on loopback.
function completedMessage() {
  const events = [
    {
      type: 'message_start',
      message: {
        id: 'profile-test',
        model: 'deepseek-v4-flash',
        usage: { input_tokens: 3, output_tokens: 0 },
      },
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'OK' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

describe('production DSH profile', () => {
  const token = randomBytes(24).toString('hex');
  const mcpRequests: Array<{ method: string; authenticated: boolean }> = [];
  const modelRequests: string[][] = [];
  const instructions: string[] = [];
  const requestedModels: string[] = [];
  const completions: Record<string, unknown>[] = [];
  let root: string;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    try {
      const body = await jsonBody(request);
      if (request.url === '/mcp') {
        const authenticated = request.headers.authorization === `Bearer ${token}`;
        mcpRequests.push({ method: body.method, authenticated });
        if (!authenticated) {
          response.writeHead(401).end();
          return;
        }
        if (body.id === undefined) {
          response.writeHead(202).end();
          return;
        }
        const result =
          body.method === 'initialize'
            ? {
                protocolVersion: body.params.protocolVersion,
                capabilities: { tools: {} },
                serverInfo: { name: 'delivery', version: '1' },
              }
            : {
                tools: deliveryTools.map((name) => ({
                  name, description: name, inputSchema: { type: 'object', properties: {} },
                })),
              };
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
        return;
      }
      requestedModels.push(body.model);
      instructions.push(JSON.stringify([body.system, body.messages]));
      if (request.url === '/gateway/v1/chat/completions') {
        completions.push({
          ...body,
          authenticated: request.headers.authorization === 'Bearer test-only',
        });
        modelRequests.push(body.tools.map((t: { function: { name: string } }) => t.function.name));
        const chunks = [
          { index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: null },
          { index: 0, delta: {}, finish_reason: 'stop' },
        ].map(
          (choice) =>
            'data: ' +
            JSON.stringify({
              id: 'chatcmpl-profile',
              object: 'chat.completion.chunk',
              created: 1,
              model: body.model,
              choices: [choice],
            }) +
            '\n\n',
        );
        response
          .writeHead(200, { 'Content-Type': 'text/event-stream' })
          .end(chunks.join('') + 'data: [DONE]\n\n');
        return;
      }
      modelRequests.push(body.tools.map((tool: { name: string }) => tool.name));
      response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(completedMessage());
    } catch {
      response.writeHead(400).end();
    }
  });

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'detent-sdk-test-'));
    const project = join(root, 'project');
    const worktree = join(project, 'worktree');
    const sessionHome = join(root, 'session-home');
    await mkdir(project);
    await Promise.all([mkdir(join(project, '.git')), mkdir(worktree), mkdir(sessionHome)]);
    await writeFile(join(project, 'AGENTS.md'), 'parent-instruction-marker');
    await writeFile(join(worktree, 'AGENTS.md'), 'workspace-instruction-marker');
    await writeFile(join(worktree, 'CLAUDE.md'), 'alternate-instruction-marker');
    await writeFile(join(worktree, 'AGENTS.local.md'), 'overlay-instruction-marker');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const config = {
      profile: 'sdk' as const,
      patches: [patch],
      cwd: worktree,
      processCwd: worktree,
      dshHome: sessionHome,
      requestTimeoutMs: 15_000,
      env: {
        HOME: sessionHome,
        PATH: process.env.PATH,
        LANG: 'C',
        DEEPSEEK_API_KEY: 'test-only',
        DEEPSEEK_BASE_URL: url,
        BOT_TURN_TOKEN: token,
        BOT_MCP_URL: `${url}/mcp`,
      },
    };
    expect(await hasPersistedSession(sessionHome, 'profile-check')).toBe(false);
    {
      await using harness = new DeepSeekHarness(config);
      const result = await harness.session('profile-check').run('Report readiness.');
      expect(result.finishReason).toBe('completed');
    }
    expect(await hasPersistedSession(sessionHome, 'profile-check')).toBe(true);
    await using restored = new DeepSeekHarness(config);
    const resumed = await restored.resumeSession('profile-check');
    expect((await resumed.run('Report readiness again.')).finishReason).toBe('completed');
  }, 30_000);

  afterAll(async () => {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('authenticates every MCP request with the current turn bearer', () => {
    expect(mcpRequests.map((r) => r.method)).toEqual(expect.arrayContaining(['initialize', 'tools/list']));
    expect(mcpRequests.every((r) => r.authenticated)).toBe(true);
  });

  it('loads workspace instructions only from cwd/AGENTS.md, including on resume', () => {
    expect(instructions.length).toBeGreaterThanOrEqual(2);
    for (const prompt of instructions.slice(0, 2)) {
      expect(prompt).toContain('workspace-instruction-marker');
      expect(prompt).not.toMatch(/(parent|alternate|overlay)-instruction-marker/);
    }
  });

  it('uses the configured endpoint and the selected SDK model when resuming a worker', async () => {
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const actor = {
      projectId: 1,
      issueIid: 7,
      speakerId: 2,
      speakerUsername: 'operator',
      triggerEventId: 'switch',
      eventKind: 'issue_comment' as const,
    };
    const options = {
      dataRoot: root,
      patch,
      mcpUrl: url + '/mcp',
      timeoutMs: 15000,
    };
    const worktree = join(root, 'issues/1-7/worktree');
    for (const model of ['deepseek-flash', 'deepseek-v4-pro']) {
      const run = issueRunner({
        ...options,
        env: {
          PATH: process.env.PATH,
          DEEPSEEK_API_KEY: 'test-only',
          DEEPSEEK_BASE_URL: url,
          provider: 'deepseek-official',
          model,
        },
      });
      await run({ actor, event: { message: 'Ready?' } }, token);
      expect(requestedModels.at(-1)).toBe(model);
      expect(instructions.at(-1)).toContain('Issue 工作契约');
      expect(await readlink(join(worktree, 'AGENTS.md'))).toBe(join(dirname(patch), 'AGENTS.md'));
      expect(await readFile(join(worktree, 'AGENTS.md'), 'utf8')).toContain('Issue 工作契约');
      for (const path of ['constitution', 'sop', 'policy', 'skills'])
        await expect(lstat(join(worktree, path))).rejects.toMatchObject({ code: 'ENOENT' });
      if (model === 'deepseek-flash') {
        await unlink(join(worktree, 'AGENTS.md'));
        await symlink(join(root, 'old-bundle/AGENTS.md'), join(worktree, 'AGENTS.md'));
      }
    }
    const model = 'user-selected-model';
    const run = issueRunner({
      ...options,
      env: {
        PATH: process.env.PATH,
        provider: 'openai-compatible',
        BOT_REASONING_EFFORT: 'low',
        BOT_MAX_TOKENS: '1024',
        BOT_THINKING_FORMAT: 'openai',
        model,
        DEEPSEEK_BASE_URL: url + '/gateway/v1',
        DEEPSEEK_API_KEY: 'test-only',
      },
    });
    expect(await run({ actor, event: { message: 'Ready?' } }, token)).toBe('OK');
    expect(completions.at(-1)).toMatchObject({
      model, authenticated: true, reasoning_effort: 'low', max_completion_tokens: 1024,
    });
    expect(completions.at(-1)).not.toHaveProperty('max_tokens');
    expect(completions.at(-1)).not.toHaveProperty('enable_thinking');
    expect(completions.at(-1)).not.toHaveProperty('thinking');
  }, 40000);

  it('sends DashScope and DeepSeek thinking controls through the real SDK', async () => {
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    // Route only the transport to loopback. Keep the real hostname in the worker environment for detection.
    const gateway = 'openai-compatible.patch.yml';
    const config = await readFile(join(dirname(patch), gateway), 'utf8');
    const base = 'baseURL: !!js process.env.DEEPSEEK_BASE_URL';
    expect(config).toContain(base);
    await writeFile(join(root, gateway), config.replace(base, 'baseURL: ' + url + '/gateway/v1'));
    const ops = join(root, 'ops.patch.yml');
    await symlink(patch, ops);
    const actor = {
      projectId: 1, issueIid: 8, speakerId: 2, speakerUsername: 'operator',
      triggerEventId: 'thinking', eventKind: 'issue_comment' as const,
    };
    const model = 'deepseek-v4-flash';
    async function request(env: NodeJS.ProcessEnv) {
      const run = issueRunner({
        dataRoot: root, patch: ops, rulesRoot: dirname(dirname(patch)), mcpUrl: url + '/mcp', timeoutMs: 15000,
        env: {
          PATH: process.env.PATH, provider: 'openai-compatible', model, DEEPSEEK_API_KEY: 'test-only',
          DEEPSEEK_BASE_URL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
          BOT_MAX_TOKENS: '8192', BOT_REASONING_EFFORT: 'medium', ...env,
        },
      });
      const count = completions.length;
      expect(await run({ actor, event: { message: 'Ready?' } }, token)).toBe('OK');
      expect(completions).toHaveLength(count + 1);
      return completions[count];
    }
    const dashscope = await request({});
    expect(dashscope).toMatchObject({
      model, authenticated: true, enable_thinking: true, reasoning_effort: 'high', max_tokens: 8192,
    });
    for (const field of ['thinking', 'thinking_budget', 'thinking_token_budget', 'thinking_budget_tokens', 'max_completion_tokens'])
      expect(dashscope).not.toHaveProperty(field);
    expect(await request({ BOT_REASONING_EFFORT: 'minimal' })).toMatchObject({
      enable_thinking: true, reasoning_effort: 'low',
    });
    expect(await request({ BOT_REASONING_EFFORT: 'max' })).toMatchObject({
      enable_thinking: true, reasoning_effort: 'max',
    });
    const off = await request({ BOT_REASONING_EFFORT: 'off' });
    expect(off).toMatchObject({ enable_thinking: false, max_tokens: 8192 });
    expect(off).not.toHaveProperty('reasoning_effort');
    const override = await request({
      model: 'qwen-test', BOT_THINKING_FORMAT: 'openai', BOT_MAX_TOKENS_FIELD: 'max_completion_tokens',
    });
    expect(override).toMatchObject({ reasoning_effort: 'medium', max_completion_tokens: 8192 });
    expect(override).not.toHaveProperty('enable_thinking');
    expect(override).not.toHaveProperty('max_tokens');
    const deepseek = await request({
      DEEPSEEK_BASE_URL: url + '/gateway/v1', BOT_THINKING_FORMAT: 'deepseek',
      BOT_MAX_TOKENS_FIELD: 'max_tokens', BOT_THINKING_BUDGET_FIELD: 'thinking_budget_tokens',
    });
    expect(deepseek).toMatchObject({
      thinking: { type: 'enabled' }, reasoning_effort: 'medium', max_tokens: 8192,
      thinking_budget_tokens: expect.any(Number),
    });
    expect(deepseek).not.toHaveProperty('enable_thinking');
    expect(deepseek).not.toHaveProperty('max_completion_tokens');
  }, 60000);

  it('excludes shell, host filesystem, schedulers, workflow, web, UI, plugin and Office tools', () => {
    expect(modelRequests.length).toBeGreaterThan(0);
    const forbidden =
      /^(schedule_.*|bash|pwsh|read|glob|grep|write|edit|apply_patch|workflow|web_fetch|web_search|ask_user_question|.*mcp_resource.*|.*plugin.*|.*office.*|document_.*)$/;
    for (const names of modelRequests) {
      expect(names).toEqual(expect.arrayContaining(['skill', 'subagent', 'todo_write', ...deliveryNames]));
      expect(names.filter((name) => forbidden.test(name))).toEqual([]);
    }
  });

  it('advertises the exact skills, planning, delegation and delivery tool set', () => {
    expect(modelRequests.length).toBeGreaterThan(0);
    for (const names of modelRequests) expect([...names].sort()).toEqual([...allowed].sort());
  });
});
