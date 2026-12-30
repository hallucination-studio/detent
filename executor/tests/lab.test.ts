import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type { ServerResponse, IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { formatScopeContext } from '../../colleague/engineering/context.ts';
import { createModelProxy } from '../lab/model-proxy.ts';
import { renderApprovalCard, renderReceiptCard } from '../cards.ts';
import { PassThrough, Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as server from '../server.ts';
import { git } from '../connectors/git.ts';
import { openLab, syncHubProjectSnapshots } from '../lab/workspace.ts';
import { EMPTY_REPO_REVISION, gatewayActionRequestSchema, gatewayCallMetaSchema, hubGovernanceSchema } from '../contracts.ts';
import { parse } from 'yaml';
import { z } from 'zod';

let root: string;
beforeEach(() => {
  const base = join(process.cwd(), '.cache');
  mkdirSync(base, { recursive: true });
  root = realpathSync(mkdtempSync(join(base, 'lab-test-')));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// Only the test child swaps the transport. The standalone CLI and HTTP server run unmodified.
const gateway = `
  import { Agent, createServer } from 'node:http';
  import { readFileSync } from 'node:fs';
  import { duplexPair } from 'node:stream';
  import { text } from 'node:stream/consumers';
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer session-bound') return res.writeHead(401).end();
    const send = value => res.end(JSON.stringify(value));
    if (req.method === 'GET' && req.url === '/v1/schema') return res.end(readFileSync('schema.json'));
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
      case 'deny': return send({ outcome: 'denied', tier: 'DENY', reason: 'WRONG_SERVICE',
        issues: [{ path: 'request.carrier', code: 'WRONG_SERVICE', expectedCarrier: 'git', providedCarrier: 'sql' }] });
      case 'pending': return send({ outcome: 'gated', tier: 'GATED', proposal: { id: 'D-1234ABCD', frozenRequest: 'private',
        project: 'app', environment: 'prod', resourceScope: 'app:prod:pending', minApprovers: 2 } });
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
  expect(cli(['status'])).toEqual({ route: '/v1/receipts' });
  expect(cli(['status', 'D-1234ABCD'])).toEqual({ route: '/v1/receipt/D-1234ABCD' });
  expect(cli(['cancel', 'D-1234ABCD'])).toMatchObject({ status: 'canceled', proposalId: 'D-1234ABCD' });
  expect(cli(['read-mark'])).toEqual({ route: '/v1/read-mark' });
  cli(['services'], 2, false);
  cli(['status', '../other'], 2);
  expect(cli(['cancel', 'D-1234ABCD'])).toEqual({ proposalId: 'D-1234ABCD', status: 'canceled', canceled: true });
  cli(['cancel', '../other'], 2);
  cli(['cancel', 'D-1234ABCD', 'extra'], 2);
  cli(['git', 'svc', 'create_tag', '--json', '{'], 2);
  cli(['http', 'svc', 'GET', '/', '--header', 'Authorization: Bearer hidden'], 2);
});

it('filters the live request schema by carrier and Git action without changing the full schema', () => {
  const request = z.toJSONSchema(gatewayActionRequestSchema, { unrepresentable: 'any' });
  writeFileSync(join(root, 'schema.json'), JSON.stringify({ request }));
  expect(cli(['schema'])).toEqual({ request });
  expect(cli(['schema', 'request'])).toEqual(request);
  const git = cli(['schema', 'git']);
  expect(git.length).toBeGreaterThan(1);
  for (const item of git) expect(item.properties.carrier.const).toBe('git');
  expect(cli(['schema', 'git', 'push_files'])).toMatchObject([{ properties: { action: { const: 'push_files' } } }]);
  expect(cli(['schema', 'http'])).toMatchObject([{ properties: { carrier: { const: 'http' } } }]);
  for (const args of [['git', 'absent'], ['request', 'push_files'], ['ssh', 'api_get'], ['absent']])
    cli(['schema', ...args], 2);
});

it('dispatches all five carriers with strict gateway fields and file input', () => {
  const check = { carrier: 'http', serviceId: 'api', path: '/check' };
  const reconcile = { ...check, successValues: [true] };
  writeFileSync(join(root, 'check.json'), JSON.stringify(check));
  writeFileSync(join(root, 'input'), 'hello');
  const cases: [string[], object, object?][] = [
    [['http', 'api', 'post', '/sample', '--query', 'key=x=y', 'b=2', '--header', 'X-Test: abc:def',
      '--data', '@check.json', '--content-type', 'application/json', '--response-mode', 'tail', '--read-only',
      '--summary', 'inspect', '--project', 'app', '--env', 'staging', '--precheck', '@check.json',
      '--reconcile', JSON.stringify(reconcile), '--rollback', 'restore version', '--target-scope', 'app:test'],
    { carrier: 'http', serviceId: 'api', method: 'POST', path: '/sample', query: { key: 'x=y', b: '2' },
      headers: { 'X-Test': 'abc:def' }, body: check, contentType: 'application/json', responseMode: 'tail', readOnly: true },
    { summary: 'inspect', project: 'app', environment: 'staging', precheck: check, reconcile,
      rollbackHint: 'restore version', targetScope: 'app:test' }],
    [['git', 'svc', 'api_get', '--json', '{"path":"projects/42/hooks"}'],
    { carrier: 'git', serviceId: 'svc', action: 'api_get', path: '/projects/42/hooks' }],
    [['git', 'svc', 'api_get', '--json', '{"path":" /projects/42/hooks "}'],
    { carrier: 'git', serviceId: 'svc', action: 'api_get', path: '/projects/42/hooks' }],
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
  expect(gated).not.toHaveProperty('awaitingTurnExit');
  expect(cli(['ssh', 'pending', 'apply'])).toEqual({ outcome: 'gated', tier: 'GATED', status: 'gated',
    proposalId: 'D-1234ABCD', project: 'app', environment: 'prod', resourceScope: 'app:prod:pending',
    minApprovers: 2, awaitingTurnExit: true });
  expect(cli(['sql', 'deny', 'select 1'], 3)).toEqual({ outcome: 'denied', tier: 'DENY', reason: 'WRONG_SERVICE',
    issues: [{ path: 'request.carrier', code: 'WRONG_SERVICE', expectedCarrier: 'git', providedCarrier: 'sql' }] });
  expect(cli(['sql', 'fail', 'select 1'], 1)).toBeUndefined();
  expect(cli(['sql', 'redact', 'select 1']).data).toEqual({
    password: '[redacted]', self: '[redacted]', fields: [{ '[redacted]': 'key', 'set-cookie': '[redacted]' }],
  });
});

const identity = { channel: 'cli', permissionDomain: 'test', speakerId: 'alice', audience: 'internal' } as const;

it('rejects explicit Lab directories under the system temporary root before opening any listener', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'lab-parent-'));
  const labsDir = join(temp, 'bad-labs');
  const unsafeMirrors = join(temp, 'shared-mirrors');
  const listenSpy = vi.spyOn(server, 'listen');
  try {
    await expect(openLab({ apiKey: 'unused', labsDir }, identity, async () => true)).rejects.toThrow('UNSAFE_MOUNT');
    await expect(openLab({ apiKey: 'unused', labsDir: join(root, 'safe-labs'), repoMirrorDir: unsafeMirrors },
      identity, async () => true)).rejects.toThrow('UNSAFE_MOUNT');
    vi.stubEnv('DETENT_LABS_DIR', labsDir);
    await expect(openLab({ apiKey: 'unused' }, identity, async () => true)).rejects.toThrow('UNSAFE_MOUNT');
    expect(readdirSync(labsDir)).toEqual([]);
    expect(listenSpy).not.toHaveBeenCalled();
  } finally {
    listenSpy.mockRestore();
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  }
});

it('prepares an empty hub, an executable detent and only visible services before launching a Lab', async () => {
  const close = vi.fn();
  vi.spyOn(server, 'listen').mockResolvedValue({ port: 1234, url: 'http://127.0.0.1:1234', close });
  let workspace: string | undefined;
  await expect(openLab({
    labsDir: join(root, 'labs'), apiKey: 'private-key', gatewayToken: 'session-only', gatewaySocket: '/run/session.sock',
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
        lab: { workspace, tmpDir: spec.tmpDir },
        hub: { path: spec.hubDir, revision: EMPTY_REPO_REVISION, isBootstrap: true }, services: [{ id: 'source' }] });
      expect(workspace.startsWith(join(root, 'labs', 'detent-lab-'))).toBe(true);
      const policy = parse(readFileSync(join(workspace, '..', 'isolation.patch.yml'), 'utf8'));
      expect(policy).toEqual([
        { id: 'sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workspace,
          additionalWritableRoots: [spec.sessionHome, spec.tmpDir] } },
        { id: 'approval', config: { policy: 'never' } },
      ]);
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
    access: 'read', globalBooleanFlags: ['--verbose'],
    globalValueFlags: ['--config'] } as const;
  const git = { id: 'source', kind: 'git', level: 'internal', canWrite: false,
    provider: 'gitlab', apiPathPrefix: '/api/v4' } as const;
  const rawService = { ...service, envSecrets: { KEY: 'private-value' } };
  const governance = hubGovernanceSchema.parse({ projects: {
    app: { repos: [42], owners: ['private-owner'], audience: 'internal', environments: { prod: { owners: ['private-owner'] } } },
    hidden: { repos: [99], owners: ['private-owner'], audience: 'restricted' },
  } });
  await expect(openLab({
    apiKey: 'private-key', serviceSummaries: [rawService, git],
    hubSnapshot: { revision: EMPTY_REPO_REVISION, isBootstrap: false, rootOwners: ['private-root'], fileCount: 1, governance },
    testDriver: { platform: 'linux', prepareLaunch(spec) {
      const raw = readFileSync(spec.instructions, 'utf8');
      for (const text of [raw, formatScopeContext(raw)]) {
        const scope = JSON.parse(text);
        expect(scope.lab).toEqual({ workspace: spec.workspace, tmpDir: spec.tmpDir });
        expect(scope.hub.projects).toEqual({ app: { repos: [42], environments: ['prod'] } });
        expect(scope.services).toEqual([service, git]);
        expect(text).not.toMatch(/private-owner|private-root|private-value|hidden/);
      }
      throw Error('STAGING_INSPECTED');
    } },
  }, identity, async () => true)).rejects.toThrow('STAGING_INSPECTED');
});

it('bounds concurrent snapshot work and reserves deterministic aliases and slots before resolution', async () => {
  const repos = ['a/foo', 'b/foo', 'c/foo', 'd/foo', 'e/foo', 'f/foo'];
  const { projects } = hubGovernanceSchema.parse({ projects: { app: { owners: ['alice'], repos } } });
  const pending = repos.map(() => Promise.withResolvers<void>());
  const started: string[] = [];
  const failed: string[] = [];
  const work = syncHubProjectSnapshots({ maxSnapshots: 5, canAccessRepo: async () => true,
    async resolveRepoRemote({ alias }) {
      started.push(alias);
      await pending[started.length - 1].promise;
      throw Error('unavailable');
    },
  }, identity, root, projects, item => failed.push(item.alias));
  expect(started).toEqual(['foo', 'foo-1', 'foo-2', 'foo-3']);
  pending[2].resolve();
  await vi.waitFor(() => expect(started).toHaveLength(5));
  for (const gate of pending) gate.resolve();
  expect(await work).toEqual([]);
  expect(failed).toEqual(['foo', 'foo-1', 'foo-2', 'foo-3', 'foo-4']);
});

it('materializes authorized Git snapshots and omits higher classifications and denied repositories', async () => {
  const repo = join(root, 'source');
  mkdirSync(repo);
  git(repo, ['init', '-q', '--initial-branch=main', '--template=']);
  writeFileSync(join(repo, 'README'), 'source');
  git(repo, ['add', '.']);
  git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'seed']);
  const { projects } = hubGovernanceSchema.parse({ projects: {
    app: { owners: ['alice'], repos: ['team/service', 'other/service', 3, 4, 55] },
    hidden: { owners: ['alice'], repos: [5], audience: 'restricted' },
  } });
  const canAccessRepo = vi.fn(async ({ projectId }: { projectId: number | string }) => projectId !== 3);
  const resolveRepoRemote = vi.fn(async ({ projectId }: { projectId: number | string }) => ({
    remoteUrl: pathToFileURL(repo).href, level: projectId === 4 ? 'restricted' as const : 'internal' as const,
    ...(projectId === 55 ? { slug: 'org/numeric_app', defaultBranch: 'main' } : {}),
  }));
  const failures = vi.fn();
  const repoMirrorDir = join(root, 'shared-mirrors');
  const snapshots = await syncHubProjectSnapshots({ canAccessRepo, resolveRepoRemote, repoMirrorDir }, identity, root, projects, failures);
  expect(readdirSync(repoMirrorDir)).toHaveLength(1);
  expect(failures).not.toHaveBeenCalled();
  expect(snapshots.map(item => item.projectId)).toEqual(['team/service', 'other/service', 55]);
  expect(snapshots.find(item => item.projectId === 55)).toMatchObject({
    alias: 'numeric_app', role: 'numeric_app', slug: 'org/numeric_app', path: '../repos/numeric_app',
  });
  expect(new Set(snapshots.map(item => item.alias)).size).toBe(3);
  for (const item of snapshots) {
    expect(item.path).toBe('../repos/' + item.alias);
    const path = join(root, 'repos', item.alias);
    expect(readFileSync(join(path, 'README'), 'utf8')).toBe('source');
    expect(git(path, ['remote', 'get-url', '--push', 'origin']).trim()).toBe('DISABLED');
  }
  expect(resolveRepoRemote).toHaveBeenCalledTimes(5);
  expect(canAccessRepo).toHaveBeenCalledTimes(4);

  const collisionRoot = join(root, 'collision-check');
  mkdirSync(collisionRoot);
  const collisionFailures: string[] = [];
  const collisionSnapshots = await syncHubProjectSnapshots({
    canAccessRepo: async () => true,
    async resolveRepoRemote({ projectId }) {
      if (projectId === 55) throw Error('lookup failed');
      return { remoteUrl: pathToFileURL(repo).href, level: 'internal' as const };
    },
    repoMirrorDir,
  }, identity, collisionRoot, hubGovernanceSchema.parse({
    projects: { app: { owners: ['alice'], repos: ['team/55', 55] } },
  }).projects, item => collisionFailures.push(String(item.projectId)));
  expect(collisionFailures).toEqual(['55']);
  expect(collisionSnapshots.map(item => item.alias)).toEqual(['55']);
  expect(readFileSync(join(collisionRoot, 'repos/55/README'), 'utf8')).toBe('source');
});

it('prints self-describing CLI help without gateway env vars', () => {
  const result = spawnSync(process.execPath, [resolve('executor/lab/detent-cli.mjs'), '--help'], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
  });
  expect(result.status).toBe(0);
  const bare = spawnSync(process.execPath, [resolve('executor/lab/detent-cli.mjs')], { encoding: 'utf8', env: {} });
  expect(bare.status).toBe(0);
  expect(bare.stdout).toBe(result.stdout);
  for (const needle of ['detent schema', '--project NAME', 'awaitingTurnExit: true', 'Never sleep', '--query k=v', '--precheck', '--reconcile', 'merge_mr', 'outcome":"gated"',
    'provider and apiPathPrefix', 'path is relative to service apiPathPrefix; omit /api/v4']) {
    expect(result.stdout).toContain(needle);
  }
});

it('routes environment metadata independently of CLI variables and escapes literal at signs', () => {
  expect(cli(['cli', 'tools', '--environment', 'prod', '--env', 'K=v', '--stdin', '@@literal', '--', 'set']).data)
    .toMatchObject({ meta: { environment: 'prod' }, request: { env: { K: 'v' }, stdin: '@literal' } });
  expect(cli(['http', 'api', 'GET', '/items/a%2Fb?limit=5']).data.request)
    .toMatchObject({ path: '/items/a%2Fb', query: { limit: '5' } });
  expect(cli(['git', 'gitlab', 'api_get', '--json', '{"path":"/projects/a%2Fb/pipelines?per_page=10"}']).data.request)
    .toMatchObject({ path: '/projects/a%2Fb/pipelines', query: { per_page: '10' } });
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

it('refuses unverified model calls without spending the grant and signals retry only for transient GitLab checks', async () => {
  const listen = vi.spyOn(server, 'listen').mockResolvedValue({ port: 1, url: 'http://127.0.0.1:1', close: vi.fn() });
  const eligible = vi.fn<() => Promise<boolean>>().mockRejectedValueOnce(Error('GITLAB_TRANSIENT'))
    .mockRejectedValueOnce(Object.assign(Error('authorization lookup timed out'), { code: 'GITLAB_TRANSIENT' }))
    .mockResolvedValueOnce(false).mockRejectedValueOnce(Error('UNVERIFIED'));
  const model = await createModelProxy({ provider: 'openai-compatible', apiKey: 'private-key', eligible });
  const grant = model.issue({ sessionId: 's', maxRequests: 1, maxOutputTokensPerRequest: 10,
    maxTotalOutputTokens: 10, allowedModels: ['reasoner'], ttlMs: 10000 });
  const upstream = vi.spyOn(globalThis, 'fetch').mockRejectedValue(Error('UNEXPECTED_UPSTREAM'));
  for (const expected of [[503, { 'retry-after': '1' }], [503, { 'retry-after': '1' }], [401], [401]]) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ messages: [], stream: true, model: 'reasoner' }))]),
      { method: 'POST', url: '/chat/completions', headers: { authorization: 'Bearer ' + grant.token } });
    const res = { writeHead: vi.fn().mockReturnThis(), end: vi.fn() };
    await listen.mock.calls[0][0](req as IncomingMessage, res as unknown as ServerResponse);
    expect(res.writeHead.mock.calls).toEqual([expected]);
    expect(res.end.mock.calls).toEqual([[]]);
  }
  expect(upstream).not.toHaveBeenCalled();
  expect(grant.usage()).toMatchObject({ requests: 0, outputTokens: 0 });
});

it.each([
  [429, '3', 429, '3'], [503, ' 42 ', 503, '42'], [504, '4', 504, undefined],
  [429, '12345', 429, undefined], [503, '-1', 503, undefined], [503, '1.5', 503, undefined],
  [400, '3', 502, undefined], [200, '3', 502, undefined],
] as const)('handles upstream %i with Retry-After %s without disclosing the error body', async (status, delay, expected, retry) => {
  const listen = vi.spyOn(server, 'listen').mockResolvedValue({ port: 1, url: 'http://127.0.0.1:1', close: vi.fn() });
  const model = await createModelProxy({ provider: 'openai-compatible', apiKey: 'private-key' });
  const grant = model.issue({ sessionId: 's', maxRequests: 1, maxOutputTokensPerRequest: 10,
    maxTotalOutputTokens: 10, allowedModels: ['reasoner'], ttlMs: 10000 });
  const upstream = new Response('private-key and confidential diagnostic', {
    status, headers: { 'retry-after': delay, 'x-private': 'private-key' },
  });
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(upstream);
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ messages: [], stream: true, model: 'reasoner' }))]),
    { method: 'POST', url: '/chat/completions', headers: { authorization: 'Bearer ' + grant.token } });
  const res = { setHeader: vi.fn(), writeHead: vi.fn().mockReturnThis(), write: vi.fn(), end: vi.fn(), on: vi.fn() };
  await listen.mock.calls[0][0](req as IncomingMessage, res as unknown as ServerResponse);
  expect(res.writeHead.mock.calls).toEqual([retry ? [expected, { 'retry-after': retry }] : [expected]]);
  expect(res.setHeader).not.toHaveBeenCalled();
  expect(res.write).not.toHaveBeenCalled();
  expect(res.end.mock.calls).toEqual([[]]);
  expect(upstream.bodyUsed).toBe(true);
  expect(grant.usage()).toMatchObject({ requests: 0, outputTokens: 0 });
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

it('forwards all JSON fields unchanged, merges include_usage, allows explicit HTTP baseUrl, and enforces limits/redaction', async () => {
  const listen = vi.spyOn(server, 'listen').mockResolvedValue({ port: 1, url: 'http://127.0.0.1:1', close: vi.fn() });
  const prevEnv = process.env.DETENT_MODEL_ALLOW_HTTP_ORIGIN;
  delete process.env.DETENT_MODEL_ALLOW_HTTP_ORIGIN;
  try {
    const model = await createModelProxy({
      provider: 'openai-compatible',
      baseUrl: 'http://proxy.internal:8080/v1',
      apiKey: 'real-upstream-key',
      secrets: ['extra-secret'],
    });
    const grant = model.issue({
      sessionId: 's', maxRequests: 1, maxOutputTokensPerRequest: 100,
      maxTotalOutputTokens: 100, allowedModels: ['gpt-test'], ttlMs: 10000,
    });
    const handle = listen.mock.calls[0][0];
    const upstream = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('data: {"usage":{"prompt_tokens":5,"completion_tokens":3}}\n\ndata: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    const body = {
      model: 'gpt-test',
      stream: true,
      max_tokens: 50,
      store: false,
      metadata: { trace: 'abc' },
      cache_control: { type: 'ephemeral' },
      response_format: { type: 'json_object' },
      stream_options: { continuous_usage_stats: true },
      reasoning: { effort: 'high' },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi ' + grant.token + ' extra-secret' }] }],
    };
    const invoke = async () => {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]),
        { method: 'POST', url: '/v1/chat/completions', headers: { authorization: 'Bearer ' + grant.token } });
      const res = { setHeader: vi.fn(), writeHead: vi.fn().mockReturnThis(), write: vi.fn(() => true), end: vi.fn(), on: vi.fn() };
      await handle(req as IncomingMessage, res as unknown as ServerResponse);
      return res;
    };
    await invoke();
    const [url, init] = upstream.mock.calls[0];
    expect(String(url)).toBe('http://proxy.internal:8080/v1/chat/completions');
    expect((init?.headers as Record<string, string>).authorization).toBe('Bearer real-upstream-key');
    const forwarded = JSON.parse(String(init?.body));
    expect(forwarded).toMatchObject({
      model: 'gpt-test',
      store: false,
      metadata: { trace: 'abc' },
      cache_control: { type: 'ephemeral' },
      response_format: { type: 'json_object' },
      reasoning: { effort: 'high' },
      stream_options: { continuous_usage_stats: true, include_usage: true },
    });
    expect(JSON.stringify(forwarded)).not.toContain(grant.token);
    expect(JSON.stringify(forwarded)).not.toContain('extra-secret');
    expect(JSON.stringify(forwarded)).toContain('[redacted]');
    expect(grant.usage()).toEqual({ requests: 1, outputTokens: 3, inputTokens: 5 });
    expect((await invoke()).writeHead).toHaveBeenCalledWith(429);
  } finally {
    if (prevEnv === undefined) delete process.env.DETENT_MODEL_ALLOW_HTTP_ORIGIN;
    else process.env.DETENT_MODEL_ALLOW_HTTP_ORIGIN = prevEnv;
  }
});

it('renders approval cards with outbound.details and receipt cards with status, codes, and 4000-char redacted excerpt', () => {
  const proposal = {
    id: 'opaque-prop-1',
    owner: { channel: 'cli', permissionDomain: 'd', projectId: 1, topic: 't', threadScope: 's', speakerId: 'u', audience: 'internal' as const, internal: false },
    project: 'app',
    resourceScope: 'app:prod',
    effectId: 'eff-1',
    requestDigest: 'a'.repeat(64),
    policyDigest: 'b'.repeat(64),
    protectionEpoch: 1,
    carrier: 'plan' as const,
    serviceId: 'plan',
    summary: 'Apply plan',
    frozenRequest: { carrier: 'plan' as const, serviceId: 'plan' as const, plan: '# Plan\nsecret-val\n' + 'x'.repeat(20) },
    unknowns: 'None observed',
    minApprovers: 1,
    eligibleApprovers: ['alice'],
    autoApproveEligible: false,
    level: 'internal' as const,
    expiresAt: '2026-12-31T00:00:00.000Z',
    createdAt: '2026-12-30T00:00:00.000Z',
  };
  const signingKey = 'secret-val-0123456789abcdef0123456789';
  const approval = renderApprovalCard(proposal, true, signingKey);
  const approvalText = approval.map(part => part.value).join('\n');
  expect(approvalText).toContain('回复「同意」批准执行，或「拒绝」取消（可选填原因：拒绝 原因）。');
  expect(approvalText).not.toContain(signingKey);
  expect(approval.some(part => part.kind === 'trusted-layout' && part.value.includes('<details>'))).toBe(true);

  const receipt = {
    proposalId: proposal.id,
    effectId: proposal.effectId,
    requestDigest: proposal.requestDigest,
    status: 'failed' as const,
    appliedCount: 0,
    totalCount: 1,
    exitCode: 2,
    httpStatus: 500,
    output: signingKey + '\n' + 'y'.repeat(4500),
    summary: 'failed',
    executedAt: '2026-12-30T01:00:00.000Z',
  };
  const card = renderReceiptCard(proposal, receipt, signingKey);
  const prose = card.filter(part => part.kind === 'prose').map(part => part.value).join('\n');
  expect(prose).toContain('执行失败');
  expect(prose).toContain('exitCode=2');
  expect(prose).toContain('httpStatus=500');
  expect(prose).not.toContain(signingKey);
  expect(prose).toContain('[redacted]');
  expect(prose).toContain('\n…\n```');
  expect(prose.length).toBeLessThan(4600);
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

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

it.each(['completed', 'aborted', 'failed'])('cancels outstanding Zone 2 questions when the turn is %s', async end => {
  vi.spyOn(server, 'listen').mockResolvedValue({ port: 1, url: 'http://127.0.0.1:1', close: vi.fn() });
  const stdin = new PassThrough(), stdout = new PassThrough();
  const child = Object.assign(new ChildProcess(), { stdin, stdout });
  vi.mocked(spawn).mockReturnValueOnce(child);
  const question = Promise.withResolvers<AbortSignal>();
  const emit = (frame: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  let workspace: string, complete: () => void;
  stdin.on('data', data => {
    const { id, method, params } = JSON.parse(data);
    if (method === 'runtime/health') emit({ id, result: { ok: true, sessionReady: true, logicalCwd: workspace } });
    if (method === 'runtime/run') {
      complete = () => emit({ id, result: { ok: true, dshMessageId: params.dshMessageId, finishReason: 'completed',
        outcome: { kind: 'completed', body: 'done' } } });
      emit({ id: 'q', method: 'runtime/user-question', params: { request: {} } });
    }
    if (method === 'runtime/close') emit({ id, result: { ok: true } });
  });
  stdin.on('finish', () => child.emit('close'));
  const lab = await openLab({ apiKey: 'unused', runtimeMode: 'zone2', labsDir: join(root, 'labs'),
    testDriver: { platform: 'linux', prepareLaunch(spec) {
      workspace = spec.workspace;
      return { dshBin: '/unused', extraPatches: [], cleanup: vi.fn(), describe: () => 'test' };
    } },
    onUserQuestion: async (_, { signal }) => {
      question.resolve(signal);
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { cancelled: true };
    },
  }, identity, async () => true);
  try {
    const controller = new AbortController();
    const turn = lab.run('prompt', [], undefined, undefined, controller.signal);
    const signal = await question.promise;
    expect(signal.aborted).toBe(false);
    if (end === 'completed') {
      complete!();
      await expect(turn).resolves.toMatchObject({ finalResponse: 'done' });
    } else {
      if (end === 'aborted') controller.abort(Error('ABORTED'));
      else child.emit('close');
      await expect(turn).rejects.toThrow(end === 'aborted' ? 'ABORTED' : 'ZONE2_RUNTIME_FAILED');
    }
    expect(signal.aborted).toBe(true);
  } finally { await lab.close(); }
});
