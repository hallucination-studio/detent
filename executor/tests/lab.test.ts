import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { Agent, createServer, request, type IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { duplexPair } from 'node:stream';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as server from '../server.ts';
import { git } from '../connectors/git.ts';
import { openLab, syncHubProjectSnapshots } from '../lab/workspace.ts';
import { EMPTY_REPO_REVISION, gatewayActionRequestSchema, gatewayCallMetaSchema, hubGovernanceSchema } from '../contracts.ts';
import { createArtifactProxyHandler, type ProxyOptions } from '../lab/artifact-proxy.ts';

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'lab-test-'))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const external = 'https://packages.example';
const internal = 'https://mirror.example';
const cacheDir = () => join(root, 'cache');

function proxy(options: Partial<ProxyOptions> = {}) {
  const handler = createArtifactProxyHandler({
    allowedOrigins: [external, internal], internalOrigins: [internal], cacheDir: cacheDir(),
    ...options,
  });
  const server = createServer(handler);
  // Exercise Node's HTTP parser, stream backpressure and status codes without binding host ports.
  const agent = new Agent();
  agent.createConnection = () => {
    const [client, peer] = duplexPair();
    server.emit('connection', peer);
    return client as Socket;
  };
  function get(path: string, method = 'GET') {
    return new Promise<{ status: number; body: string; type?: string }>((resolve, reject) => {
      const req = request({ agent, method, path }, res => {
        text(res).then(body => resolve({ status: res.statusCode!, type: res.headers['content-type'], body }), reject);
      });
      req.on('error', reject);
      req.end();
    });
  }
  return { ...handler, get };
}

it('publishes a private atomic cache entry, reuses it after restart and locks external GET and CONNECT', async () => {
  const upstream = vi.fn(async (url: URL | RequestInfo) =>
    new Response(String(url), { headers: { 'content-type': 'application/x-tar' } }));
  const first = proxy({ fetch: upstream });
  expect(first.isTaintLocked()).toBe(false);
  const url = external + '/archive?version=1';
  expect(await first.get(url)).toMatchObject({ status: 200, body: url });
  const files = readdirSync(cacheDir());
  expect(files).toHaveLength(1);
  expect(statSync(cacheDir()).mode & 0o777).toBe(0o700);
  expect(statSync(join(cacheDir(), files[0])).mode & 0o777).toBe(0o600);
  const lab = proxy({ fetch: upstream, initiallyLocked: true });
  expect(lab.isTaintLocked()).toBe(true);
  expect(await lab.get(url)).toEqual({ status: 200, body: url, type: 'application/x-tar' });
  expect(await lab.get(external + '/archive?version=2')).toMatchObject({ status: 403, body: 'TAINT_EGRESS_LOCKED' });
  expect(await lab.get(internal + '/new')).toMatchObject({ status: 200 });
  expect(upstream).toHaveBeenCalledTimes(2);
  const [client, peer] = duplexPair();
  lab.connect({ url: 'packages.example:443' } as IncomingMessage, peer, Buffer.alloc(0));
  expect(await text(client)).toContain('403 TAINT_EGRESS_LOCKED');
  first.lockToInternalOrCache();
  first.lockToInternalOrCache();
  expect(first.isTaintLocked()).toBe(true);
  expect((await first.get(external + '/new')).status).toBe(403);
  expect((await first.get(url)).status).toBe(200);
  expect(upstream).toHaveBeenCalledTimes(2);
});

it('enforces lock on every redirect and stops ongoing external transfers', async () => {
  const started = Promise.withResolvers<void>();
  const downstream = proxy({ fetch: async (url, init) => {
    if (String(url).startsWith(internal)) return Response.redirect(external + '/blocked');
    started.resolve();
    return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(Error('locked'))));
  } });
  const pending = downstream.get(external + '/pending');
  await started.promise;
  downstream.lockToInternalOrCache();
  expect(await pending).toMatchObject({ status: 403, body: 'TAINT_EGRESS_LOCKED' });
  expect(await downstream.get(internal + '/redirect')).toMatchObject({ status: 403, body: 'TAINT_EGRESS_LOCKED' });
});

it('refreshes the idle timer while streaming past the deadline and aborts a stalled fetch', async () => {
  const live = proxy({ idleTimeoutMs: 200, fetch: async () => new Response(new ReadableStream({
    async start(controller) {
      for (const part of ['a', 'b', 'c', 'd']) {
        await delay(80);
        controller.enqueue(Buffer.from(part));
      }
      controller.close();
    },
  })) });
  expect(await live.get(external + '/slow')).toMatchObject({ status: 200, body: 'abcd' });
  const stalled = proxy({ idleTimeoutMs: 50, fetch: async (_, init) =>
    new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(Error('timeout')))) });
  expect((await stalled.get(external + '/stalled')).status).toBe(504);
  expect(readdirSync(cacheDir())).toHaveLength(1);
});

it('does not reuse or publish responses with private headers unless explicitly scoped, or cache errors', async () => {
  const upstream = vi.fn(async () => new Response('body'));
  const config = { fetch: upstream, originHeaders: { [external]: { authorization: 'private' } } };
  const url = external + '/private';
  const plain = proxy(config);
  await plain.get(url);
  await plain.get(url);
  await proxy({ fetch: async () => new Response('fail', { status: 404 }) }).get(url);
  expect(readdirSync(cacheDir())).toEqual([]);
  const scoped = proxy({ ...config, cachePrivate: true });
  await scoped.get(url);
  await scoped.get(url);
  expect(upstream).toHaveBeenCalledTimes(3);
  expect((await proxy({ fetch: upstream, initiallyLocked: true }).get(url)).status).toBe(403);
  expect((await proxy({ ...config, initiallyLocked: true }).get(url)).status).toBe(403);
});

it('prunes oldest entries and does not publish partial or oversized responses', async () => {
  const upstream = vi.fn(async () => new Response('a'.repeat(200)));
  const lab = proxy({ fetch: upstream, maxCacheBytes: 350 });
  await lab.get(external + '/first');
  await delay(20);
  await lab.get(external + '/second');
  expect(readdirSync(cacheDir())).toHaveLength(1);
  lab.lockToInternalOrCache();
  expect((await lab.get(external + '/first')).status).toBe(403);
  expect((await lab.get(external + '/second')).status).toBe(200);
  const limited = proxy({ fetch: upstream, maxBytes: 20 });
  expect((await limited.get(external + '/large')).status).toBe(413);
  expect((await limited.get(external + '/second')).status).toBe(413);
  expect(readdirSync(cacheDir())).toHaveLength(1);
});

// Only the test child swaps the transport. The standalone CLI and HTTP server run unmodified.
const gateway = `
  import { Agent, createServer } from 'node:http';
  import { duplexPair } from 'node:stream';
  import { text } from 'node:stream/consumers';
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer session-bound') return res.writeHead(401).end();
    const send = value => res.end(JSON.stringify(value));
    if (req.method === 'GET') return send({ route: req.url });
    if (req.method !== 'POST' || req.url !== '/v1/dispatch') return res.writeHead(404).end();
    const data = JSON.parse(await text(req));
    switch (data.request.serviceId) {
      case 'fail': return res.writeHead(502).end('session-bound private-error');
      case 'deny': return send({ outcome: 'denied', tier: 'DENY', reason: 'not authorized' });
      case 'gate': return send({ outcome: 'gated', tier: 'GATED', proposal: { id: 'D-1234ABCD', frozenRequest: 'private' },
        autoApproved: true, receipt: { status: 'confirmed', executedAt: '2026-01-01T00:00:00Z' } });
      case 'redact': return send({ outcome: 'executed', data: {
        password: 'hidden', self: 'session-bound', fields: [{ 'session-bound': 'key', 'set-cookie': 'hidden' }],
      } });
      default: return send({ outcome: 'executed', tier: 'AUTO', status: 200, data, observedAt: new Date().toISOString() });
    }
  });
  Agent.prototype.createConnection = () => {
    const [client, peer] = duplexPair();
    client.setTimeout = () => client;
    server.emit('connection', peer);
    return client;
  };
`;
function cli(args: string[], code = 0, configured = true) {
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(gateway),
    resolve('executor/lab/detent-cli.mjs'), ...args], {
    encoding: 'utf8', timeout: 5000, cwd: root,
    env: configured ? { DETENT_GATEWAY_URL: 'http://127.0.0.1:1', DETENT_GATEWAY_TOKEN: 'session-bound' } : {},
  });
  expect(result.status, result.stderr).toBe(code);
  expect(result.stdout + result.stderr).not.toMatch(/session-bound|hidden|private-error/);
  return result.stdout ? JSON.parse(result.stdout) : undefined;
}

it('routes GET commands and returns clean errors for missing configuration and malformed arguments', () => {
  expect(cli(['services'])).toEqual({ route: '/v1/services' });
  expect(cli(['status', 'D-1234ABCD'])).toEqual({ route: '/v1/receipt/D-1234ABCD' });
  expect(cli(['read-mark'])).toEqual({ route: '/v1/read-mark' });
  cli(['services'], 2, false);
  cli(['status', '../other'], 2);
  cli(['git', 'svc', 'create_tag', '--json', '{'], 2);
  cli(['http', 'svc', 'GET', '/', '--header', 'Authorization: Bearer hidden'], 2);
});

it('dispatches all five carriers with strict gateway fields and file input', () => {
  const check = { carrier: 'http', serviceId: 'api', path: '/check' };
  writeFileSync(join(root, 'check.json'), JSON.stringify(check));
  writeFileSync(join(root, 'input'), 'hello');
  const cases: [string[], object, object?][] = [
    [['http', 'api', 'post', '/sample', '--query', 'key=x=y', 'b=2', '--header', 'X-Test: abc:def',
      '--data', '@check.json', '--content-type', 'application/json', '--response-mode', 'tail', '--read-only',
      '--summary', 'inspect', '--project', 'app', '--env', 'staging', '--precheck', '@check.json',
      '--reconcile', JSON.stringify(check), '--rollback', 'restore version', '--target-scope', 'app:test'],
    { carrier: 'http', serviceId: 'api', method: 'POST', path: '/sample', query: { key: 'x=y', b: '2' },
      headers: { 'X-Test': 'abc:def' }, body: check, contentType: 'application/json', responseMode: 'tail', readOnly: true },
    { summary: 'inspect', project: 'app', environment: 'staging', precheck: check, reconcile: check,
      rollbackHint: 'restore version', targetScope: 'app:test' }],
    [['git', 'vcs', 'api_get', '--json', '{"carrier":"sql","serviceId":"other","action":"bad","path":"/info"}'],
    { carrier: 'git', serviceId: 'vcs', action: 'api_get', path: '/info' }],
    [['ssh', 'remote', 'uptime', '--host', 'server', '--asset', 'asset', '--account', 'me', '--stdin', '@input',
      '--read-only', '--mint-params', '{"site":"test"}', '--env', 'test'],
    { carrier: 'ssh', serviceId: 'remote', command: 'uptime', targetHost: 'server', assetId: 'asset', account: 'me',
      stdin: 'hello', mintParams: { site: 'test' }, readOnly: true }, { environment: 'test' }],
    [['sql', 'db', 'select ?', '--params', '[42]'], { carrier: 'sql', serviceId: 'db', sql: 'select ?', params: [42] }],
    [['cli', 'tool', '--cwd', '/tmp', '--env', 'FOO=bar', '--env', 'BAR=two', '--stdin', 'text', '--read-only',
      '--project', 'example', '--', 'get', '--env', 'flag'],
    { carrier: 'cli', serviceId: 'tool', args: ['get', '--env', 'flag'], env: { FOO: 'bar', BAR: 'two' },
      cwd: '/tmp', stdin: 'text', readOnly: true }, { project: 'example' }],
  ];
  for (const [args, request, meta = {}] of cases) {
    const result = cli(args);
    expect(result.data).toEqual({ request, meta });
    gatewayActionRequestSchema.parse(result.data.request);
    gatewayCallMetaSchema.parse(result.data.meta);
  }
});

it('preserves gated receipts, omits frozen requests, and separates denial from HTTP failure', () => {
  const gated = cli(['ssh', 'gate', 'apply']);
  expect(gated).toMatchObject({ status: 'gated', proposalId: 'D-1234ABCD', autoApproved: true,
    receipt: { status: 'confirmed', executedAt: '2026-01-01T00:00:00Z' } });
  expect(JSON.stringify(gated)).not.toContain('private');
  expect(cli(['sql', 'deny', 'select 1'], 3).outcome).toBe('denied');
  expect(cli(['sql', 'fail', 'select 1'], 1)).toBeUndefined();
  expect(cli(['sql', 'redact', 'select 1']).data).toEqual({
    password: '[redacted]', self: '[redacted]', fields: [{ '[redacted]': 'key', 'set-cookie': '[redacted]' }],
  });
});

const identity = { channel: 'cli', permissionDomain: 'test', speakerId: 'alice', audience: 'internal' } as const;

it('prepares an empty hub, an executable detent and only visible services before launching a Lab', async () => {
  const close = vi.fn();
  vi.spyOn(server, 'listen').mockResolvedValue({ port: 1234, url: 'http://127.0.0.1:1234', close });
  let workspace: string | undefined;
  await expect(openLab({
    apiKey: 'private-key', gatewayToken: 'session-only', gatewaySocket: '/run/session.sock',
    hubRepo: { path: join(root, 'bare'), revision: EMPTY_REPO_REVISION, bootstrapOwners: ['alice'] },
    serviceSummaries: [
      { id: 'source', kind: 'git', level: 'internal', canWrite: true },
      { id: 'finance', kind: 'sql', level: 'restricted', canWrite: false },
    ],
    testDriver: { platform: 'linux', prepareLaunch(spec) {
      workspace = spec.workspace;
      expect(readdirSync(spec.hubDir!)).toEqual([]);
      expect(statSync(spec.detentCliPath!).mode & 0o777).toBe(0o555);
      expect(readFileSync(spec.detentCliPath!, 'utf8')).toEqual(readFileSync('executor/lab/detent-cli.mjs', 'utf8'));
      expect(spec.gatewaySocket).toBe('/run/session.sock');
      const raw = readFileSync(spec.instructions, 'utf8');
      expect(JSON.parse(raw)).toMatchObject({ speakerId: 'alice', audience: 'internal',
        hub: { path: '/hub', revision: EMPTY_REPO_REVISION, isBootstrap: true }, services: [{ id: 'source' }] });
      expect(raw + JSON.stringify(spec)).not.toMatch(/session-only|private-key|finance/);
      throw Error('STAGING_INSPECTED');
    } },
  }, identity, async () => true)).rejects.toThrow('STAGING_INSPECTED');
  expect(close).toHaveBeenCalledOnce();
  expect(workspace).toBeDefined();
  expect(existsSync(workspace!)).toBe(false);
});

it('materializes authorized Git snapshots and omits higher classifications and denied repositories', async () => {
  const repo = join(root, 'source');
  mkdirSync(repo);
  git(repo, ['init', '-q', '--initial-branch=main', '--template=']);
  writeFileSync(join(repo, 'README'), 'source');
  git(repo, ['add', '.']);
  git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'seed']);
  const { projects } = hubGovernanceSchema.parse({ projects: {
    app: { owners: ['alice'], repos: ['team/service', 'other/service', 3, 4] },
    hidden: { owners: ['alice'], repos: [5], audience: 'restricted' },
  } });
  const canAccessRepo = vi.fn(async ({ projectId }: { projectId: number | string }) => projectId !== 3);
  const resolveRepoRemote = vi.fn(async ({ projectId }: { projectId: number | string }) => ({
    remoteUrl: pathToFileURL(repo).href, level: projectId === 4 ? 'restricted' as const : 'internal' as const,
  }));
  const failures = vi.fn();
  const snapshots = await syncHubProjectSnapshots({ canAccessRepo, resolveRepoRemote }, identity, root, projects, failures);
  expect(failures).not.toHaveBeenCalled();
  expect(snapshots.map(item => item.projectId)).toEqual(['team/service', 'other/service']);
  expect(new Set(snapshots.map(item => item.alias)).size).toBe(2);
  for (const item of snapshots) {
    const path = join(root, 'repos', item.alias);
    expect(readFileSync(join(path, 'README'), 'utf8')).toBe('source');
    expect(git(path, ['remote', 'get-url', '--push', 'origin']).trim()).toBe('DISABLED');
  }
  expect(resolveRepoRemote).toHaveBeenCalledTimes(4);
  expect(canAccessRepo).toHaveBeenCalledTimes(3);
});

it('keeps authenticated redirects out of the public cache', async () => {
  const lab = proxy({ originHeaders: { [internal]: { authorization: 'scoped' } },
    fetch: async (url, init) => {
      if (String(url).startsWith(internal)) return Response.redirect(external + '/signed');
      expect(init?.headers).toBeUndefined();
      return new Response('artifact');
    } });
  expect((await lab.get(internal + '/repo')).body).toBe('artifact');
  expect(readdirSync(cacheDir())).toEqual([]);
  lab.lockToInternalOrCache();
  expect((await lab.get(external + '/signed')).status).toBe(403);
});

it('prints self-describing CLI help without gateway env vars', () => {
  const result = spawnSync(process.execPath, [resolve('executor/lab/detent-cli.mjs'), '--help'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
  });
  expect(result.status).toBe(0);
  for (const needle of ['detent schema', '--query k=v', '--precheck', '--reconcile', 'merge_mr', 'outcome":"gated"']) {
    expect(result.stdout).toContain(needle);
  }
});
