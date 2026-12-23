import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { Agent, createServer, request, type ServerResponse, type IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { formatScopeContext } from '../../colleague/engineering/context.ts';
import { createModelProxy } from '../lab/model-proxy.ts';
import { duplexPair, Readable } from 'node:stream';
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

it('restricts suffix wildcards to subdomains with the configured scheme and port and keeps credentials exact', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async (_, init) => new Response(new Headers(init?.headers).get('X-Auth') ?? 'public'));
  const suffix = 'https://*.pkg.example';
  const sub = 'https://a.pkg.example';
  const lab = proxy({ allowedOrigins: [suffix, sub, 'http://*.pkg.example:8080/'], fetch,
    originHeaders: { [sub]: { 'X-Auth': 'private' } } });
  expect((await lab.get(sub + '/one')).body).toBe('private');
  expect((await lab.get('https://a.b.pkg.example/file')).body).toBe('public');
  expect((await lab.get('http://a.pkg.example:8080/file')).status).toBe(200);
  for (const origin of ['https://pkg.example', 'https://evil-pkg.example', 'http://a.pkg.example',
    'https://a.pkg.example:8080', 'https://a.pkg.example.evil']) expect((await lab.get(origin + '/file')).status).toBe(403);
  expect(fetch).toHaveBeenCalledTimes(3);
  const connectLab = proxy({ allowedOrigins: [suffix], maxBytes: 1 });
  for (const [host, expected] of [['nested.a.pkg.example', '413 Payload Too Large'], ['evil-pkg.example', '403 Forbidden']]) {
    const [client, peer] = duplexPair();
    connectLab.connect({ url: host + ':443' } as IncomingMessage, peer, Buffer.alloc(2));
    expect(await text(client)).toContain(expected);
  }
  for (const pattern of [suffix, '*']) {
    expect(() => proxy({ allowedOrigins: [pattern], originHeaders: { [sub]: { 'X-Auth': 'private' } } }))
      .toThrow('INVALID_PROXY_HEADERS');
    expect(() => proxy({ allowedOrigins: [pattern], internalOrigins: [pattern] })).toThrow('INVALID_PROXY_ORIGIN');
  }
  for (const invalid of ['https://*.example', 'https://*.a..example', 'https://*.*.example', 'https://user@*.pkg.example',
    'https://*.pkg.example/path', 'https://*.pkg.example?x', 'https://*.pkg.example#', 'ftp://*.pkg.example'])
    expect(() => proxy({ allowedOrigins: [invalid] })).toThrow('INVALID_PROXY_ORIGIN');
  lab.lockToInternalOrCache();
  expect(await lab.get('https://a.b.pkg.example/new')).toMatchObject({ status: 403, body: 'TAINT_EGRESS_LOCKED' });
});

it('applies the IP blocklist and taint lock even with unrestricted public origins', async () => {
  const pinned = proxy({ allowedOrigins: ['*'] });
  for (const host of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '[::1]'])
    expect((await pinned.get('http://' + host + '/')).status).toBe(403);
  const [client, peer] = duplexPair();
  pinned.connect({ url: '127.0.0.1:443' } as IncomingMessage, peer, Buffer.alloc(0));
  expect(await text(client)).toContain('403 Forbidden');
  const started = Promise.withResolvers<void>();
  const lab = proxy({ allowedOrigins: ['*'], fetch: async (url, init) => {
    if (!String(url).endsWith('/pending')) return new Response('ok');
    started.resolve();
    return new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(Error('locked'))));
  } });
  expect((await lab.get('http://somewhere.example/file')).status).toBe(200);
  const pending = lab.get(external + '/pending');
  await started.promise;
  const [tunnel, socket] = duplexPair();
  lab.connect({ url: '127.0.0.1:443' } as IncomingMessage, socket, Buffer.alloc(0));
  lab.lockToInternalOrCache();
  expect(socket.destroyed).toBe(true);
  tunnel.destroy();
  expect(await pending).toMatchObject({ status: 403, body: 'TAINT_EGRESS_LOCKED' });
  expect((await lab.get('http://somewhere.example/file')).status).toBe(200);
  expect((await lab.get(external + '/new', 'HEAD')).status).toBe(403);
  expect((await lab.get(internal + '/new')).status).toBe(200);
  const [down, up] = duplexPair();
  lab.connect({ url: 'public.example:443' } as IncomingMessage, up, Buffer.alloc(0));
  expect(await text(down)).toContain('403 TAINT_EGRESS_LOCKED');
});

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
    if (req.method === 'POST' && req.url === '/v1/cancel/D-1234ABCD')
      return send({ proposalId: 'D-1234ABCD', status: 'canceled', canceled: true });
    if (req.method !== 'POST' || req.url !== '/v1/dispatch') return res.writeHead(404).end();
    const data = JSON.parse(await text(req));
    switch (data.request.serviceId) {
      case 'download':
        if (JSON.stringify(data).includes('out.bin')) return res.writeHead(400).end();
        return send({ outcome: 'executed', status: 200, data: data.request.responseMode === 'base64' ? 'AP8=' : 'text' });
      case 'missing': return send({ outcome: 'executed', status: 404, data: 'missing file' });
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
  expect(cli(['cancel', 'D-1234ABCD'])).toEqual({ proposalId: 'D-1234ABCD', status: 'canceled', canceled: true });
  cli(['cancel', '../other'], 2);
  cli(['cancel', 'D-1234ABCD', 'extra'], 2);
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
      '--read-only', '--mint-params', '{"site":"test"}', '--env', 'test', '--target-scope', 'app:test:remote:hold'],
    { carrier: 'ssh', serviceId: 'remote', command: 'uptime', targetHost: 'server', assetId: 'asset', account: 'me',
      stdin: 'hello', mintParams: { site: 'test' }, readOnly: true }, { environment: 'test', targetScope: 'app:test:remote:hold' }],
    [['sql', 'db', 'select ?', '--params', '[42]'], { carrier: 'sql', serviceId: 'db', sql: 'select ?', params: [42] }],
    [['cli', 'tool', '--cwd', '/tmp', '--env', 'FOO=bar', '--env', 'BAR=two', '--stdin', 'text', '--read-only',
      '--project', 'example', '--environment', 'prod', '--target-scope', 'example:prod:tool', '--', 'get', '--env', 'flag'],
    { carrier: 'cli', serviceId: 'tool', args: ['get', '--env', 'flag'], env: { FOO: 'bar', BAR: 'two' },
      cwd: '/tmp', stdin: 'text', readOnly: true }, { project: 'example', environment: 'prod', targetScope: 'example:prod:tool' }],
  ];
  for (const [args, request, meta = {}] of cases) {
    const result = cli(args);
    expect(result.data).toEqual({ request, meta });
    gatewayActionRequestSchema.parse(result.data.request);
    gatewayCallMetaSchema.parse(result.data.meta);
  }
});

it('accepts raw and multipart bodies and saves successful downloads locally with their digest', () => {
  const post = ['http', 'api', 'POST', '/files'];
  writeFileSync(join(root, 'raw'), 'not JSON\n');
  writeFileSync(join(root, 'blob'), Buffer.from([0, 255]));
  expect(cli([...post, '--data-raw', '@raw']).data.request.body).toBe('not JSON\n');
  expect(cli([...post, '--data-raw', '42']).data.request.body).toBe('42');
  expect(cli([...post, '--multipart', 'field=a=b', '--multipart', 'upload=@blob;type=application/octet-stream'])
    .data.request.multipart).toEqual([{ name: 'field', value: 'a=b' },
    { name: 'upload', filename: 'blob', contentType: 'application/octet-stream', base64: 'AP8=' }]);
  for (const flags of [['--data', '1', '--data-raw', '2'], ['--multipart', 'a=b', '--data-raw', '2'],
    ['--multipart', 'a=b', '--content-type', 'text/plain'], ['--multipart', '=value']]) cli([...post, ...flags], 2);
  const bin = join(root, 'out.bin');
  const output = ['--output', 'out.bin'];
  const bytes = Buffer.from([0, 255]);
  expect(cli(['http', 'download', 'GET', '/', ...output]).data).toEqual({ savedTo: 'out.bin', bytes: 2,
    sha256: createHash('sha256').update(bytes).digest('hex') });
  expect(readFileSync(bin)).toEqual(bytes);
  expect(cli(['http', 'missing', 'GET', '/', ...output])).toMatchObject({ status: 404, data: 'missing file' });
  expect(readFileSync(bin)).toEqual(bytes);
  cli(['http', 'download', 'GET', '/', ...output, '--response-mode', 'text']);
  expect(readFileSync(bin, 'utf8')).toBe('text');
});

it('captures sorted bundle paths, modes and binary bytes and rejects unsafe inputs', () => {
  const dir = join(root, 'bundle');
  mkdirSync(join(dir, 'sub'), { recursive: true });
  const args = ['cli', 'tool', '--bundle', 'bundle', '--', 'plan'];
  cli(args, 2);
  writeFileSync(join(dir, 'sub/run'), 'echo ok', { mode: 0o755 });
  writeFileSync(join(dir, '.file'), Buffer.from([0, 255]));
  const req = cli(args).data.request;
  expect(req.bundle).toEqual([
    { path: '.file', mode: '100644', encoding: 'base64', content: 'AP8=' },
    { path: 'sub/run', mode: '100755', encoding: 'utf8', content: 'echo ok' },
  ]);
  gatewayActionRequestSchema.parse(req);
  symlinkSync('sub/run', join(dir, 'link'));
  cli(args, 2);
  rmSync(join(dir, 'link'));
  writeFileSync(join(dir, '.git'), 'forbidden');
  cli(args, 2);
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

it('shows visible project scopes and service boundaries in the Lab and prompt without identities', async () => {
  vi.spyOn(server, 'listen').mockResolvedValue({ port: 1234, url: 'http://127.0.0.1:1234', close: vi.fn() });
  const service = { id: 'tools', kind: 'cli', level: 'internal', canWrite: true, environment: 'prod',
    allowedSubcommands: ['show', 'set'], readSubcommands: ['show'] } as const;
  const rawService = { ...service, envSecrets: { KEY: 'private-value' } };
  const governance = hubGovernanceSchema.parse({ projects: {
    app: { repos: [42], owners: ['private-owner'], audience: 'internal', environments: { prod: { owners: ['private-owner'] } } },
    hidden: { repos: [99], owners: ['private-owner'], audience: 'restricted' },
  } });
  await expect(openLab({
    apiKey: 'private-key', serviceSummaries: [rawService],
    hubSnapshot: { revision: EMPTY_REPO_REVISION, isBootstrap: false, rootOwners: ['private-root'], fileCount: 1, governance },
    testDriver: { platform: 'linux', prepareLaunch(spec) {
      const raw = readFileSync(spec.instructions, 'utf8');
      for (const text of [raw, formatScopeContext(raw)]) {
        const scope = JSON.parse(text);
        expect(scope.hub.projects).toEqual({ app: { repos: [42], environments: ['prod'] } });
        expect(scope.services).toEqual([service]);
        expect(text).not.toMatch(/private-owner|private-root|private-value|hidden/);
      }
      throw Error('STAGING_INSPECTED');
    } },
  }, identity, async () => true)).rejects.toThrow('STAGING_INSPECTED');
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

it('routes environment metadata independently of CLI variables and escapes literal at signs', () => {
  expect(cli(['cli', 'tools', '--environment', 'prod', '--env', 'K=v', '--stdin', '@@literal', '--', 'set']).data)
    .toMatchObject({ meta: { environment: 'prod' }, request: { env: { K: 'v' }, stdin: '@literal' } });
  const post = ['http', 'api', 'POST', '/upload'];
  expect(cli([...post, '--multipart', 'field=@@literal']).data.request.multipart).toEqual([{ name: 'field', value: '@literal' }]);
  cli([...post, '--env', 'prod', '--environment', 'test'], 2);
});

it('saves Git archives locally by default and rejects download flags on writes', () => {
  const args = ['git', 'download', 'api_get', '--json', '{"path":"/repository/archive.tar.gz"}', '--output', 'out.bin'];
  const bytes = Buffer.from([0, 255]);
  expect(cli(args).data).toEqual({ savedTo: 'out.bin', bytes: 2, sha256: createHash('sha256').update(bytes).digest('hex') });
  expect(readFileSync(join(root, 'out.bin'))).toEqual(bytes);
  cli([...args, '--response-mode', 'text']);
  expect(readFileSync(join(root, 'out.bin'), 'utf8')).toBe('text');
  for (const flag of [['--output', 'out.bin'], ['--response-mode', 'text']])
    cli(['git', 'download', 'push_files', '--json', '{}', ...flag], 2);
  cli([...args, '--response-mode', 'tail'], 2);
});

it('permits private DNS answers only for the exact internal mirror and checks redirects again', async () => {
  const mirror = 'http://127.0.0.1:8800';
  const lab = proxy({ allowedOrigins: ['*'], internalOrigins: [mirror] });
  const upstream = createServer((req, res) => {
    if (req.url === '/redirect') return res.writeHead(302, { location: 'http://127.0.0.1:8801/file' }).end();
    res.end('package');
  });
  const connections = vi.spyOn(Agent.prototype, 'createConnection').mockImplementation(() => {
    const [client, peer] = duplexPair();
    upstream.emit('connection', peer);
    return client as Socket;
  });
  expect(await lab.get(mirror + '/file')).toMatchObject({ status: 200, body: 'package' });
  expect((await lab.get(mirror + '/redirect')).status).toBe(403);
  expect((await lab.get('http://127.0.0.1:8801/file')).status).toBe(403);
  expect(connections).toHaveBeenCalledTimes(2);
});

it('retains assistant reasoning across tool calls, refreshes stream idle time and refunds only header timeouts', async () => {
  const listen = vi.spyOn(server, 'listen').mockResolvedValue({ port: 1, url: 'http://127.0.0.1:1', close: vi.fn() });
  const model = await createModelProxy({ provider: 'openai-compatible', apiKey: 'private-key', upstreamTimeoutMs: 200 });
  const grant = model.issue({ sessionId: 's', maxRequests: 2, maxOutputTokensPerRequest: 10,
    maxTotalOutputTokens: 20, allowedModels: ['reasoner'], ttlMs: 10000 });
  const messages = [{ role: 'assistant', reasoning_content: 'context', content: null, tool_calls: [] },
    { role: 'tool', tool_call_id: 'a', content: 'result' }, { role: 'assistant', reasoning_content: null, content: 'answer' }];
  const handle = listen.mock.calls[0][0];
  const invoke = async () => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ messages, stream: true, model: 'reasoner' }))]),
      { method: 'POST', url: '/chat/completions', headers: { authorization: 'Bearer ' + grant.token } });
    const res = { setHeader: vi.fn(), writeHead: vi.fn().mockReturnThis(), write: vi.fn(() => true), end: vi.fn(), on: vi.fn() };
    await handle(req as IncomingMessage, res as unknown as ServerResponse);
    return res;
  };
  const headers = { 'content-type': 'text/event-stream' };
  const upstream = vi.spyOn(globalThis, 'fetch')
    .mockImplementationOnce(async (_, init) => new Promise((_, reject) =>
      init?.signal?.addEventListener('abort', () => reject(Error('timeout')))))
    .mockImplementationOnce(async (_, init) => new Response(new ReadableStream({
      async start(controller) {
        for (let i = 0; i < 5; i++) {
          await delay(60);
          init?.signal?.throwIfAborted();
          controller.enqueue(Buffer.from(': tick\n\n'));
        }
        controller.enqueue(Buffer.from('data: {"usage":{"completion_tokens":2}}\n\ndata: [DONE]\n\n'));
        controller.close();
      },
    }), { headers }))
    .mockImplementationOnce(async (_, init) => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from(': start\n\n'));
        init?.signal?.addEventListener('abort', () => controller.error(Error('idle')));
      },
    }), { headers }));
  expect((await invoke()).writeHead).toHaveBeenCalledWith(504);
  expect(grant.usage()).toMatchObject({ requests: 0, outputTokens: 0 });
  expect((await invoke()).write).toHaveBeenCalledWith('data: [DONE]\n\n');
  expect(JSON.parse(String(upstream.mock.calls[1][1]?.body)).messages).toEqual(messages);
  expect(grant.usage()).toMatchObject({ requests: 1, outputTokens: 2 });
  await expect(invoke()).rejects.toThrow('idle');
  expect(grant.usage()).toMatchObject({ requests: 2, outputTokens: 12 });
});

const harness = vi.hoisted(() => ({ run: vi.fn(), close: vi.fn() }));
vi.mock('@deepseek-ai/dsh-sdk-client', () => ({
  DeepSeekHarness: class {
    client = { start: vi.fn(), onRequest: vi.fn() };
    start = vi.fn();
    run = harness.run;
    close = harness.close;
  },
}));

it('renews a long turn serially, waits before flushing, and closes immediately on lease loss', async () => {
  vi.spyOn(server, 'listen').mockResolvedValue({ port: 1, url: 'http://127.0.0.1:1', close: vi.fn() });
  const turn = Promise.withResolvers<object>(), renewal = Promise.withResolvers<void>();
  const renew = vi.fn().mockResolvedValue(undefined);
  const verify = vi.fn(async () => true), release = vi.fn();
  harness.run.mockReturnValueOnce(turn.promise).mockReturnValueOnce(new Promise(() => undefined));
  const lab = await openLab({ apiKey: 'private-key', writerOwner: 'writer', runtimeMode: 'inproc',
    sessionLeaseStore: { acquire: async () => ({ sessionWriterEpoch: 7 }), renew, verify, release },
    testDriver: { platform: 'linux', prepareLaunch: () => ({
      dshBin: '/unused', extraPatches: [], cleanup: vi.fn(), describe: () => 'test',
    }) },
  }, identity, async () => true);
  vi.useFakeTimers();
  try {
    const result = lab.run('long');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(renew).toHaveBeenCalledTimes(3);
    expect(renew).toHaveBeenCalledWith(lab.sessionKey, 'writer', 7, 60_000);
    renew.mockReturnValueOnce(renewal.promise);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(renew).toHaveBeenCalledTimes(4);
    turn.resolve({ finishReason: 'stop' });
    await vi.advanceTimersByTimeAsync(1);
    expect(verify).not.toHaveBeenCalled();
    renewal.resolve();
    await expect(result).resolves.toMatchObject({ finishReason: 'stop' });
    expect(verify).toHaveBeenCalledOnce();
    renew.mockRejectedValueOnce(Error('STALE_SESSION_LEASE'));
    const stopped = expect(lab.run('lost')).rejects.toThrow('STALE_SESSION_LEASE');
    await vi.advanceTimersByTimeAsync(20_000);
    await stopped;
    expect(release).toHaveBeenCalledTimes(2);
    expect(harness.close).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(renew).toHaveBeenCalledTimes(5);
  } finally { vi.useRealTimers(); await lab.close(); }
});

it('pins private CONNECT only on the trusted port', async () => {
  const lab = proxy({ allowedOrigins: ['*'], internalOrigins: ['https://127.0.0.1:8443'] });
  const connect = vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket) {
    queueMicrotask(() => this.emit('error', Error('unavailable')));
    return this;
  });
  async function tunnel(port: number) {
    const [client, peer] = duplexPair();
    lab.connect({ url: '127.0.0.1:' + port } as IncomingMessage, peer, Buffer.alloc(0));
    return text(client);
  }
  expect(await tunnel(8444)).toContain('403 Forbidden');
  expect(connect).not.toHaveBeenCalled();
  expect(await tunnel(8443)).toContain('502 Bad Gateway');
  expect(connect).toHaveBeenCalledOnce();
});
