import { expect, it, vi } from 'vitest';
import { loadConfig, loadHubCapabilities, resolveSecretRef, resolveSecretTemplate, resolveHubMcpCapabilities } from '../src/index.js';
import { configuredSecrets, redactGitUrl } from '../src/gitlab/redact.js';

it('loads only named nonblank vault entries and redacts overlapping values longest first', () => {
  const config = loadConfig({ DETENT_SECRET_FOO_1: ' token123 ', DETENT_SECRET_X: 'token', DETENT_SECRET_: 'ignored',
    DETENT_SECRET_lower: 'ignored', DETENT_SECRET_EMPTY: ' ' });
  expect(config.secrets).toEqual({ FOO_1: 'token123', X: 'token' });
  expect(redactGitUrl('token123 token', configuredSecrets(config))).toBe('*** ***');
});

it('resolves exact references, multiple placeholders and distinct missing names without recursive expansion', () => {
  const vault = { A: '$secret:B', B: 'value' };
  expect(resolveSecretRef('$secret:A', vault)).toEqual({ ok: true, value: '$secret:B' });
  expect(resolveSecretRef('literal', vault)).toEqual({ ok: true, value: 'literal' });
  expect(resolveSecretRef('$secret:X', vault)).toEqual({ ok: false, missing: 'DETENT_SECRET_X' });
  expect(resolveSecretTemplate('${secret:A}/${secret:B}/${secret:B}', vault)).toEqual({ ok: true, value: '$secret:B/value/value' });
  expect(resolveSecretTemplate('${secret:X} ${secret:Y} ${secret:X}', vault)).toEqual({ ok: false, missing: ['DETENT_SECRET_X', 'DETENT_SECRET_Y'] });
});

it('distinguishes absent, invalid and typed Hub policy at the specified revision', async () => {
  const getRepositoryFile = vi.fn(async (): Promise<string | null> => null);
  const load = () => loadHubCapabilities({ getRepositoryFile }, 19, 'trunk');
  expect(await load()).toEqual({ present: false, invalid: false, entries: {} });
  expect(getRepositoryFile).toHaveBeenCalledWith(19, 'capabilities.json', 'trunk');
  for (const raw of ['null', '[]', 'broken-credential', '{"case":{"type":"a"},"CASE":{"type":"b"}}', '{"a":{}}']) {
    getRepositoryFile.mockResolvedValueOnce(raw);
    expect(await load()).toEqual({ present: true, invalid: true, entries: {}, error: 'Hub capabilities.json 格式无效' });
  }
  const entry = { sample: { type: 'custom', private_setting: 10 } };
  getRepositoryFile.mockResolvedValueOnce(JSON.stringify(entry));
  expect(await load()).toEqual({ present: true, invalid: false, entries: entry });
  getRepositoryFile.mockRejectedValueOnce(Error('503'));
  await expect(load()).rejects.toThrow('503');
});

it('resolves permitted MCP headers and policies and skips disabled or invalid endpoints before connecting', async () => {
  const sample = { type: 'mcp', url: 'https://test.example/mcp', transport: 'http', headers: { Authorization: 'Bearer ${secret:T}' },
    readonly_tools: ['lookup'], approver_tier: 'prod' };
  const entries = { good: sample, missing: { ...sample, headers: { Token: '${secret:X}' } }, off: { ...sample, enabled: false },
    ...Object.fromEntries(['ftp://host', 'http://a:b@host', 'http://host?', 'http://host#'].map((url, i) => ['bad' + i, { ...sample, url }])) };
  const packs = resolveHubMcpCapabilities({ present: true, invalid: false, entries }, { T: 'canary' });
  expect(packs[0].mcpServer).toMatchObject({ name: 'good', approverTier: 'prod', toolPolicies: { lookup: 'readonly' },
    type: 'http', url: sample.url, headers: { Authorization: 'Bearer canary' } });
  expect(packs.filter(pack => pack.enabled).map(pack => pack.name)).toEqual(['good']);
  expect(packs[1].setupHint).toBe('服务端缺少密钥 DETENT_SECRET_X');
});

it('keeps host environment references literal inside resolved Hub headers', () => {
  const token = '${HOST_ONLY}';
  vi.stubEnv('HOST_ONLY', 'host-credential');
  try {
    const [pack] = resolveHubMcpCapabilities({ present: true, invalid: false, entries: { service: {
      type: 'mcp', transport: 'sse', url: 'https://service.test', headers: { Authorization: 'Bearer ${secret:X}' },
    } } }, { X: token });
    expect(pack.mcpServer).toMatchObject({ type: 'sse', headers: { Authorization: 'Bearer ' + token } });
  } finally { vi.unstubAllEnvs(); }
});
