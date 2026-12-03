import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  configuredSecrets, createDetentApp, GitLabClient, loadConfig, loadMcpCapabilitiesFile, logError,
  parseMcpCapabilitiesConfig,
} from '../src/index.js';
import * as mysql from '../src/db/mysql.js';
import { resolveMcpCapabilities } from '../src/extensions/mcp-config.js';
import { capability, endpoint, token } from './mcp-config-fixture.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('redacts disabled setup hints using credentials from later servers', () => {
  vi.stubEnv('MISSING_MCP_CREDENTIAL', undefined);
  const packs = resolveMcpCapabilities([
    capability(endpoint, { name: 'offline', setupHint: 'Configure ' + token, transport: {
      url: endpoint, type: 'sse', headers: { Authorization: 'Bearer ${MISSING_MCP_CREDENTIAL}' },
    } }),
    capability(endpoint, { transport: { url: endpoint, type: 'sse', headers: { 'X-Identity': token } } }),
  ], new Set());
  expect(packs[0]).toMatchObject({ enabled: false, setupHint: 'Configure ***' });
});

it('redacts newly registered MCP credentials in GitLab responses and logs without explicit secrets', async () => {
  const config = loadConfig({});
  const client = new GitLabClient(config, async () => Response.json({ detail: 'unique-regression-secret' }));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  configuredSecrets(config, [{ type: 'http', name: 'remote', url: endpoint, headers: { 'X-Custom': 'unique-regression-secret' } }]);
  logError('remote', Error('echo unique-regression-secret'));
  expect(log).toHaveBeenCalledWith('[detent:remote] echo ***');
  expect(await client.api('GET', '/api/v4/projects/42')).toEqual({ detail: '***' });
});

it('reads and validates capability files and trims the configured filename', async () => {
  const root = await mkdtemp(join(tmpdir(), 'detent-mcp-config-'));
  try {
    const file = join(root, 'capabilities.json');
    const config = capability(endpoint, {
      name: ' Remote-Pack ', defaultPolicy: 'always_approve', toolPolicies: { 'read.status': 'readonly' },
      approverTier: 'prod', timeoutMs: 500, toolPrefix: 'remote.', allowedTools: ['read.status'],
      transport: { type: 'streamable-http', url: endpoint, headers: { Authorization: 'Bearer ${MCP_TOKEN}' } },
    });
    await writeFile(file, JSON.stringify({ capabilities: [config, capability(endpoint, { name: 'other', timeoutMs: 120_000 })] }));
    await expect(loadMcpCapabilitiesFile(file)).resolves.toEqual([
      { ...config, name: 'Remote-Pack' }, expect.objectContaining({ name: 'other', timeoutMs: 120_000 }),
    ]);
    expect(loadConfig({ DETENT_MCP_CAPABILITIES_FILE: ' ' + file + ' ' }).mcpCapabilitiesFile).toBe(file);
    expect(loadConfig({ DETENT_MCP_CAPABILITIES_FILE: '  ' }).mcpCapabilitiesFile).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('rejects invalid JSON, normalized duplicate names, and invalid fields without echoing values', () => {
  expect(() => parseMcpCapabilitiesConfig('{"Authorization":"Bearer ' + token)).toThrow(/^Invalid MCP capability configuration JSON$/);
  expect(() => parseMcpCapabilitiesConfig(JSON.stringify({ capabilities: [capability(), capability(endpoint, { name: ' REMOTE-PACK ' })] })))
    .toThrow(/Duplicate capability name/);
  for (const [field, value] of [
    ['name', ''], ['name', 'some pack'], ['name', '../pack'],
    ['transport.url', 'https://user:' + token + '@mcp.example.test/'], ['transport.url', 'file:///tmp/mcp'],
    ['transport.url', '/mcp'], ['transport.type', 'stdio'],
    ['defaultPolicy', token], ['toolPolicies', { 'read.status': token }], ['approverTier', 'administrator'],
    ['timeoutMs', 499], ['timeoutMs', 120_001], ['timeoutMs', 500.5], ['toolPrefix', '...'],
  ] as const) {
    const [property, nested] = field.split('.');
    const base = capability();
    const config = { ...base, [property]: nested ? { ...base.transport, [nested]: value } : value };
    expect(() => parseMcpCapabilitiesConfig(JSON.stringify({ capabilities: [config] })))
      .toThrow(expect.objectContaining({ message: expect.stringMatching(new RegExp('^Invalid MCP capability configuration at capabilities\\.0\\.' + field + '(?: \\(.*\\))?$')) }));
  }
});

it.each(['missing', 'malformed', 'invalid'] as const)('fails onReady when the static capabilities file is %s', async state => {
  const root = await mkdtemp(join(tmpdir(), 'detent-mcp-startup-'));
  const file = join(root, 'capabilities.json');
  const initialize = vi.spyOn(mysql, 'initMySqlSchema').mockResolvedValue();
  const app = createDetentApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'hook', DETENT_MCP_CAPABILITIES_FILE: file }), { runner: { run: vi.fn() } });
  try {
    if (state !== 'missing') await writeFile(file, state === 'malformed' ? '{' : '{"capabilities":[{}]}');
    await expect(app.ready()).rejects.toThrow(state === 'missing' ? 'ENOENT' : 'Invalid MCP capability configuration');
    expect(initialize).not.toHaveBeenCalled();
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});
