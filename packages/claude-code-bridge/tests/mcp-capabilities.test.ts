import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { createDetentApp, GitLabClient, loadConfig, type SessionOrchestrator } from '@detent/core';
import { afterEach, expect, it, vi } from 'vitest';
import * as mysql from '../../core/src/db/mysql.js';
import * as database from '../../core/src/db/repository.js';
import { bareProjects } from '../../core/tests/bare-projects.js';
import { InMemoryDetentRepository } from '../../core/tests/memory-repository.js';
import { capability, initialized, mockMcpServer, remoteTools, token, writeJson } from '../../core/tests/mock-mcp-server.js';
import { createAgentRunner } from '../src/runner.js';
import { turnMcpClient } from './turn-mcp-client.js';

const sdkTurn = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/claude-agent-sdk', async original => {
  const sdk = await original<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return {
    ...sdk,
    query: vi.fn(({ options }: Parameters<typeof sdk.query>[0]) => Object.assign((async function* () {
      const result = await sdkTurn(options);
      yield { type: 'result', subtype: 'success', session_id: options?.sessionId ?? options?.resume, result };
    })(), { interrupt: async () => {} })),
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('wires onReady packs into profile resolution and permits an MCP mutation only after Coding approval', async () => {
  const server = await mockMcpServer((rpc, response) => {
    if (rpc.method === 'notifications/initialized') {
      response.writeHead(204).end();
      return;
    }
    const result = rpc.method === 'initialize' ? initialized : rpc.method === 'tools/list' ? { tools: remoteTools } :
      { structuredContent: { status: 'ok', echoed: token } };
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
  vi.spyOn(GitLabClient.prototype, 'updateIssueNote').mockImplementation(async (_project, _issue, id, body) => { notes[id - 1] = body; });
  vi.stubGlobal('fetch', server.http);
  vi.stubEnv('MCP_TOKEN', token);
  vi.stubEnv('UNCONFIGURED_MCP_TOKEN', undefined);
  const configFile = join(root, 'capabilities.json');
  const filePack = capability(server.url, {
    toolPolicies: { 'read.status': 'readonly' }, allowedTools: ['read.status', 'apply:change'],
    transport: { type: 'streamable-http', url: server.url, headers: { Authorization: 'Bearer ${MCP_TOKEN}' } },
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
        explicit, { name: 'remote-pack', enabled: true }, { name: 'inline', enabled: true },
        { name: 'offline', enabled: false, tools: [] },
      ]);
      return { enabledExtensionTools: capabilities![1].tools.map(tool => tool.name) };
    },
  });
  const calls = () => server.requests.filter(request => request.rpc.method === 'tools/call');
  sdkTurn.mockImplementation(async (options: NonNullable<Parameters<typeof query>[0]['options']>) => {
    expect(options.env).not.toHaveProperty('MCP_TOKEN');
    expect(Object.values(options.env!)).not.toContain(token);
    const client = turnMcpClient(options);
    const result = { content: [{ type: 'text', text: '{"status":"ok","echoed":"***"}' }] };
    if (options.permissionMode === 'plan') {
      await expect(client.call(readName, { target: 'item' })).resolves.toEqual(result);
      await expect(client.call(writeName, { target: 'item' })).rejects.toThrow('detent_submit_plan');
      return 'Plan complete';
    }
    expect(await client.call(writeName, { target: 'item' })).toEqual(result);
    return 'Approved change applied';
  });
  try {
    await app.ready();
    expect(server.requests.map(request => request.url)).not.toContain('/mcp/shadow');
    const session = await repo.getOrCreateSession(1, 42, 'Bridge test');
    const actor = { userId: 40, username: 'maintainer' };
    await orchestrator.handleUserIntent(1, 42, { type: 'PLAN', ...actor });
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'WAITING_PLAN' });
    expect(await repo.getLatestPendingApproval(session.id)).toMatchObject({ approvalType: 'PLAN' });
    expect(calls().map(request => request.rpc.params?.name)).toEqual(['read.status']);

    await orchestrator.handleUserIntent(1, 42, { type: 'APPROVE', ...actor });
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'WAITING_TOOL', lockedByPod: null });
    const approval = (await repo.getLatestPendingApproval(session.id))!;
    expect(approval).toMatchObject({ approvalType: 'TOOL_USE', toolName: writeName, toolInput: { target: 'item' } });
    const card = notes[approval.gitlabNoteId! - 1];
    for (const text of [approval.id, 'remote-pack', 'apply:change', '"target": "item"']) expect(card).toContain(text);
    expect(calls()).toHaveLength(1);
    await orchestrator.handleUserIntent(1, 42, { type: 'APPROVE', ...actor, targetNoteId: approval.gitlabNoteId! });
    expect(calls().map(request => request.rpc.params)).toEqual([
      { name: 'read.status', arguments: { target: 'item' } }, { name: 'apply:change', arguments: { target: 'item' } },
    ]);
    expect(calls().map(request => request.headers.authorization)).toEqual(['Bearer ' + token, 'Bearer ' + token]);
    expect(notes.join('\n')).not.toContain(token);
    expect(notes.join('\n')).toContain('Approved change applied');
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE' });
    expect(await repo.getLatestApproval(session.id)).toMatchObject({ status: 'APPROVED', toolName: writeName });
    expect(await readdir(ephemerals)).toEqual([]);
  } finally {
    await app.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
});
