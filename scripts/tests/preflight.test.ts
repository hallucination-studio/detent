import { createHmac } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rootCertificates } from 'node:tls';
import { expect, it, vi } from 'vitest';
import { runPreflight, runProbes } from '../preflight.js';

const gitlab = { baseUrl: 'https://git.example/', tokenEnv: 'GIT_TOKEN', projectIds: [42] };
const jumpserver = { baseUrl: 'https://jump.example/prefix/', keyIdEnv: 'JMS_KEY', secretEnv: 'JMS_SECRET',
  orgId: 'org-a', assetIds: ['asset-a'] };
const env = { GIT_TOKEN: 'private-git-token', JMS_KEY: 'private-key-id', JMS_SECRET: 'private-hmac-secret',
  JMS_TOKEN: 'private-bearer-token' };
const echo = Object.values(env).join(' ');

function assertRedacted(report: unknown) {
  for (const value of Object.values(env)) expect(JSON.stringify(report)).not.toContain(value);
}

it('checks every endpoint concurrently and keeps credentials and response bodies out of the report', async () => {
  const responses = new Map([
    ['/health', new Response(null, { status: 204 })],
    ['/api/v4/user', Response.json({ id: 1, name: echo })],
    ['/api/v4/projects/42', Response.json({ permissions: { project_access: { access_level: 30 }, group_access: { access_level: 40 } } })],
    ['/api/v4/projects/42/hooks', Response.json([{ url: echo }])],
    ['/api/v4/projects/42/runners', Response.json([{ online: true, active: true }])],
    ['/prefix/api/v1/users/profile/', Response.json({ id: 'user', name: echo })],
    ['/prefix/api/v1/perms/users/self/assets/asset-a/', Response.json({ is_active: true, name: echo })],
    ['/metrics', new Response(echo, { status: 202 })],
  ]);
  const request = vi.fn<typeof fetch>(async url => responses.get(new URL(String(url)).pathname)!);
  const pending = runProbes({
    webhookHealthUrl: 'https://webhook.example/health',
    gitlab: { ...gitlab, requireHooksAccess: true, requireActiveRunner: true },
    jumpserver: { ...jumpserver, tokenEnv: 'JMS_TOKEN', verifyJobLogNote: false },
    probes: [{ name: 'monitor', url: 'https://monitor.example/metrics', expectStatus: 202 }],
  }, { fetch: request, env });
  expect(request).toHaveBeenCalledTimes(responses.size);
  const report = await pending;
  expect(report.ok).toBe(true);
  expect(report.checks).toHaveLength(responses.size);
  expect(report.checks.every(c => c.status === 'ok' && c.latencyMs >= 0)).toBe(true);
  expect(report.checks).toContainEqual(expect.objectContaining({ detail: 'access_level=40' }));
  expect(report.checks).toContainEqual(expect.objectContaining({ name: 'monitor', code: 'HTTP_202' }));
  for (const [url, options] of request.mock.calls) {
    const host = new URL(String(url)).hostname;
    const headers = new Headers(options?.headers);
    expect(options).toMatchObject({ method: 'GET', redirect: host === 'monitor.example' ? 'manual' : 'error',
      signal: expect.any(AbortSignal) });
    expect(headers.get('PRIVATE-TOKEN')).toBe(host === 'git.example' ? env.GIT_TOKEN : null);
    expect(headers.get('Authorization')).toBe(host === 'jump.example' ? 'Bearer ' + env.JMS_TOKEN : null);
  }
  assertRedacted(report);
});

it('reports missing_hooks_access for a GitLab 403 without echoing the response', async () => {
  const report = await runProbes({ gitlab: { ...gitlab, requireHooksAccess: true } }, {
    env, fetch: async url => String(url).endsWith('/hooks') ? new Response(echo, { status: 403 }) : Response.json({ id: 1 }),
  });
  expect(report.ok).toBe(false);
  expect(report.checks).toContainEqual(expect.objectContaining({
    status: 'fail', code: 'HTTP_403', detail: expect.stringMatching(/missing_hooks_access.*Maintainer\+/),
  }));
  assertRedacted(report);
});

it.each([[], [{ online: false, active: true }], [{ online: true, active: false }], [{ status: 'online', paused: true }]]
  .map(list => ({ list })))('fails when no runner is available in $list', async ({ list }) => {
  const report = await runProbes({ gitlab: { ...gitlab, requireActiveRunner: true } }, {
    env, fetch: async url => Response.json(String(url).endsWith('/runners') ? list : { id: 1 }),
  });
  expect(report.ok).toBe(false);
  expect(report.checks).toContainEqual(expect.objectContaining({ status: 'fail', code: 'NO_ACTIVE_RUNNER' }));
});

it('finds an online runner on the next page', async () => {
  const report = await runProbes({ gitlab: { ...gitlab, requireActiveRunner: true } }, { env, fetch: async url => {
    if (String(url).endsWith('/runners')) return Response.json([], { headers: { 'x-next-page': '2' } });
    if (String(url).endsWith('/runners?page=2')) return Response.json([{ status: 'online', paused: false }]);
    return Response.json({ id: 1 });
  } });
  expect(report.ok).toBe(true);
});

it('signs each JumpServer request path, verifies the asset and warns about creator-scoped job logs', async () => {
  const request = vi.fn<typeof fetch>(async () => Response.json({ is_active: true, name: echo }));
  const report = await runProbes({ jumpserver }, { env, fetch: request });
  expect(report.ok).toBe(true);
  expect(report.checks).toMatchObject([
    { name: 'jumpserver.profile', status: 'ok' },
    { name: 'jumpserver.asset.asset-a', status: 'ok' },
    { status: 'warn', detail: expect.stringMatching(/v4.*task-detail\/.*creator=request.user/) },
  ]);
  expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    '/prefix/api/v1/users/profile/',
    '/prefix/api/v1/perms/users/self/assets/asset-a/',
  ]);
  for (const [url, options] of request.mock.calls) {
    const headers = new Headers(options?.headers);
    const date = headers.get('date')!;
    expect(new Date(date).toUTCString()).toBe(date);
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.get('X-JMS-ORG')).toBe(jumpserver.orgId);
    const raw = '(request-target): get ' + new URL(String(url)).pathname + '\naccept: application/json\ndate: ' + date;
    const mac = createHmac('sha256', env.JMS_SECRET).update(raw).digest('base64');
    expect(headers.get('authorization')).toBe(`Signature keyId="${env.JMS_KEY}",algorithm="hmac-sha256",headers="(request-target) accept date",signature="${mac}"`);
    expect(JSON.stringify(report)).not.toContain(mac);
  }
  assertRedacted(report);
});

it('accepts a granted asset when JumpServer omits is_active', async () => {
  const report = await runProbes({ jumpserver }, { env, fetch: async () => Response.json({ id: 'asset-a' }) });
  expect(report.ok).toBe(true);
  expect(report.checks).toContainEqual(expect.objectContaining({ name: 'jumpserver.asset.asset-a', status: 'ok' }));
});

it('fails on an inactive asset', async () => {
  const report = await runProbes({ jumpserver }, { env, fetch: async () => Response.json({ is_active: false }) });
  expect(report.ok).toBe(false);
  expect(report.checks).toContainEqual(expect.objectContaining({ status: 'fail', code: 'INACTIVE_ASSET' }));
});

it('reports missing credentials without sending unauthenticated requests or falling back from Bearer', async () => {
  const request = vi.fn<typeof fetch>();
  for (const config of [jumpserver, { ...jumpserver, tokenEnv: 'MISSING_TOKEN' }]) {
    const report = await runProbes({ gitlab, jumpserver: config }, {
      env: { JMS_KEY: env.JMS_KEY, JMS_SECRET: 'tokenEnv' in config ? env.JMS_SECRET : undefined }, fetch: request,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.filter(c => c.status === 'fail').map(c => c.code)).toEqual(['MISSING_ENV', 'MISSING_ENV']);
  }
  expect(request).not.toHaveBeenCalled();
});

it('isolates probe failures and suppresses raw errors, query strings and credentials in labels', async () => {
  const report = await runProbes({ gitlab, probes: [
    { name: 'upstream', url: 'https://monitor.example/upstream' },
    { name: env.GIT_TOKEN, url: 'https://monitor.example/down?secret=' + env.GIT_TOKEN },
  ] }, { env, fetch: async url => {
    if (String(url).includes('/down')) throw new Error('ECONNREFUSED ' + echo);
    if (String(url).endsWith('/upstream')) return new Response(echo, { status: 502 });
    return Response.json({ id: 1 });
  } });
  expect(report.ok).toBe(false);
  expect(report.checks.filter(c => c.status === 'fail')).toMatchObject([
    { name: 'upstream', code: 'HTTP_502' }, { code: 'NETWORK_ERROR' },
  ]);
  assertRedacted(report);
});

it('checks a redirect status without following its location', async () => {
  const request = vi.fn<typeof fetch>(async () => Response.redirect('https://elsewhere.example/', 302));
  const report = await runProbes({ probes: [
    { name: 'redirect', url: 'https://monitor.example/', expectStatus: 302 },
  ] }, { fetch: request });
  expect(report.checks).toMatchObject([{ status: 'ok', code: 'HTTP_302' }]);
  expect(request).toHaveBeenCalledExactlyOnceWith('https://monitor.example/', expect.objectContaining({ redirect: 'manual' }));
});

it('aborts stalled requests at the configured timeout', async () => {
  const report = await runProbes({ webhookHealthUrl: 'https://webhook.example' }, {
    timeoutMs: 10, fetch: async (_, options) => new Promise((_, reject) => {
      options!.signal!.addEventListener('abort', () => reject(new Error(echo)));
    }),
  });
  expect(report.checks).toMatchObject([{ status: 'fail', code: 'TIMEOUT' }]);
  assertRedacted(report);
});

it('rejects invalid URLs and out-of-range timeouts before sending anything', async () => {
  const request = vi.fn<typeof fetch>();
  for (const [webhookHealthUrl, timeoutMs] of [
    ['bad-url', 5], ['file:///private', 5], ['https://user:password@host.example/', 5],
    ['https://host.example/', 0], ['https://host.example/', 30_001],
  ] as const) {
    const report = await runProbes({ webhookHealthUrl }, { fetch: request, timeoutMs });
    expect(report.checks).toMatchObject([{ status: 'fail', code: 'INVALID_CONFIG' }]);
  }
  expect(request).not.toHaveBeenCalled();
});

const startup = {
  DETENT_KEYRING: JSON.stringify({ services: [{ kind: 'git', id: 'code', origin: 'https://code.example' }] }),
  DETENT_ROOT_OWNERS: 'gitlab:42, im:bob',
  DETENT_STORAGE_PROFILE: 'development',
  MYSQL_HOST: 'localhost', MYSQL_DATABASE: 'detent_test', MYSQL_USER: 'tester', MYSQL_PASSWORD: 'private-db-value',
};

it('accepts an empty hub without making any service or MySQL requests', async () => {
  const request = vi.fn<typeof fetch>();
  const report = await runPreflight({}, { env: startup, fetch: request });
  expect(report.ok).toBe(true);
  expect(report.checks).toContainEqual(expect.objectContaining({ name: 'hub', code: 'BOOTSTRAP_ALLOWED' }));
  expect(request).not.toHaveBeenCalled();
  expect(JSON.stringify(report)).not.toContain(startup.MYSQL_PASSWORD);
});

it('accepts a file keyring, an empty checkout, arbitrary files and the documented governance', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-'));
  try {
    const file = join(dir, 'services.yaml');
    writeFileSync(file, 'services:\n  - {kind: http, id: ci, origin: https://ci.example}\n');
    const hub = join(dir, 'hub');
    mkdirSync(hub);
    const env = { ...startup, DETENT_KEYRING: undefined, DETENT_KEYRING_FILE: file, DETENT_GIT_REPO: hub,
      DETENT_ROOT_OWNERS: '["gitlab:42"]', DETENT_ALLOWED_LAB_IMAGES: 'registry.example/team/,lab:stable' };
    const check = () => runPreflight({}, { env });
    expect((await check()).ok).toBe(true);
    writeFileSync(join(hub, '.gitlab-ci.yml'), 'variables: {}');
    expect((await check()).ok).toBe(true);
    const path = join(hub, 'governance.yaml');
    copyFileSync(new URL('../../docs/GOVERNANCE_EXAMPLE.yaml', import.meta.url), path);
    expect((await check()).checks).toContainEqual(expect.objectContaining({ code: 'GOVERNANCE_VALID' }));
    writeFileSync(path, 'projects: {app: {owners: []}}');
    expect((await check()).ok).toBe(false);
    rmSync(path);
    symlinkSync(file, path);
    expect((await check()).ok).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('runs explicitly configured probes after successful role-specific storage checks', async ({ onTestFinished }) => {
  const dir = mkdtempSync(join(tmpdir(), 'preflight-ca-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const ca = join(dir, 'ca.pem');
  writeFileSync(ca, rootCertificates[0]);
  const env: NodeJS.ProcessEnv = { ...startup, DETENT_STORAGE_PROFILE: 'production' };
  for (const role of ['CONTROL', 'CLEARINGHOUSE', 'KILL_SWITCH']) {
    const prefix = 'DETENT_' + role + '_MYSQL_';
    for (const key of ['HOST', 'USER', 'PASSWORD', 'DATABASE']) env[prefix + key] = env['MYSQL_' + key];
    env[prefix + 'SSL_CA'] = ca;
  }
  const request = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  const report = await runPreflight({ webhookHealthUrl: 'https://webhook.example' }, { env, fetch: request });
  expect(report.ok).toBe(true);
  expect(request).toHaveBeenCalledOnce();
  expect(report.checks.at(-1)).toMatchObject({ name: 'webhook', status: 'ok', code: 'HTTP_204' });
  expect(JSON.stringify(report)).not.toContain(startup.MYSQL_PASSWORD);
});

it('fails before optional network probes and never prints invalid keyring input', async () => {
  const request = vi.fn<typeof fetch>();
  const service = { id: 's', kind: 'http', origin: 'https://service.example' };
  for (const override of [
    { DETENT_KEYRING: undefined }, { DETENT_KEYRING: 'private-malformed' },
    { DETENT_KEYRING: undefined, DETENT_KEYRING_FILE: '/missing/private-file' },
    { DETENT_KEYRING_FILE: '/private-file' }, { DETENT_KEYRING: '{"services":[{"token":"private-value"}]}' },
    { DETENT_KEYRING: JSON.stringify({ services: [service, service] }) },
  ]) {
    const report = await runPreflight({ webhookHealthUrl: 'https://webhook.example' }, {
      env: { ...startup, ...override }, fetch: request,
    });
    expect(report.ok).toBe(false);
    expect(report.checks).toContainEqual(expect.objectContaining({ code: 'INVALID_KEYRING' }));
    expect(JSON.stringify(report)).not.toContain('private-');
  }
  expect(request).not.toHaveBeenCalled();
});

it('reports invalid owners, profile, MySQL role configuration and optional Lab settings independently', async () => {
  for (const [name, value, code] of [
    ['DETENT_ROOT_OWNERS', undefined, 'INVALID_ROOT_OWNERS'], ['DETENT_ROOT_OWNERS', ' , ', 'INVALID_ROOT_OWNERS'],
    ['DETENT_ROOT_OWNERS', '[]', 'INVALID_ROOT_OWNERS'], ['DETENT_STORAGE_PROFILE', 'staging', 'INVALID_STORAGE_PROFILE'],
    ['MYSQL_PASSWORD', ' ', 'INVALID_STORAGE_CONFIG'], ['MYSQL_PORT', '0', 'INVALID_STORAGE_CONFIG'],
    ['DETENT_ALLOWED_LAB_IMAGES', 'bad image', 'INVALID_LAB_IMAGES'], ['DETENT_ALLOWED_LAB_IMAGES', '', 'INVALID_LAB_IMAGES'],
  ] as const) {
    const report = await runPreflight({}, { env: { ...startup, [name]: value } });
    expect(report.ok).toBe(false);
    expect(report.checks).toContainEqual(expect.objectContaining({ status: 'fail', code }));
  }
  const production = await runPreflight({}, { env: { ...startup, DETENT_STORAGE_PROFILE: 'production' } });
  expect(production.ok).toBe(true);
  const missingDb = await runPreflight({}, { env: { ...startup, DETENT_STORAGE_PROFILE: 'production', MYSQL_HOST: undefined } });
  expect(missingDb.checks.filter(c => c.status === 'fail').map(c => c.name))
    .toEqual(['mysql.control', 'mysql.clearinghouse', 'mysql.kill_switch']);
});

it('checks legacy and remote executor settings only when configured', async () => {
  const key = 'k'.repeat(32);
  const remote = { DETENT_EXECUTOR_URL: 'http://localhost', DETENT_EXECUTOR_TOKEN: key, BOT_TURN_KEY: key };
  const check = (extra: NodeJS.ProcessEnv) => runPreflight({}, { env: { ...startup, ...extra } });
  expect((await check({ ...remote, DETENT_LEDGER_KEY: '密'.repeat(11), DETENT_SIGNING_KEY: key, DETENT_CHANGE_KEY: '' })).ok).toBe(true);
  for (const name of ['DETENT_CARD_KEY', 'DETENT_CHANGE_KEY', 'DETENT_CONNECTIONS', 'DETENT_CONNECTIONS_FILE', 'DETENT_TARGETS'])
    expect((await check({ [name]: key })).checks).toContainEqual(expect.objectContaining({
      name: 'legacy_env', status: 'fail', code: 'LEGACY_ENV_KEY',
    }));
  for (const extra of [{ BOT_TURN_KEY: 'short' }, { DETENT_EXECUTOR_TOKEN: ' ' }])
    expect((await check({ ...remote, ...extra })).checks).toContainEqual(expect.objectContaining({
      name: 'remote_executor', status: 'fail', code: 'INVALID_EXECUTOR_CONFIG',
    }));
  for (const name of ['DETENT_LEDGER_KEY', 'DETENT_SIGNING_KEY'])
    expect((await check({ [name]: 'short' })).checks).toContainEqual(expect.objectContaining({ name, code: 'INVALID_EXECUTOR_KEY' }));
});

it.each([['darwin', 'SEATBELT_UNAVAILABLE'], ['linux', 'SANDBOX_UNAVAILABLE']] as const)(
  'requires a working %s sandbox and passes the configured probe timeout', async (platform, code) => {
    const config = { isolation: { driver: 'auto' as const } };
    const probeSandbox = vi.fn().mockResolvedValueOnce(true).mockReturnValueOnce(false)
      .mockRejectedValueOnce(Error('private diagnostic'));
    const check = () => runProbes(config, { platform, env: {}, timeoutMs: 1250, probeSandbox });
    expect((await check()).ok).toBe(true);
    expect(probeSandbox).toHaveBeenCalledWith(platform, 1250);
    for (const report of [await check(), await check()]) {
      expect(report.ok).toBe(false);
      expect(report.checks).toContainEqual(expect.objectContaining({ name: 'isolation', status: 'fail', code }));
      expect(JSON.stringify(report)).not.toContain('private diagnostic');
    }
  });

it('rejects a mismatched isolation driver before probing', async () => {
  const probeSandbox = vi.fn();
  const report = await runProbes({ isolation: {} }, { platform: 'linux', env: { DETENT_ISOLATION_DRIVER: 'darwin' }, probeSandbox });
  expect(report.ok).toBe(false);
  expect(probeSandbox).not.toHaveBeenCalled();
});
