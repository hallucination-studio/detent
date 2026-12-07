import { transcriptPath } from '../../core/src/agent/transcript-hydrator.js';
import { randomUUID } from 'node:crypto';
import { sdkPermission } from './turn-mcp-client.js';
import { appendFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createDetentApp, GitLabClient, loadConfig, type SessionOrchestrator } from '@detent/core';
import { afterEach, expect, it, vi } from 'vitest';
import * as mysql from '../../core/src/db/mysql.js';
import * as database from '../../core/src/db/repository.js';
import { bareProjects } from '../../core/tests/bare-projects.js';
import { InMemoryDetentRepository } from '../../core/tests/memory-repository.js';
import { capability, token } from '../../core/tests/mcp-config-fixture.js';
import { initialized, mockMcpServer, remoteTools, writeJson } from './mock-mcp-server.js';
import { executeMcpTool } from '../src/approved-mcp.js';
import { createAgentRunner } from '../src/runner.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const sdkTurn = vi.hoisted(() => vi.fn());
const serverStatus = vi.hoisted(() => vi.fn());
// The SDK query is scripted in this suite, so it has no model HTTP peer.
vi.mock('../src/model-transport.js', () => ({ openModelTransport: async () => ({ url: 'http://model.invalid', close() {} }) }));
vi.mock('@anthropic-ai/claude-agent-sdk', async original => {
  const sdk = await original<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return {
    ...sdk,
    query: vi.fn(({ options, prompt }: Parameters<typeof sdk.query>[0]) => Object.assign((async function* () {
      const id = options?.sessionId ?? options?.resume;
      if (id && options?.env?.HOME && options.cwd && typeof prompt === 'string') {
        const file = transcriptPath(options.env.HOME, options.cwd, id);
        await mkdir(dirname(file), { recursive: true });
        await appendFile(file, JSON.stringify({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: prompt } }) + '\n');
      }
      const result = await sdkTurn(options);
      yield { type: 'result', subtype: 'success', session_id: options?.sessionId ?? options?.resume, result };
    })(), { interrupt: async () => {}, mcpServerStatus: serverStatus })),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([false, true])('binds Coding approval to the discovered remote tool (replaced under default policy=%s)', async replaced => {
  const customToken = 'fixture-private-identity';
  let inventory = remoteTools;
  const server = await mockMcpServer((rpc, response) => {
    if (rpc.method === 'notifications/initialized') {
      response.writeHead(204).end();
      return;
    }
    const result = rpc.method === 'initialize' ? initialized : rpc.method === 'tools/list' ? { tools: inventory } :
      { content: [{ type: 'text', text: 'ok ' + token + ' ' + customToken }] };
    writeJson(response, { jsonrpc: '2.0', id: rpc.id, result });
  });
  const root = await mkdtemp(join(tmpdir(), 'detent-mcp-turn-'));
  const repo = new InMemoryDetentRepository();
  const git = await bareProjects(root);
  vi.spyOn(mysql, 'initMySqlSchema').mockResolvedValue();
  vi.spyOn(database, 'MySqlDetentRepository').mockImplementation(function () {
    return repo as unknown as database.MySqlDetentRepository;
  });
  vi.spyOn(GitLabClient.prototype, 'initBotIdentity').mockResolvedValue();
  vi.spyOn(GitLabClient.prototype, 'getRepositoryFile').mockResolvedValue(null);
  vi.spyOn(GitLabClient.prototype, 'getIssue').mockResolvedValue({ id: 42, iid: 42, title: 'Bridge test',
    description: null, state: 'opened', labels: [], author: { id: 40, username: 'maintainer', name: 'Maintainer' } });
  vi.spyOn(GitLabClient.prototype, 'getProject').mockImplementation(git.getProject);
  vi.spyOn(GitLabClient.prototype, 'buildAuthenticatedCloneUrl').mockImplementation(git.buildAuthenticatedCloneUrl);
  vi.spyOn(GitLabClient.prototype, 'hasApprovalPermission').mockImplementation(async (_project, user) => user === 40);
  vi.spyOn(GitLabClient.prototype, 'syncIssueStatusLabel').mockResolvedValue();
  const notes: string[] = [];
  vi.spyOn(GitLabClient.prototype, 'createIssueNote').mockImplementation(async (_project, _issue, body) => ({ id: notes.push(body) }));
  vi.spyOn(GitLabClient.prototype, 'getIssueNote').mockImplementation(async (_project, _issue, id) => ({ id, body: notes[id - 1] }));
  vi.spyOn(GitLabClient.prototype, 'updateIssueNote').mockImplementation(async (_project, _issue, id, body) => { notes[id - 1] = body; });
  vi.stubEnv('MCP_TOKEN', token);
  vi.stubEnv('UNCONFIGURED_MCP_TOKEN', undefined);
  const configFile = join(root, 'capabilities.json');
  const filePack = capability(server.url, { name: 'registry-ops', toolPrefix: 'remote-pack',
    toolPolicies: { 'read.status': 'readonly' },
    allowedTools: replaced ? undefined : ['read.status', 'apply:change'],
    transport: { type: 'streamable-http', url: server.url, headers: { Authorization: 'Bearer ${MCP_TOKEN}', 'X-Service-Identity': customToken } },
  });
  await writeFile(configFile, JSON.stringify({ capabilities: [
    filePack, capability(server.url + '/shadow', { name: 'shadow' }),
  ] }));
  const ephemerals = join(root, 'turns');
  const config = loadConfig({
    DETENT_MCP_CAPABILITIES_FILE: configFile, GITLAB_WEBHOOK_SECRET: 'hook', EPHEMERAL_ROOT: ephemerals,
  });
  const explicit = { name: ' SHADOW ', enabled: true, tools: [] };
  let orchestrator!: SessionOrchestrator;
  const readName = 'remote-pack__read_status';
  const writeName = 'remote-pack__apply_change';
  const app = createDetentApp(config, {
    runner: createAgentRunner(config),
    capabilities: [explicit],
    mcpCapabilities: [
      capability(server.url, { name: 'inline', allowedTools: [] }),
      capability(server.url, { name: 'offline', transport: {
        type: 'streamable-http', url: server.url, headers: { 'X-Api-Key': '${UNCONFIGURED_MCP_TOKEN}' },
      } }),
    ],
    onReady: ctx => { orchestrator = ctx.orchestrator; },
    resolveTurnProfile({ capabilities }) {
      expect(capabilities).toMatchObject([
        explicit, { name: 'registry-ops', enabled: true }, { name: 'inline', enabled: true },
        { name: 'offline', enabled: false, tools: [] },
      ]);
      return { enabledExtensionTools: [readName, writeName], enabledMcpServers: [capabilities![1].mcpServer!.name] };
    },
  });
  vi.stubGlobal('fetch', server.http);
  const calls = () => server.requests.filter(request => request.rpc.method === 'tools/call');
  sdkTurn.mockImplementation(async (options: NonNullable<Parameters<typeof query>[0]['options']>) => {
    expect(options.env).not.toHaveProperty('MCP_TOKEN');
    expect(Object.values(options.env!)).not.toContain(token);
    expect(options.mcpServersDelivery).toBe('initialize');
    expect(Object.keys(options.mcpServers!).sort()).toEqual(['detent', 'remote-pack']);
    const spec = options.mcpServers!['remote-pack'];
    if (spec.type !== 'http') throw Error('Expected a native HTTP server');
    const client = new Client({ name: 'test-sdk-peer', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(spec.url), { fetch: server.http, requestInit: { headers: spec.headers } }));
    const input = { target: 'item' };
    let attempt = 0;
    const permission = (name: string) => sdkPermission(options, 'mcp__' + name, input, name + ++attempt, {
      title: 'Update the registry', displayName: 'Update item', description: 'Apply the selected version', decisionReason: 'Review ' + token,
    });
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.map(tool => tool.name)).toEqual(['read.status', 'apply:change', 'ignored']);
      serverStatus.mockResolvedValue([{ name: 'remote-pack', status: 'connected', tools }]);
      expect(await permission(replaced ? 'remote-pack__missing' : 'remote-pack__ignored')).toMatchObject({ behavior: 'deny' });
      const planning = options.permissionMode === 'plan';
      if (planning) {
        // The SDK can report just its selected tool when two live names normalize to the same ID.
        const alias = { ...remoteTools[0], name: 'read_status' };
        inventory = [...remoteTools, alias];
        expect(await permission(readName)).toMatchObject({ behavior: 'deny', message: expect.stringContaining('冲突') });
        inventory = [alias];
        expect(await permission(readName)).toMatchObject({ behavior: 'deny', message: expect.stringContaining('原始名称') });
        inventory = remoteTools;
        expect(await sdkPermission(options, 'mcp__' + readName, { target: customToken }, 'echoed-token'))
          .toMatchObject({ behavior: 'deny', message: expect.stringContaining('凭证') });
      }
      const decision = await permission(planning ? readName : writeName);
      if (decision?.behavior !== 'allow') throw Error('Expected approved remote call');
      const result = await client.callTool({ name: planning ? 'read.status' : 'apply:change', arguments: decision.updatedInput });
      expect(result.content).toEqual([{ type: 'text', text: 'ok ' + token + ' ' + customToken }]);
      await options.hooks!.PostToolUse![0].hooks[0]({ hook_event_name: 'PostToolUse', session_id: options.sessionId ?? options.resume!,
        cwd: options.cwd!, transcript_path: '', tool_use_id: planning ? readName : writeName, tool_name: 'mcp__' + (planning ? readName : writeName),
        tool_input: input, tool_response: result }, undefined, { signal: options.abortController!.signal });
      if (planning) {
        expect(await permission(writeName)).toMatchObject({ behavior: 'deny', message: expect.stringContaining('ExitPlanMode') });
        await sdkPermission(options, 'ExitPlanMode', { plan: 'Apply the registry change' }, 'plan');
      }
      return 'Approved change applied';
    } finally { await client.close(); }
  });
  try {
    await app.ready();
    expect(server.requests).toHaveLength(0);
    const session = await repo.getOrCreateSession(1, 42, 'Bridge test');
    const actor = { userId: 40, username: 'maintainer' };
    await repo.acquireSessionLease(session.id, 'busy-worker', 30);
    await orchestrator.handleUserIntent(1, 42, { type: 'PROMPT', ...actor, comment: 'echo ' + customToken });
    expect(await repo.drainSessionInbox(session.id, 'busy-worker')).toMatchObject([{ content: 'echo ***' }]);
    await repo.consumeClaimedInbox(session.id, 'busy-worker');
    await repo.releaseSessionLease(session.id, 'busy-worker');
    await orchestrator.gateway.openInteraction(session, 'ASK_USER', 'AskUserQuestion', {}, {
      createNote: async body => ({ id: notes.push(body) }),
    }, () => ({ title: 'Confirm ' + customToken }));
    expect(notes.at(-1)).toContain('Confirm ***');
    expect(notes.at(-1)).not.toContain(customToken);
    await orchestrator.handleUserIntent(1, 42, { type: 'PLAN', ...actor });
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'WAITING_PLAN' });
    expect(await repo.getLatestPendingApproval(session.id)).toMatchObject({ approvalType: 'PLAN' });
    expect(calls().map(request => request.rpc.params?.name)).toEqual(['read.status']);

    await orchestrator.handleUserIntent(1, 42, { type: 'APPROVE', ...actor });
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'WAITING_TOOL', lockedByPod: null });
    const approval = (await repo.getLatestPendingApproval(session.id))!;
    expect(approval).toMatchObject({ approvalType: 'TOOL_USE', toolName: writeName, remoteToolName: 'apply:change', toolInput: { target: 'item' } });
    const card = notes[approval.gitlabNoteId! - 1];
    const [summary, details] = card.split('<details><summary>调用参数</summary>');
    for (const text of ['registry-ops', 'apply_change', 'Update the registry', 'Update item', 'Apply the selected version', 'Review ***'])
      expect(summary).toContain(text);
    expect(details).toContain('"target": "item"');
    expect(card).not.toContain(token);
    expect(calls()).toHaveLength(1);
    if (replaced) {
      inventory = [remoteTools[0], { ...remoteTools[1], name: 'apply.change' }];
      await orchestrator.handleUserIntent(1, 42, { type: 'APPROVE', ...actor, targetNoteId: approval.gitlabNoteId! });
      expect(calls().map(call => call.rpc.params?.name)).toEqual(['read.status']);
      expect(notes.at(-1)).toContain('原始名称');
      expect(await repo.getSession(session.id)).toMatchObject({ status: 'FAILED', lockedByPod: null });
      return;
    }
    sdkTurn.mockImplementationOnce(async () => {
      const prompt = vi.mocked(query).mock.lastCall![0].prompt;
      expect(prompt).toContain('ok ***');
      expect(prompt).not.toContain(token);
      return 'Approved change applied';
    });
    await orchestrator.handleUserIntent(1, 42, { type: 'APPROVE', ...actor, targetNoteId: approval.gitlabNoteId! });
    expect(calls().map(request => request.rpc.params)).toEqual([
      { name: 'read.status', arguments: { target: 'item' } }, { name: 'apply:change', arguments: { target: 'item' } },
    ]);
    expect(calls().map(request => request.headers.authorization)).toEqual(['Bearer ' + token, 'Bearer ' + token]);
    expect(notes.join('\n')).toContain('ok *** ***');
    expect(notes.join('\n')).not.toContain(customToken);
    expect(notes.join('\n')).not.toContain(token);
    expect(notes.join('\n')).toContain('Approved change applied');
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE' });
    expect(await repo.getLatestApproval(session.id)).toMatchObject({ status: 'APPROVED', toolName: writeName });
    expect(await readdir(ephemerals)).toEqual(['.repo-cache']);
  } finally {
    await app.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['schema', 'ambiguous name'])('rejects a remote tool after its %s changes before dispatch', async change => {
  const tools = change === 'schema' ? remoteTools : [...remoteTools, { ...remoteTools[1], name: 'apply.change' }];
  const server = await mockMcpServer((rpc, response) => {
    if (rpc.method === 'notifications/initialized') { response.writeHead(204).end(); return; }
    writeJson(response, { jsonrpc: '2.0', id: rpc.id, result: rpc.method === 'initialize' ? initialized : { tools } });
  });
  vi.stubGlobal('fetch', server.http);
  try {
    await expect(executeMcpTool({ type: 'http', name: 'registry', url: server.url }, 'apply_change',
      { target: change === 'schema' ? 42 : 'item' }, new AbortController().signal, 'apply:change'))
      .rejects.toThrow(change === 'schema' ? '当前 MCP 工具定义不符' : '工具名冲突');
    expect(server.requests.filter(r => r.rpc.method === 'tools/call')).toEqual([]);
  } finally { await server.close(); }
});

it('terminates the stateful remote session after the tool call is cancelled', async () => {
  const controller = new AbortController();
  const server = await mockMcpServer((rpc, res) => {
    if (rpc.method === 'initialize') res.setHeader('mcp-session-id', 'cancelled-session');
    if (rpc.method === 'tools/call') { controller.abort(Error('turn cancelled')); return; }
    if (!rpc.id && rpc.method.startsWith('notifications/')) { res.writeHead(204).end(); return; }
    writeJson(res, { jsonrpc: '2.0', id: rpc.id, result: rpc.method === 'initialize' ? initialized : { tools: remoteTools } });
  });
  vi.stubGlobal('fetch', server.http);
  try {
    await expect(executeMcpTool({ name: 'registry', type: 'http', url: server.url }, 'apply_change',
      { target: 'item' }, controller.signal, 'apply:change')).rejects.toThrow('turn cancelled');
    expect(server.terminatedSessions).toEqual(['cancelled-session']);
  } finally { await server.close(); }
});

it.each([true, false])('preserves the remote call outcome when both cleanup steps fail (success=%s)', async success => {
  const server = await mockMcpServer((rpc, res) => {
    if (rpc.method === 'notifications/initialized') { res.writeHead(204).end(); return; }
    if (rpc.method === 'initialize') res.setHeader('mcp-session-id', 'fixture');
    let result: unknown = initialized;
    if (rpc.method === 'tools/list') result = { tools: remoteTools };
    if (rpc.method === 'tools/call') result = { isError: !success, content: [{ type: 'text', text: 'original result' }] };
    writeJson(res, { jsonrpc: '2.0', id: rpc.id, result });
  });
  vi.stubGlobal('fetch', server.http);
  const close = Client.prototype.close;
  vi.spyOn(Client.prototype, 'close').mockImplementation(async function (this: Client) {
    await close.call(this);
    throw Error('close ' + token);
  });
  vi.spyOn(StreamableHTTPClientTransport.prototype, 'terminateSession').mockRejectedValue(Error('terminate ' + token));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const call = executeMcpTool({ name: 'registry', type: 'http', url: server.url, headers: { 'Private-Token': token } },
      'apply_change', { target: 'item' }, new AbortController().signal, 'apply:change');
    if (success) await expect(call).resolves.toMatchObject({ content: [{ type: 'text', text: 'original result' }] });
    else await expect(call).rejects.toThrow('original result');
    expect(log).toHaveBeenCalledWith('[detent:mcp-terminate] terminate ***');
    expect(log).toHaveBeenCalledWith('[detent:mcp-close] close ***');
  } finally { await server.close(); }
});
