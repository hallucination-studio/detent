import { createHmac } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { runPreflight } from '../preflight.js';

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
  const pending = runPreflight({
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
  const report = await runPreflight({ gitlab: { ...gitlab, requireHooksAccess: true } }, {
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
  const report = await runPreflight({ gitlab: { ...gitlab, requireActiveRunner: true } }, {
    env, fetch: async url => Response.json(String(url).endsWith('/runners') ? list : { id: 1 }),
  });
  expect(report.ok).toBe(false);
  expect(report.checks).toContainEqual(expect.objectContaining({ status: 'fail', code: 'NO_ACTIVE_RUNNER' }));
});

it('finds an online runner on the next page', async () => {
  const report = await runPreflight({ gitlab: { ...gitlab, requireActiveRunner: true } }, { env, fetch: async url => {
    if (String(url).endsWith('/runners')) return Response.json([], { headers: { 'x-next-page': '2' } });
    if (String(url).endsWith('/runners?page=2')) return Response.json([{ status: 'online', paused: false }]);
    return Response.json({ id: 1 });
  } });
  expect(report.ok).toBe(true);
});

it('signs each JumpServer request path, verifies the asset and warns about creator-scoped job logs', async () => {
  const request = vi.fn<typeof fetch>(async () => Response.json({ is_active: true, name: echo }));
  const report = await runPreflight({ jumpserver }, { env, fetch: request });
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
  const report = await runPreflight({ jumpserver }, { env, fetch: async () => Response.json({ id: 'asset-a' }) });
  expect(report.ok).toBe(true);
  expect(report.checks).toContainEqual(expect.objectContaining({ name: 'jumpserver.asset.asset-a', status: 'ok' }));
});

it('fails on an inactive asset', async () => {
  const report = await runPreflight({ jumpserver }, { env, fetch: async () => Response.json({ is_active: false }) });
  expect(report.ok).toBe(false);
  expect(report.checks).toContainEqual(expect.objectContaining({ status: 'fail', code: 'INACTIVE_ASSET' }));
});

it('reports missing credentials without sending unauthenticated requests or falling back from Bearer', async () => {
  const request = vi.fn<typeof fetch>();
  for (const config of [jumpserver, { ...jumpserver, tokenEnv: 'MISSING_TOKEN' }]) {
    const report = await runPreflight({ gitlab, jumpserver: config }, {
      env: { JMS_KEY: env.JMS_KEY, JMS_SECRET: 'tokenEnv' in config ? env.JMS_SECRET : undefined }, fetch: request,
    });
    expect(report.ok).toBe(false);
    expect(report.checks.filter(c => c.status === 'fail').map(c => c.code)).toEqual(['MISSING_ENV', 'MISSING_ENV']);
  }
  expect(request).not.toHaveBeenCalled();
});

it('isolates probe failures and suppresses raw errors, query strings and credentials in labels', async () => {
  const report = await runPreflight({ gitlab, probes: [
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
  const report = await runPreflight({ probes: [
    { name: 'redirect', url: 'https://monitor.example/', expectStatus: 302 },
  ] }, { fetch: request });
  expect(report.checks).toMatchObject([{ status: 'ok', code: 'HTTP_302' }]);
  expect(request).toHaveBeenCalledExactlyOnceWith('https://monitor.example/', expect.objectContaining({ redirect: 'manual' }));
});

it('aborts stalled requests at the configured timeout', async () => {
  const report = await runPreflight({ webhookHealthUrl: 'https://webhook.example' }, {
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
    const report = await runPreflight({ webhookHealthUrl }, { fetch: request, timeoutMs });
    expect(report.checks).toMatchObject([{ status: 'fail', code: 'INVALID_CONFIG' }]);
  }
  expect(request).not.toHaveBeenCalled();
});
