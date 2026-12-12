import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdtemp, mkdir, readFile, readlink, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { hasPersistedSession } from '../src/worker.js';
import { issueRunner } from '../src/runner.js';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const patch = fileURLToPath(new URL('../../dsh/ops.patch.yml', import.meta.url));
const deliveryTool = 'mcp__delivery__read_issue_context';
const allowed = new Set([
  'skill',
  'subagent',
  'subagent_fork',
  'send_message',
  'wait_agent',
  'list_agents',
  'todo_write',
  deliveryTool,
]);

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
  const completions: Array<{ model: string; authenticated: boolean; effort: string; tokens: number }> = [];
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
                tools: [
                  {
                    name: 'read_issue_context',
                    description: 'Issue facts',
                    inputSchema: { type: 'object', properties: {} },
                  },
                ],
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
          model: body.model,
          effort: body.reasoning_effort,
          tokens: body.max_completion_tokens ?? body.max_tokens,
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
    expect(completions.at(-1)).toEqual({ model, authenticated: true, effort: 'low', tokens: 1024 });
  }, 40000);

  it('excludes shell, host filesystem, schedulers, workflow, web, UI, plugin and Office tools', () => {
    expect(modelRequests.length).toBeGreaterThan(0);
    const forbidden =
      /^(schedule_.*|bash|pwsh|read|glob|grep|write|edit|apply_patch|workflow|web_fetch|web_search|ask_user_question|.*mcp_resource.*|.*plugin.*|.*office.*|document_.*)$/;
    for (const names of modelRequests) {
      expect(names).toEqual(expect.arrayContaining(['skill', 'subagent', 'todo_write', deliveryTool]));
      expect(names.filter((name) => forbidden.test(name))).toEqual([]);
    }
  });

  it('advertises the exact skills, planning, delegation and delivery tool set', () => {
    expect(modelRequests.length).toBeGreaterThan(0);
    for (const names of modelRequests) expect([...names].sort()).toEqual([...allowed].sort());
  });
});
