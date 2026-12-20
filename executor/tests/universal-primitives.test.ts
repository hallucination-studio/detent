import { execFileSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { chmodSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Attempt, Receipt } from '../../clearinghouse/src/index.ts';
import {
  AdapterObserver, ArtifactStore, EphemeralSecretStore, Executor, Seals, adapterManifest, admitCliRequest,
  admitHttpRequest, admitSshRequest, applyAuthRecipe, authRecipe, authorityFromVerifier,
  buildPinnedGitArchiveFromRepo, buildPinnedGitArchiveFromZip, buildZipArchive,
  containsValueBindings, createAdapterTarget, evaluateExpr, executeHttpExchange,
  expandPathTemplate, extractZipArchive, finalizeArchive, getJsonPointer, parseAdapterManifest,
  parseSafeJson, renderCommandTemplate, resolveConnection, resolveValueBindings, runAdapterHook,
  runIsolatedModule, validateFieldMap,
  type AdapterTargetOptions, type Dispatch, type HttpAdmission, type OperationAdapterManifest, type Policy,
  type Registration, type Target,
} from '../index.ts';
import { clearOAuth2TokenCache } from '../exchange/auth-recipes.ts';
import { executePinnedCli } from '../exchange/cli.ts';
import { SshExchangeCarrier } from '../exchange/ssh.ts';
import type { SealBackend } from '../seal.ts';
import { ExchangeSession } from '../exchange/session.ts';
import { snapshot } from '../connectors/target.ts';
import { bounds } from '../connectors/types.ts';
import { digest } from '../seal.ts';
import { scratch, trialLedger } from './delivery-fixture.ts';
import { policy, repository } from './hub-fixture.ts';

const sha = 'a'.repeat(40), date = 'Sat, 01 May 2021 12:00:00 GMT';
const room = { channel: 'cli', projectId: '1', topic: 'test', threadScope: 'one', permissionDomain: 'ops',
  speakerId: 'uid:4', audience: 'internal', internal: false } as const;

it('executes only pure transforms over recursively frozen input', async () => {
  expect(await runIsolatedModule('export const map = ({a}) => ({frozen:Object.isFrozen(a), n:a[0]+1})',
    'map', { a: [1] })).toEqual({ frozen: true, n: 2 });
});
it.each(["await fetch('https://outside.example')", "await import('node:fs')", 'process.env',
  "eval('1')", "new Function('return 1')", 'while(true){}', 'return {__proto__:{bad:1}}',
  'return {["__proto__"]:{bad:1}}', 'return {nested:{__proto__:{bad:1}}}', 'return {n:Infinity}', 'return {n:9007199254740993}', 'return {v:"x".repeat(2200000)}',
  'return Array.from({length:35}).reduce(a=>({a}),{})', 'throw Error("private")',
])('refuses isolated module %s without disclosing details', async body => {
  const started = Date.now();
  await expect(runIsolatedModule('export default async () => {' + body + '; return {}}', 'default', {}))
    .rejects.toThrow(/^ISOLATE_FAILED$/);
  expect(Date.now() - started).toBeLessThan(1000);
});

it('checks pointers, expressions, object keys, typed defaults and YAML source limits', () => {
  for (const raw of ['{"__proto__":{}}', '{"constructor":1}', '9007199254740993', '1e999'])
    expect(() => parseSafeJson(raw)).toThrow();
  expect(() => parseSafeJson('[1,2]', { maxNodes: 2 })).toThrow();
  expect(getJsonPointer({ 'a/b': [{ '~': 1 }] }, '/a~1b/0/~0')).toBe(1);
  expect(getJsonPointer([1], '/01')).toBeUndefined();
  expect(() => getJsonPointer({}, '/x/~2')).toThrow();
  expect(evaluateExpr({ $all: [{ $eq: [{ a: 1, b: 2 }, { b: 2, a: 1 }] },
    { $in: [{ $read: 'x/0' }, ['a']] }] }, { reads: { x: ['a'] } })).toBe(true);
  expect(() => evaluateExpr({ $secret: 'x' }, {})).toThrow('UNKNOWN_DIRECTIVE');
  expect(validateFieldMap({ x: { type: 'integer', default: 4 }, y: { type: 'string', required: false } }, {})).toEqual({ x: 4 });
  expect(() => validateFieldMap({ x: 'file-map' }, { x: { '../bad': 'a' } })).toThrow();
  expect(() => validateFieldMap({}, { extra: 1 })).toThrow();
  for (const suffix of ['input: {password: literal}', 'id: duplicate', 'module: !!js foo', 'input: &a {}\noutput: *a'])
    expect(() => parseAdapterManifest('id: one\nversion: 1\nbinding: svc\ncarrier: http\neffect: read\nresourceType: app\n' +
      suffix, 'one.yml')).toThrow();
});

it('authenticates using the admitted request target and ordered signed headers', () => {
  const req = { method: 'POST', date, pathWithQuery: '/v1/r?q=a+b' };
  expect(applyAuthRecipe({ kind: 'none' }, {}, req)).toEqual({});
  expect(applyAuthRecipe({ kind: 'bearer', tokenEnv: 'TOKEN' }, { token: 'xy' }, req)).toEqual({ Authorization: 'Bearer xy' });
  expect(applyAuthRecipe({ kind: 'header', headerName: 'X-Api', valueEnv: 'API' }, { value: 'k' }, req)).toEqual({ 'X-Api': 'k' });
  expect(applyAuthRecipe({ kind: 'basic', usernameEnv: 'USER', passwordEnv: 'PASS' },
    { username: 'u', password: 'p' }, req)).toEqual({ Authorization: 'Basic dTpw' });
  const recipe = authRecipe.parse({ kind: 'http-signature-hmac-sha256', keyIdEnv: 'KEY', secretEnv: 'SECRET',
    staticHeaders: { 'X-Org': 'one' } });
  const signature = createHmac('sha256', 'mac').update('(request-target): post /v1/r?q=a+b\naccept: application/json\ndate: ' + date).digest('base64');
  expect(applyAuthRecipe(recipe, { keyId: 'key', secret: 'mac' }, req)).toEqual({
    Authorization: 'Signature keyId="key",algorithm="hmac-sha256",headers="(request-target) accept date",signature="' + signature + '"',
    Accept: 'application/json', Date: date, 'X-Org': 'one',
  });
  expect(() => authRecipe.parse({ kind: 'bearer', tokenEnv: 'token' })).toThrow();
});

const get = { id: 'inspect', resourceType: 'app', effect: 'read', method: 'GET',
  pathTemplate: '/apps/{resource.id}', allowedQuery: ['page', 'size'] } as const;
const write = { id: 'sync', resourceType: 'app', effect: 'write', method: 'POST', pathTemplate: '/sync' } as const;
const http = { carrier: 'http', binding: 'svc', origin: 'https://svc.example', read: { kind: 'none' },
  write: { kind: 'bearer', tokenEnv: 'TOKEN' } } as const;
const slots = { id: 'trusted' };
const read: HttpAdmission = { operationId: get.id, method: 'GET', effect: 'read', pathTemplate: get.pathTemplate,
  resourceType: 'app', resourceSlots: slots, query: { page: '1' } };
function service(send?: typeof fetch) {
  return resolveConnection({ ...http, operations: [{ ...get, allowedQuery: [...get.allowedQuery] }, write] },
    { TOKEN: 'private-bearer' }, { fetch: send });
}
it('requires the exact operation and trusted resource slot, blocking substitutions and header smuggling', async () => {
  const { envelope } = service();
  expect(admitHttpRequest(envelope, read).url.href).toBe('https://svc.example/apps/trusted?page=1');
  expect(expandPathTemplate('/v1/{input.name}', {}, { input: { name: 'group/project' } })).toBe('/v1/group%2Fproject');
  expect(() => admitHttpRequest(envelope, { ...read, templateParams: { id: 'other' } })).toThrow('RESOURCE_SLOT_OVERRIDE');
  for (const change of [{ effect: 'write' as const }, { method: 'DELETE' }, { pathTemplate: '/api/v1/account/password' },
    { resourceType: 'admin' }, { query: { elevated: 'true' } }, { secretInjections: { x: 'key' } },
    ...['Authorization', 'Cookie', 'Host', 'Connection'].map(key => ({ headers: { [key]: 'bad' } }))])
    expect(() => admitHttpRequest(envelope, { ...read, ...change })).toThrow();
  for (const path of ['/a/%2e%2e', '/a/%252e', '//evil', '/{resource.id:rawSegment}', '/a/./b'])
    expect(() => expandPathTemplate(path, slots)).toThrow();
  for (const id of ['../x', 'a/b', '..', '', '%252e', null])
    expect(() => expandPathTemplate(get.pathTemplate, { id })).toThrow();
  const c = resolveConnection({ ...http, operations: [write] }, {});
  await expect(executeHttpExchange(c, { ...read, operationId: 'sync', method: 'POST', pathTemplate: '/sync',
    effect: 'write', query: {} })).rejects.toThrow('MISSING_WRITE_IDENTITY');
});

it('redacts secrets before tail truncation, strips credential fields and rejects pagination gaps', async () => {
  const c = service(async () => Response.json({ password: 's', value: 'private-bearer' }));
  expect((await executeHttpExchange(c, read)).data).toEqual({ value: '[redacted]' });
  c.fetch = async () => new Response('hello private-bearer');
  expect((await executeHttpExchange(c, { ...read, responseMode: 'tail' }, { limits: bounds.parse({ maxBytes: 10 }) })).data)
    .toBe('[redacted]');
  const paginate = { maxPages: 3, pageParam: 'page', perPageParam: 'size', perPage: 1, nextHeader: 'next' };
  c.fetch = async () => Response.json([1], { headers: { next: '3' } });
  await expect(executeHttpExchange(c, { ...read, paginate })).rejects.toThrow('PAGINATION_GAP');
  c.fetch = async url => String(url).includes('page=1') ? Response.json([1], { headers: { next: '2' } }) : Response.json([2]);
  expect((await executeHttpExchange(c, { ...read, paginate })).data).toEqual([1, 2]);
});

it('uses opaque expiring credentials exactly once and checks each binding', () => {
  const store = new EphemeralSecretStore();
  const spec = { issuerBinding: 'svc', consumerBinding: 'shell', operationId: 'who', targetId: 'app',
    purpose: 'ssh-auth' as const, ttlSeconds: 1 };
  const handle = store.issue(spec, { password: 'hidden' });
  expect(JSON.stringify(handle)).not.toContain('hidden');
  for (const change of [{ consumerBinding: 'foo' }, { targetId: 'foo' }, { operationId: 'foo' }, { purpose: 'http-auth' as const }])
    expect(() => store.consume(handle, { ...spec, ...change })).toThrow();
  expect(store.consume(handle, spec)).toEqual({ password: 'hidden' });
  expect(() => store.consume(handle, spec)).toThrow();
  const old = store.issue(spec, { token: 'hidden' });
  store.sweep(Date.now() + 2000);
  expect(() => store.consume(old, spec)).toThrow();
});

it('admits an extraction recipe for one read command and never returns the temporary password', async () => {
  const issue = { id: 'issue', method: 'POST', effect: 'credential-issue', pathTemplate: '/auth', resourceType: 'app',
    allowedSecretOutput: { passwordPaths: ['/value'], usernamePaths: ['/id'], usernamePrefix: 'u-', allowedConsumers: ['shell'] } } as const;
  const fetch = vi.fn(async () => Response.json({ value: 'temp-password', id: '423' }));
  const c = resolveConnection({ ...http, operations: [{ ...issue, allowedSecretOutput: { passwordPaths: ['/value'],
    usernamePaths: ['/id'], usernamePrefix: 'u-', allowedConsumers: ['shell'] } }] }, {}, { fetch });
  const sshRunner = vi.fn(async ({ username, password }: { username: string; password?: string }) =>
    ({ exitCode: 0, output: 'ok ' + username + ' ' + password }));
  const shell = resolveConnection({ carrier: 'ssh', host: 'shell.example', binding: 'shell', issuerBindings: ['svc'],
    operations: [{ id: 'inspect', effect: 'read', resourceType: 'app', allowedCommands: ['hostname'] }] }, {}, { sshRunner });
  for (const command of ['hostname; id', 'id', 'hostname | cat', 'hostname\nwhoami'])
    expect(() => admitSshRequest(shell.envelope, { operationId: 'inspect', effect: 'read', resourceType: 'app',
      command, issuerBinding: 'svc' })).toThrow();
  expect(() => renderCommandTemplate('show {{host}}', { host: 'a; b' })).toThrow();
  const secretOutput = { consumerBinding: 'shell', ttlSeconds: 60, password: { path: '/value' }, username: { path: '/id', prefix: 'u-' } };
  for (const change of [{ password: { path: '/other' } }, { password: { path: '/value', fallbackPaths: ['/other'] } },
    { ttlSeconds: 61 }, { consumerBinding: 'evil' }, { username: { path: '/id', prefix: 'other-' } }])
    expect(() => admitHttpRequest(c.envelope, { ...read, method: 'POST', operationId: 'issue', pathTemplate: '/auth',
      effect: 'credential-issue', query: {}, secretOutput: { ...secretOutput, ...change } })).toThrow();
  const m = parseAdapterManifest(JSON.stringify({ id: 'users', version: 1, binding: 'svc', effect: 'read', level: 'internal',
    carrier: 'pipeline', resourceType: 'app', pipeline: [
      { carrier: 'http', id: 'auth', operation: 'issue', method: 'POST', path: '/auth', effect: 'credential-issue', secretOutput },
      { carrier: 'ssh', binding: 'shell', authFromStep: 'auth', command: 'hostname', operation: 'inspect' },
    ] }), 'm.json');
  const observer = new AdapterObserver({ connections: new Map([['svc', c], ['shell', shell]]), secrets: new EphemeralSecretStore() });
  expect((await observer.read(m, undefined, slots, {}, 'public')).status).toBe('unauthorized');
  expect(fetch).not.toHaveBeenCalled();
  const result = await observer.read(m, undefined, slots, {}, 'internal');
  expect(result).toMatchObject({ status: 'ok', data: { exitCode: 0, output: 'ok [redacted] [redacted]' } });
  expect(sshRunner).toHaveBeenCalledWith(expect.objectContaining({ username: 'u-423', password: 'temp-password' }));
  expect(JSON.stringify(result)).not.toContain('temp-password');
});

it('builds identical archives from a pinned tree and bare mirror, refusing links and unsafe paths', () => {
  const repo = repository();
  const oid = repo.commit({ 'conf/site': 'saved', 'lib/util': 'shared' });
  const bare = join(scratch(), 'bare');
  repo.git('clone', '-q', '--bare', repo.repo, bare);
  writeFileSync(join(repo.repo, 'conf/site'), 'dirty');
  const a = buildPinnedGitArchiveFromRepo(repo.repo, oid);
  expect(buildPinnedGitArchiveFromRepo(bare, oid)).toEqual(a);
  expect(Buffer.from(extractZipArchive(a.bytes).get('conf/site')!).toString()).toBe('saved');
  symlinkSync('../README.md', join(repo.repo, 'conf/link'));
  const link = repo.commit({});
  expect(() => buildPinnedGitArchiveFromRepo(repo.repo, link)).toThrow('UNSAFE_GIT_ENTRY');
  expect(() => finalizeArchive(new Map([['../bad', Buffer.from('x')]]), oid)).toThrow();
  const entries = new Map([['root/conf/site', Buffer.from('saved')], ['root/lib/util', Buffer.from('shared')]]);
  const opts = { prefix: 'src', requireFiles: ['conf/site'], paths: ['conf'], generatedFiles: { 'index': 'generated' },
    copyTopLevelDirsToParentOf: { entryPath: 'conf/site', dirs: ['lib'] } };
  const zip = buildZipArchive(entries);
  const result = buildPinnedGitArchiveFromZip(zip, oid, opts);
  expect(result.paths).toEqual(['src/conf/lib/util', 'src/conf/site', 'src/index']);
  expect(buildPinnedGitArchiveFromZip(buildZipArchive(new Map([...entries].reverse())), oid, opts)).toEqual(result);
  expect(result.manifestDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(result.blobDigest).toBe(createHash('sha256').update(result.bytes).digest('hex'));
  expect(() => buildPinnedGitArchiveFromZip(zip, oid, { generatedFiles: { '../bad': 'x' } })).toThrow();
  expect(() => buildPinnedGitArchiveFromZip(zip, oid, { maxExpandedBytes: 1 })).toThrow();
});

const base = { id: 'sync', binding: 'svc', version: 1, effect: 'write', carrier: 'http', resourceType: 'app' } as const;
const status = { id: 'live', operation: 'inspect', path: get.pathTemplate };
const sync = { method: 'POST', path: '/sync' };
function options(m: OperationAdapterManifest, c = service(), resourceSlots: Record<string, unknown> = slots): AdapterTargetOptions {
  const spec: Policy = { ...policy, operation: m.id, action: { kind: 'adapter', adapterId: m.id, adapterDigest: digest(m),
    binding: m.binding, effect: m.effect === 'probe' ? 'probe' : 'write', carrier: m.carrier, resourceType: m.resourceType,
    resourceSlots, inputSchema: m.input, units: typeof m.units === 'number' ? m.units : 1 } };
  return { manifest: m, policy: spec, stateDir: scratch(), signingKey: randomUUID(),
    connections: new Map([['svc', c]]), resourceSlots, secrets: new EphemeralSecretStore() };
}
async function request(opts: AdapterTargetOptions, input: Record<string, unknown> = {}) {
  const target = createAdapterTarget(opts).forCandidate!(input);
  const live = await target.read();
  const { payload, units } = await target.plan!(input, live);
  const { operation, resourceScope, target: name } = opts.policy;
  const dispatch: Dispatch = { target: name, operation, resourceScope, payload, units,
    expectedVersion: live.version, baselineDigest: snapshot(live), authorizedAt: Date.now(), protectionEpoch: 0,
    effectId: digest([resourceScope, name, operation, live.version, digest(payload)]),
    expiresAt: new Date(Date.now() + 60000).toISOString(), fencingEpoch: 1 };
  return { target, dispatch };
}

it('checks the live revision and a separate fresh health sample after a declarative accepted write', async () => {
  const m = parseAdapterManifest(`
id: sync
version: 1
binding: svc
carrier: http
effect: write
resourceType: app
input: { revision: git-commit }
output: { revision: git-commit }
reads:
  - { id: live, operation: inspect, path: "/apps/{resource.id}" }
plan:
  version: { $read: live/version }
  state: { version: { $read: live/version } }
render:
  method: POST
  path: /sync
  ifMatchHeader: true
  json: { desired: { $input: revision } }
interpret:
  phasePath: /state
  map: { queued: accepted }
reconcile:
  reads:
    - { id: live, operation: inspect, path: "/apps/{resource.id}" }
  phasePath: /status/operationState/phase
  map: { running: pending, complete: applied }
  extract: { revision: /status/sync/revision }
  output: { revision: /status/sync/revision }
verify: { $eq: [ { $observed: revision }, { $input: revision } ] }
healthy:
  reads:
    - { id: live, operation: inspect, path: "/apps/{resource.id}" }
  extract: { ready: /status/healthy }
  verify: { $eq: [ { $observed: ready }, true ] }
`, 'sync.yml');
  let writes = 0, phase = 'running', age = 0;
  const opts = options(m, service(async (_url, init) => {
    if (init?.method === 'POST') {
      writes++;
      expect(new Headers(init.headers).get('if-match')).toBeNull();
      expect(JSON.parse(String(init.body))).toEqual({ desired: sha });
      return Response.json({ state: 'queued' }, { status: 202 });
    }
    return Response.json({ version: 'v1', timestamp: Date.now() - age,
      status: { healthy: true, operationState: { phase }, sync: { revision: sha } } });
  }));
  const { target, dispatch } = await request(opts, { revision: sha });
  await target.send(dispatch);
  expect(await target.lookup(dispatch.effectId)).toBeUndefined();
  phase = 'complete';
  const restored = createAdapterTarget(opts);
  expect(await restored.lookup(dispatch.effectId)).toMatchObject({ applied: 1, verifiedOutput: { revision: sha } });
  expect(await restored.healthy(dispatch.effectId, dispatch.authorizedAt)).toBe(true);
  age = 300000;
  expect(await restored.healthy(dispatch.effectId, dispatch.authorizedAt)).toBe(false);
  await restored.send(dispatch);
  expect(writes).toBe(1);
});

it('signs exact multipart bytes, restores task context and reports nine successful targets without resending', async () => {
  const repo = repository();
  const m = adapterManifest.parse({ ...base, id: 'batch', carrier: 'pipeline', units: { countResource: 'hosts' },
    module: 'batch.mjs', pipeline: [
      { carrier: 'http', id: 'upload', method: 'POST', operation: 'upload', path: '/upload',
        multipart: [{ name: 'file', filename: 'source.zip', contentType: 'application/zip',
          archive: { repoSlot: 'repo', commitSha: repo.sha } }] },
      { carrier: 'http', id: 'create', method: 'POST', operation: 'create', path: '/create',
        json: { file: { $step: 'upload/file' } } },
      { carrier: 'http', id: 'execute', method: 'POST', operation: 'execute', path: '/execute/{step.create.id}',
        saveTask: { idPath: '/taskId', fallbackIdPaths: ['/id'] } },
    ], interpret: { hook: 'interpret' },
    reconcile: { reads: [{ id: 'job', operation: 'job', path: '/tasks/{task.taskId}' }], hook: 'reconcile' } });
  const hosts = Array.from({ length: 10 }, (_, i) => 'host' + i);
  const writes: string[] = [];
  const operations = ['upload', 'create', 'execute'].map(id =>
    ({ ...write, id, pathTemplate: '/' + id + (id === 'execute' ? '/{step.create.id}' : '') }));
  const c = resolveConnection({ ...http, write: { kind: 'http-signature-hmac-sha256', keyIdEnv: 'KEY', secretEnv: 'SECRET',
    headers: ['(request-target)', 'digest', 'x-content-sha256'] }, operations: [...operations,
      { ...get, allowedQuery: [], id: 'job', pathTemplate: '/tasks/{task.taskId}' }] },
  { KEY: 'key1', SECRET: 'mac-key' }, { fetch: async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === 'GET') {
      expect(path).toBe('/tasks/42');
      return Response.json({ results: Object.fromEntries(hosts.map((h, i) => [h, i < 9 ? 'applied' : 'failed'])) });
    }
    writes.push(path);
    if (path === '/upload') {
      const headers = new Headers(init?.headers);
      const bytes = init?.body as Uint8Array;
      expect(headers.get('digest')).toBe('SHA-256=' + createHash('sha256').update(bytes).digest('base64'));
      expect(headers.get('x-content-sha256')).toBe(createHash('sha256').update(bytes).digest('hex'));
      const form = await new Response(init?.body, { headers }).formData();
      const zip = new Uint8Array(await (form.get('file') as File).arrayBuffer());
      expect(extractZipArchive(zip).has('README.md')).toBe(true);
      return Response.json({ file: 11 });
    }
    if (path === '/create') {
      expect(JSON.parse(String(init?.body))).toEqual({ file: 11 });
      return Response.json({ id: 'job3' });
    }
    return Response.json({ id: 42 }, { status: 202 });
  } });
  const opts = options(m, c, { repo: 'source', hosts });
  opts.repos = new Map([['source', repo.repo]]);
  opts.moduleSource = `
    export function interpret({response}) { return {state:response.id === 42 ? 'accepted' : 'unknown'} }
    export function reconcile({reads, task, steps}) {
      if (task.taskId !== '42' || steps.create.id !== 'job3') throw Error('bad task');
      const perTarget = reads.job.results;
      return {state:'applied', applied:Object.values(perTarget).filter(s => s === 'applied').length,
        detail:'PARTIAL_HOSTS', perTarget};
    }`;
  const { target, dispatch } = await request(opts);
  await target.send(dispatch);
  const restored = createAdapterTarget(opts);
  await restored.send(dispatch);
  expect(await restored.lookup(dispatch.effectId)).toMatchObject({ applied: 9, detail: 'PARTIAL_HOSTS',
    perTarget: { host9: 'failed', host0: 'applied' } });
  expect(writes).toEqual(['/upload', '/create', '/execute/job3']);
});

it('reconciles a dropped write after restart using only the read identity', async () => {
  const m = adapterManifest.parse({ ...base, render: sync, reconcile: { reads: [status], phasePath: '/state' } });
  let writes = 0;
  const opts = options(m, service(async (_, init) => {
    if (init?.method === 'GET') {
      expect(new Headers(init.headers).has('Authorization')).toBe(false);
      return Response.json({ state: 'applied' });
    }
    writes++;
    throw Error('dropped');
  }));
  const { target, dispatch } = await request(opts);
  await expect(target.send(dispatch)).rejects.toThrow('SEND_UNCERTAIN');
  const restored = createAdapterTarget(opts);
  await restored.send(dispatch);
  expect(await restored.lookup(dispatch.effectId)).toMatchObject({ result: 'applied', applied: 1 });
  expect(await restored.healthy(dispatch.effectId)).toBe(false);
  expect(writes).toBe(1);
});

it('fails closed on forbidden render hooks and explicit delegation refusal', async () => {
  const m = adapterManifest.parse({ ...base, render: { hook: 'render' }, plan: { delegateReady: false } });
  const send = vi.fn(async () => Response.json({}));
  const opts = options(m, service(send));
  opts.moduleSource = 'export const render = () => ({method:"DELETE", path:"/sync"})';
  const { target, dispatch } = await request(opts);
  await expect(target.send(dispatch)).rejects.toThrow('OPERATION_DENIED');
  expect(send).not.toHaveBeenCalled();
  const { ledger } = trialLedger();
  const e = new Executor(new Seals(scratch(), randomUUID()), ledger, { assertNotHeld: async () => 0 },
    [{ endpoint: target, policy: { ...opts.policy, delegatedAutoApprove: true }, origin: http.origin }], async () => 'gitlab:7');
  const change = await e.prepare(room, 'sync', {});
  await expect(e.authorizeByPolicy(change.id, 'policy')).rejects.toThrow('MERGE_BLOCKED');
});

const ref = { $fromStep: { stepOrdinal: 0, outputPath: '/mergeCommitSha', type: 'git-commit' } };
const fact = { $runtimeFact: { stepOrdinal: 1, field: 'dispatchedAt' } };
it('refuses noncausal references and missing, malformed, or incorrectly typed outputs', () => {
  for (const v of [ref, fact, { $unknown: true }]) expect(() => containsValueBindings(v, 0)).toThrow();
  for (const outputPath of ['/__proto__', '/x/constructor', '/~3', 'bad'])
    expect(() => containsValueBindings({ $fromStep: { ...ref.$fromStep, outputPath } }, 1)).toThrow();
  expect(() => resolveValueBindings(fact, new Map())).toThrow('MISSING_RUNTIME_FACT');
  for (const verifiedOutput of [{}, { mergeCommitSha: 'nonhex' }])
    expect(() => resolveValueBindings(ref, new Map([[0, { effectId: sha, verifiedOutput }]]))).toThrow();
});

function compositeFixture(advance = false) {
  const { ledger, grants } = trialLedger();
  const attempts = new Map<string, Attempt>(), receipts = new Map<string, Receipt>();
  ledger.getAttempt = async id => attempts.get(id);
  ledger.activeAttempt = async id => [...attempts.values()].find(a => a.effectId === id);
  ledger.latestReceipt = async id => receipts.get(id);
  ledger.reserveAndAcquireEpoch = vi.fn(async () => 42);
  ledger.prepareAttempt = async a => {
    if (attempts.has(a.attemptId)) throw Error('DUPLICATE_ATTEMPT');
    attempts.set(a.attemptId, { ...a, totalCount: 1, state: 'PREPARED', appliedCount: 0 });
  };
  ledger.markMayHaveApplied = async id => {
    const a = attempts.get(id)!;
    if (a.state !== 'PREPARED') throw Error('REPLAY');
    a.state = 'MAY_HAVE_APPLIED';
    a.dispatchedAt = new Date().toISOString();
  };
  ledger.settleAttempt = async ({ verifiedOutput, ...s }) => {
    const a = attempts.get(s.attemptId)!;
    const receipt = { ...a, ...s, seq: receipts.size + 1, signature: digest(s), changeDigest: grants[0].changeDigest,
      authorizedTargetsDigest: grants[0].authorizedTargetsDigest };
    receipts.set(a.attemptId, receipt);
    Object.assign(a, { state: s.outcome, verifiedOutput, outputDigest: s.outputDigest });
    if (a.stepOrdinal === 0 && !advance) throw Error('LOST_SETTLEMENT_REPLY');
    return receipt;
  };
  const sent: Dispatch[] = [], writes: unknown[] = [];
  let version = 'v1', baselineReads = 0;
  const first = adapterManifest.parse({ ...base, id: 'first', render: { ...sync, operation: 'sync' },
    output: { mergeCommitSha: 'git-commit' }, interpret: { hook: 'interpret' } });
  const second = adapterManifest.parse({ ...base, id: 'second', input: { revision: 'git-commit' },
    reads: [status], plan: { version: { $read: 'live/version' } },
    render: { ...sync, operation: 'sync', json: { revision: { $input: 'revision' } } },
    reconcile: { reads: [status], phasePath: '/phase' } });
  const third = adapterManifest.parse({ ...base, id: 'third', input: { revision: 'git-commit', since: 'string' },
    render: { ...sync, operation: 'sync', json: { revision: { $input: 'revision' }, since: { $input: 'since' } } },
    interpret: { phasePath: '/state' } });
  const opts = [first, second, third].map((m, i) => {
    const opts = options(m, service(async (_, init) => {
      if (init?.method === 'GET') {
        if (version === 'v1') baselineReads++;
        return Response.json({ version, phase: 'applied' });
      }
      writes.push(init?.body ? JSON.parse(String(init.body)) : {});
      if (i === 1) { version = 'v2'; throw Error('LOST_WRITE_REPLY'); }
      return Response.json({ state: 'applied' });
    }));
    opts.policy = { ...opts.policy, target: m.id, resourceScope: m.id };
    if (!i) opts.moduleSource = 'export const interpret = () => (' + JSON.stringify({ state: 'applied',
      output: { mergeCommitSha: sha }, ...(advance && { detail: 'CONCURRENT_TARGET_ADVANCE:' + sha }) }) + ')';
    return opts;
  });
  const dir = scratch(), key = randomUUID();
  function restart() {
    const regs: Registration[] = opts.map(opt => {
      function wrap(endpoint: Target): Target {
        return { ...endpoint, forCandidate: v => wrap(endpoint.forCandidate!(v)),
          async send(r) { sent.push(r); await endpoint.send(r); } };
      }
      return { origin: http.origin, policy: opt.policy, endpoint: wrap(createAdapterTarget(opt)) };
    });
    return new Executor(new Seals(dir, key), ledger, { assertNotHeld: async () => 0 }, regs,
      authorityFromVerifier({ async verify({ challengeDigest, source, assurance, audienceId }) {
        return { challengeDigest, approved: source === 'note', approverId: 'gitlab:7', assurance, audienceId };
      } }, { assurance: 'strong', audienceId: 'one' }));
  }
  return { restart, sent, writes, attempts, receipts, grants, baselineReads: () => baselineReads,
    dir, seals: new Seals(dir, key), steps: [{ operation: 'first', candidate: {} }, { operation: 'second', candidate: { revision: ref } },
      { operation: 'third', candidate: { revision: ref, since: fact } }] };
}

it('keeps the original grant and sealed causal request through two restarts without replaying either write', async () => {
  const f = compositeFixture(), e = f.restart();
  const c = await e.prepareComposite(room, { steps: f.steps });
  expect(f.baselineReads()).toBe(0);
  e.bind(c.id, room, 'one', 1);
  expect((await e.advance(c.id)).execution).toBe('waiting');
  await expect(e.authorize(c.id, 'forged')).rejects.toThrow('UNVERIFIED_APPROVAL');
  const grant = await e.authorize(c.id, 'note');
  expect((await e.commit(c.id, grant)).execution).toBe('unknown');
  const id = c.id + ':step:';
  expect(f.attempts.get(id + 0)).toMatchObject({ state: 'CONFIRMED', verifiedOutput: { mergeCommitSha: sha } });
  expect(f.writes).toEqual([{}]);
  expect((await f.restart().advance(c.id)).execution).toBe('unknown');
  const second = f.attempts.get(id + 1)!;
  expect(second.state).toBe('MAY_HAVE_APPLIED');
  expect(f.writes).toEqual([{}, { revision: sha }]);
  expect(f.sent[1].lateBound).toEqual({ templateEffectId: c.steps![1].effectId, templateVersion: 'late-bound:1',
    templatePayloadDigest: c.steps![1].payloadDigest, priorOutputDigests: { '0': f.receipts.get(id + 0)!.outputDigest } });
  expect(f.seals.get(second.effectId + '.resolved')).toMatchObject({ expectedVersion: 'v1', payload: f.sent[1].payload });
  expect(f.grants[0].steps![1]).toMatchObject({ effectId: second.effectId, targetDigest: second.targetDigest });
  expect((await f.restart().advance(c.id)).execution).toBe('confirmed');
  expect((await f.restart().status(c.id)).execution).toBe('confirmed');
  expect((await f.restart().commit(c.id, grant)).execution).toBe('confirmed');
  expect(f.writes).toEqual([{}, { revision: sha }, { revision: sha, since: second.dispatchedAt }]);
  expect(f.sent.map(r => r.operation)).toEqual(['first', 'second', 'third']);
  expect(f.receipts.get(id + 1)?.evidenceDigest).toBe(digest({ effectId: second.effectId,
    requestDigest: digest(f.sent[1]), applied: 1, result: 'applied' }));
});

it('halts before resolving the next request on concurrent target advance', async () => {
  const f = compositeFixture(true), e = f.restart();
  const c = await e.prepareComposite(room, { steps: f.steps });
  e.bind(c.id, room, 'one', 1);
  const grant = await e.authorize(c.id, 'note');
  for (const r of [await e.commit(c.id, grant), await f.restart().advance(c.id)])
    expect(r).toMatchObject({ execution: 'partial', receipt: { evidenceSummary: 'CONCURRENT_TARGET_ADVANCE:' + sha } });
  expect(f.writes).toHaveLength(1);
  expect(f.baselineReads()).toBe(0);
});

it('requires approval to attest the exact challenge, identity assurance and audience', async () => {
  const f = compositeFixture(), e = f.restart();
  const c = await e.prepareComposite(room, { steps: f.steps });
  const thread = { id: 'one', root: 5, boundAt: Date.now() };
  for (const change of [{ audienceId: 'wrong' }, { assurance: 'weak' }, { challengeDigest: 'other' }, { approved: false }]) {
    const authority = authorityFromVerifier({ async verify({ challengeDigest }) {
      return { challengeDigest, approved: true, approverId: 'uid:42', assurance: 'strong', audienceId: 'room', ...change };
    } }, { assurance: 'strong', audienceId: 'room' });
    await expect(authority(c, thread, 'note')).rejects.toThrow('UNVERIFIED_APPROVAL');
  }
});

it('runs shared stages once, binds separate resource tasks, and resumes both probes after restart', async () => {
  const m = adapterManifest.parse({ ...base, carrier: 'pipeline', units: { countResource: 'hosts' },
    pipeline: [
      { carrier: 'http', id: 'setup', method: 'POST', operation: 'setup', path: '/setup' },
      { carrier: 'http', id: 'run', method: 'POST', operation: 'run', path: '/hosts/{resource.hosts_item}',
        forEachResource: 'hosts', json: { job: { $step: 'setup/id' } }, saveTask: { idPath: '/id' } },
    ], reconcile: { reads: [{ id: 'status', operation: 'status', path: '/tasks/{task.taskId}' }], phasePath: '/state' } });
  const writes: string[] = [];
  const c = resolveConnection({ ...http, operations: [
    { ...write, id: 'setup', pathTemplate: '/setup' }, { ...write, id: 'run', pathTemplate: '/hosts/{resource.hosts_item}' },
    { ...get, allowedQuery: [], id: 'status', pathTemplate: '/tasks/{task.taskId}' },
  ] }, { TOKEN: 'bearer-key' }, { fetch: async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === 'GET') return Response.json({ state: ['/tasks/a', '/tasks/b'].includes(path) ? 'applied' : 'unknown' });
    writes.push(path);
    if (path === '/setup') return Response.json({ id: 37 });
    expect(JSON.parse(String(init?.body))).toEqual({ job: 37 });
    return Response.json({ id: path.split('/').at(-1) }, { status: 202 });
  } });
  const opts = options(m, c, { hosts: ['a', 'b'] });
  const { target, dispatch } = await request(opts);
  await target.send(dispatch);
  const restored = createAdapterTarget(opts);
  await restored.send(dispatch);
  expect(await restored.lookup(dispatch.effectId)).toMatchObject({ applied: 2, perTarget: { a: 'applied', b: 'applied' } });
  expect(writes).toEqual(['/setup', '/hosts/a', '/hosts/b']);
});

it('keeps uncertain writes separate from definitive denials and injects only configured secrets', async () => {
  let status = 403;
  const c = resolveConnection({ ...http, secrets: { note: 'NOTE' }, operations: [
    { ...write, allowedSecretInjections: ['/nested/proof'] },
  ] }, { NOTE: 'note-key', TOKEN: 'bearer-key' }, { fetch: async (_, init) => {
    expect(JSON.parse(String(init?.body))).toEqual({ nested: { proof: 'note-key' } });
    return Response.json({ error: 'note-key' }, { status });
  } });
  const req = { ...read, effect: 'write' as const, operationId: 'sync', method: 'POST', pathTemplate: '/sync',
    query: {}, json: { nested: {} }, secretInjections: { '/nested/proof': 'note' } };
  expect(await executeHttpExchange(c, req)).toMatchObject({ definitive: true, ok: false, data: { error: '[redacted]' } });
  for (status of [408, 409, 425, 429, 500, 503]) await expect(executeHttpExchange(c, req)).rejects.toThrow('SEND_UNCERTAIN');
  const m = adapterManifest.parse({ ...base, render: sync });
  const opts = options(m, service(async () => new Response(null, { status: 412 })));
  const { target, dispatch } = await request(opts);
  await target.send(dispatch);
  expect(await target.lookup(dispatch.effectId)).toMatchObject({ applied: 0, result: 'stale' });
});

it('requires a fresh independent sample for probe delivery and separates watch histories', async () => {
  let time = Date.now() + 10;
  const m = adapterManifest.parse({ ...base, level: 'internal', effect: 'probe', reads: [status],
    freshness: { sampleTimePath: '/sample', maxStalenessSeconds: 30 },
    verify: { $eq: [{ $observed: 'ready' }, true] } });
  const opts = options(m, service(async () => Response.json({ sample: time, ready: true })));
  const observer = new AdapterObserver(opts);
  expect((await observer.evaluateWatch(m, undefined, slots, {}, 'internal')).terminal).toBe(true);
  const { target, dispatch } = await request(opts);
  await target.send(dispatch);
  time = Date.now();
  expect(await target.lookup(dispatch.effectId)).toMatchObject({ applied: 1 });
  expect(await target.healthy(dispatch.effectId, dispatch.authorizedAt)).toBe(true);
  time -= 60000;
  expect((await observer.read(m, undefined, slots, {}, 'internal')).status).toBe('conflicting_evidence');
  expect(await observer.read(m, undefined, { id: 'new' }, {}, 'internal')).toMatchObject({ status: 'ok', stale: true, maxStalenessSeconds: 30 });
  expect(await target.healthy(dispatch.effectId, dispatch.authorizedAt)).toBe(false);
});

it('blocks causal resolution when the persisted output disagrees with its signed digest', async () => {
  const f = compositeFixture(), e = f.restart();
  const c = await e.prepareComposite(room, { steps: f.steps });
  e.bind(c.id, room, 'one', 1);
  await e.commit(c.id, await e.authorize(c.id, 'note'));
  f.attempts.get(c.id + ':step:0')!.verifiedOutput = { mergeCommitSha: 'b'.repeat(40) };
  expect((await f.restart().advance(c.id)).execution).toBe('unknown');
  expect(f.sent).toHaveLength(1);
  expect(f.baselineReads()).toBe(0);
});

it('never recreates a missing resolved seal after a possible send', async () => {
  const f = compositeFixture(), e = f.restart();
  const c = await e.prepareComposite(room, { steps: f.steps });
  e.bind(c.id, room, 'one', 1);
  await e.commit(c.id, await e.authorize(c.id, 'note'));
  await f.restart().advance(c.id);
  const key = c.steps![1].effectId + '.resolved';
  renameSync(join(f.dir, key), join(f.dir, 'unavailable'));
  expect((await f.restart().advance(c.id)).execution).toBe('unknown');
  expect(f.seals.has(key)).toBe(false);
  expect(f.sent).toHaveLength(2);
});

it('round-trips stored and deflated entries with limits, root stripping, traversal and checksum checks', () => {
  const zip = buildZipArchive(new Map([['git-sha/site.yml', Buffer.from('- hosts: all')],
  ['git-sha/roles/site/vars.yml', Buffer.alloc(5000, 65)]]));
  const unpacked = extractZipArchive(zip, 5012, true);
  expect([...unpacked.keys()]).toEqual(['site.yml', 'roles/site/vars.yml']);
  expect(Buffer.from(unpacked.get('roles/site/vars.yml')!)).toEqual(Buffer.alloc(5000, 65));
  expect(() => extractZipArchive(zip, 4096)).toThrow('ZIP_EXPANSION_LIMIT');
  for (const path of ['../escape', 'dir/../../a', '/etc/file', 'C:/file', 'dir\\a', 'dir\0x'])
    expect(() => buildZipArchive(new Map([[path, Buffer.alloc(1)]]))).toThrow();
  const unsafe = Buffer.from(zip);
  for (let i = unsafe.indexOf('git-sha'); i >= 0; i = unsafe.indexOf('git-sha')) unsafe.write('../path', i);
  expect(() => extractZipArchive(unsafe)).toThrow();
  const broken = Buffer.from(zip);
  broken[broken.indexOf('- hosts')] ^= 1;
  expect(() => extractZipArchive(broken)).toThrow();
});

it('chooses conditional expressions lazily and compares absent inputs without serialization', () => {
  const missing = { $input: 'unset' };
  expect(evaluateExpr({ $if: [{ $eq: [missing, missing] }, { $lower: 'READY' }, { $invalid: 1 }] }, {})).toBe('ready');
  expect(evaluateExpr({ $ne: [null, missing] }, {})).toBe(true);
  expect(evaluateExpr({ $if: [false, 3, 4] }, {})).toBe(4);
  expect(() => evaluateExpr({ $if: [1] }, {})).toThrow('INVALID_EXPRESSION');
});

it('isolates read and write credentials, keeping public usernames and signing key IDs intact', async () => {
  const env = { USER: 'ops', PASS: 'read-secret', KEY: 'test-key', SECRET: 'write-secret' };
  const c = resolveConnection({ ...http, level: 'internal', read: { kind: 'basic', usernameEnv: 'USER', passwordEnv: 'PASS' },
    write: { kind: 'http-signature-hmac-sha256', keyIdEnv: 'KEY', secretEnv: 'SECRET' },
    operations: [{ ...get, allowedQuery: ['page'] }] }, env, { fetch: async () => Response.json({ name: 'ops', id: 'test-key',
      pass: env.PASS, proof: env.SECRET }) });
  expect(c.allSecrets).toEqual([env.PASS, env.SECRET]);
  expect((await executeHttpExchange(c, read)).data).toEqual({ name: 'ops', id: 'test-key', pass: '[redacted]', proof: '[redacted]' });
  expect(() => resolveConnection(c.envelope, { ...env, SECRET: env.PASS })).toThrow('CREDENTIAL_REUSE');
  const denied = resolveConnection({ ...http, operations: [{ ...get, allowedQuery: ['page'], credentialClass: 'write' }] },
    { TOKEN: 'write-secret' }, { fetch: vi.fn() });
  await expect(executeHttpExchange(denied, read)).rejects.toThrow('OPERATION_DENIED');
  expect(denied.fetch).not.toHaveBeenCalled();
});

it('streams a trace larger than eight MiB and scrubs credentials across chunk and tail boundaries', async () => {
  const c = service(async () => new Response(new ReadableStream({
    start(controller) {
      const part = Buffer.alloc(64 << 10, 120);
      for (let i = 0; i < 140; i++) controller.enqueue(part);
      controller.enqueue(Buffer.from('private-be'));
      controller.enqueue(Buffer.from('arer\nok'));
      controller.close();
    },
  })));
  const result = await executeHttpExchange(c, { ...read, responseMode: 'tail' }, { limits: bounds.parse({ maxBytes: 13 }) });
  expect(result).toMatchObject({ data: '[redacted]\nok', truncated: true });
});

it('bounds returned observations after optional parameters, private transforms and large JSON reads', async () => {
  const fetch = vi.fn(async (_url: string | URL | Request) => Response.json({ body: 'v'.repeat(102400), token: 'count' }));
  const m = adapterManifest.parse({ ...base, effect: 'read', level: 'internal', input: { page: { type: 'integer', required: false } },
    reads: [{ ...status, stripSecretFields: false, query: { page: { $input: 'page' } } }] });
  const opts = options(m, service(fetch));
  const observer = new AdapterObserver({ ...opts, limits: bounds.parse({ maxBytes: 32 }) });
  const result = await observer.read(m, undefined, slots, {}, 'internal');
  expect(fetch.mock.calls[0][0]).toBe('https://svc.example/apps/trusted');
  expect(result).toMatchObject({ status: 'ok', truncated: true });
  expect(result.data).toBeUndefined();
  const transform = { hook: 'size' };
  const code = 'export const size = ({data}) => ({count: data.token, token: data.token})';
  expect((await observer.read({ ...m, transform, reads: [{ ...m.reads![0], stripSecretFields: false }] },
    code, slots, { page: 2 }, 'internal')).data).toEqual({ count: 'count' });
  expect(fetch.mock.calls[1][0]).toBe('https://svc.example/apps/trusted?page=2');
  const string = new AdapterObserver({ ...options(m, service(async () => Response.json('v'.repeat(100000)))),
    limits: bounds.parse({ maxBytes: 8 }) });
  expect(await string.read(m, undefined, slots, {}, 'internal')).toMatchObject({ truncated: true, data: 'vvvvvvvv' });
  for (const invalid of [null, {}, []]) {
    const bad = adapterManifest.parse({ ...m, reads: [{ ...status, query: { page: invalid } }] });
    expect((await observer.read(bad, undefined, slots, {}, 'internal')).status).toBe('unavailable');
  }
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('admits cross-binding reads and a multipart archive only when pinned by the exact query SHA', async () => {
  const zip = buildZipArchive(new Map([['root/a', Buffer.from('contents')]]));
  const repository = resolveConnection({ ...http, binding: 'repo', operations: [
    { id: 'commit', method: 'GET', effect: 'read', resourceType: 'repository', pathTemplate: '/repos/{resource.repo}/head' },
    { id: 'archive', method: 'GET', effect: 'read', resourceType: 'repository',
      pathTemplate: '/repos/{resource.repo}/archive.zip', allowedQuery: ['sha'] },
  ] }, {}, { fetch: async (url, init) => {
    expect(init?.redirect).toBe('error');
    if (String(url).endsWith('/head')) return Response.json({ sha });
    expect(String(url)).toBe('https://svc.example/repos/17/archive.zip?sha=' + sha);
    return new Response(Uint8Array.from(zip));
  } });
  const sent = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const form = await new Response(init?.body, { headers: init?.headers }).formData();
    expect(extractZipArchive(new Uint8Array(await (form.get('file') as File).arrayBuffer())).has('a')).toBe(true);
    return Response.json({ state: 'applied' });
  });
  for (const query of [{ sha: { $input: 'commitSha' } }, { sha: '{input.commitSha}' }, { sha: 'b'.repeat(40) }]) {
    const m = adapterManifest.parse({ ...base, input: { commitSha: 'git-commit' },
      reads: [{ id: 'commit', resourceType: 'repository', binding: 'repo', operation: 'commit', path: '/repos/{resource.repo}/head' }],
      render: { ...sync, multipart: [{ name: 'file', filename: 'repo.zip', contentType: 'application/zip', archive: {
        binding: 'repo', resourceType: 'repository', operation: 'archive', path: '/repos/{resource.repo}/archive.zip',
        query, commitSha: { $input: 'commitSha' } } }] }, interpret: { phasePath: '/state' } });
    const opts = options(m, service(sent), { repo: 17 });
    opts.connections = new Map([...opts.connections, ['repo', repository]]);
    const { target, dispatch } = await request(opts, { commitSha: sha });
    if (query.sha === 'b'.repeat(40)) await expect(target.send(dispatch)).rejects.toThrow('UNPINNED_ARCHIVE');
    else {
      await target.send(dispatch);
      expect(await target.lookup(dispatch.effectId)).toMatchObject({ applied: 1 });
    }
  }
  expect(sent).toHaveBeenCalledTimes(2);
});

it('uses the designated write identity to issue one credential, persists only the SSH exit code and refuses failed reads', async () => {
  const issuer = resolveConnection({ ...http, operations: [{ id: 'issue', resourceType: 'issuer', method: 'POST',
    pathTemplate: '/auth', effect: 'credential-issue', credentialClass: 'write',
    allowedSecretOutput: { usernamePaths: ['/name'], passwordPaths: ['/value'], allowedConsumers: ['shell'] } }] },
  { TOKEN: 'only-writer' }, { fetch: async (_, init) => {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer only-writer');
    return Response.json({ name: 'user', value: 'short-lived' });
  } });
  for (const effect of ['write', 'read'] as const) {
    const ssh = resolveConnection({ binding: 'shell', carrier: 'ssh', host: 'example.org', issuerBindings: ['svc'],
      level: 'confidential', operations: [{ id: 'run', effect, resourceType: 'node', allowedCommands: ['hostname'] }] },
    {}, { sshRunner: async () => ({ exitCode: 1, output: 'short-lived' }) });
    const m = adapterManifest.parse({ ...base, effect, carrier: 'pipeline', pipeline: [
      { id: 'get', carrier: 'http', operation: 'issue', resourceType: 'issuer', method: 'POST', path: '/auth',
        effect: 'credential-issue', secretOutput: { consumerBinding: 'shell', username: { path: '/name' }, password: { path: '/value' } } },
      { id: 'run', carrier: 'ssh', binding: 'shell', operation: 'run', resourceType: 'node', authFromStep: 'get',
        command: 'hostname', saveTask: true },
    ] });
    const session = new ExchangeSession({ connections: new Map([['svc', issuer], ['shell', ssh]]),
      secrets: new EphemeralSecretStore() }, m, {}, {});
    const save = vi.fn();
    const response = await session.run(m.pipeline!, 'one', async () => undefined, save);
    expect(response?.ok).toBe(effect === 'write');
    expect(save).toHaveBeenCalledExactlyOnceWith('ssh:one', { run: { exitCode: 1 } });
    expect(JSON.stringify(response)).not.toContain('short-lived');
  }
});

it.each(['rejected', 'stale', 'accepted', 'applied'])('settles %s independently of a success-only predicate', async state => {
  const m = adapterManifest.parse({ ...base, render: sync, reconcile: { reads: [status], phasePath: '/state' },
    verify: { $eq: [{ $observed: 'ready' }, true] } });
  let ready = state === 'accepted';
  const opts = options(m, service(async () => Response.json({ state, ready })));
  const { target, dispatch } = await request(opts);
  await target.send(dispatch);
  const proof = () => target.lookup(dispatch.effectId);
  if (state === 'rejected' || state === 'stale') expect(await proof()).toMatchObject({ applied: 0, result: state });
  else expect(await proof()).toBeUndefined();
  if (state === 'applied') {
    ready = true;
    expect(await proof()).toMatchObject({ applied: 1 });
  }
});

it.each([false, true])('checks alias opt-in, cardinality and applied counts with aliases=%s', async perTargetAliases => {
  const m = adapterManifest.parse({ ...base, render: sync, units: { countResource: 'ids' }, perTargetAliases,
    reconcile: { reads: [status], hook: 'result' } });
  let result = { state: 'applied', applied: 1, perTarget: { a: 'applied', b: 'failed' } as Record<string, string> };
  const opts = options(m, service(async () => Response.json(result)), { ...slots, ids: ['1', '2'] });
  opts.moduleSource = 'export const result = ({response}) => response';
  const { target, dispatch } = await request(opts);
  await target.send(dispatch);
  const lookup = () => target.lookup(dispatch.effectId);
  if (perTargetAliases) expect(await lookup()).toMatchObject({ applied: 1, perTarget: result.perTarget });
  else await expect(lookup()).rejects.toThrow('INVALID_PROOF');
  result = { ...result, applied: 2 };
  await expect(lookup()).rejects.toThrow('INVALID_PROOF');
  result = { ...result, applied: 1, perTarget: { a: 'applied' } };
  await expect(lookup()).rejects.toThrow('INVALID_PROOF');
});

it('executes pinned-cli subprocesses without a shell, injects only declared env secrets, and runs baseline/apply/verify', async () => {
  const dir = scratch();
  const stateFile = join(dir, 'state.json');
  writeFileSync(stateFile, JSON.stringify({ version: 'v1', phase: 'ready', tag: 'old' }));
  const bin = join(dir, 'tool.mjs');
  writeFileSync(bin, `#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const cmd = args[0];
if (cmd === 'status') {
  const st = JSON.parse(readFileSync(args[1], 'utf8'));
  console.log(JSON.stringify({ ...st, echo: process.env.CLI_SECRET ?? '', leakedHost: process.env.HOST_ONLY ?? '' }));
} else if (cmd === 'apply') {
  if (process.env.CLI_SECRET !== 'cli-secret-val') { console.error('bad auth ' + (process.env.CLI_SECRET ?? '')); process.exit(2); }
  const next = { version: 'v2', phase: 'ready', tag: args[2], raw: args[2] };
  writeFileSync(args[1], JSON.stringify(next));
  console.log(JSON.stringify({ phase: 'applied', tag: args[2], secret: process.env.CLI_SECRET }));
} else if (cmd === 'tail') {
  process.stdout.write('x'.repeat(200) + 'cli-secret-val' + '\\ndone');
} else if (cmd === 'sleep') {
  setTimeout(() => console.log('late'), 5000);
} else {
  console.error('unknown ' + cmd + ' ' + (process.env.CLI_SECRET ?? ''));
  process.exit(1);
}
`, { mode: 0o755 });
  chmodSync(bin, 0o755);

  const cliConn = resolveConnection({
    carrier: 'pinned-cli',
    binding: 'tool',
    binary: bin,
    allowedSubcommands: ['status', 'apply', 'tail', 'sleep'],
    allowedArgs: ['status', 'apply', 'tail', 'sleep', '{resource.stateFile}'],
    envSecrets: { token: 'TOOL_SECRET' },
    staticEnv: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
    defaultTimeoutMs: 5000,
    maxOutputBytes: 2 * 1024 * 1024,
    operations: [
      { id: 'status', resourceType: 'svc', effect: 'read', argsTemplate: ['status', '{resource.stateFile}'], envInjections: { CLI_SECRET: 'token' } },
      { id: 'apply', resourceType: 'svc', effect: 'write', argsTemplate: ['apply', '{resource.stateFile}', '{input.tag}'], envInjections: { CLI_SECRET: 'token' } },
      { id: 'tail', resourceType: 'svc', effect: 'read', argsTemplate: ['tail'], envInjections: { CLI_SECRET: 'token' } },
      { id: 'sleep', resourceType: 'svc', effect: 'read', argsTemplate: ['sleep'] },
    ],
  }, { TOOL_SECRET: 'cli-secret-val', HOST_ONLY: 'must-not-leak' });

  const envBackup = process.env.HOST_ONLY;
  process.env.HOST_ONLY = 'must-not-leak';
  try {
    expect(() => admitCliRequest(cliConn.envelope, {
      operationId: 'apply', effect: 'write', resourceType: 'svc',
      resourceSlots: { stateFile }, args: ['apply', stateFile, '--evil'],
    })).toThrow('ARG_DENIED');
    expect(() => admitCliRequest(cliConn.envelope, {
      operationId: 'apply', effect: 'write', resourceType: 'svc',
      resourceSlots: { stateFile }, templateParams: { stateFile: '/etc/passwd' },
      args: ['apply', stateFile, 'v2'],
    })).toThrow('RESOURCE_SLOT_OVERRIDE');

    const statusRes = await executePinnedCli(cliConn, {
      operationId: 'status', effect: 'read', resourceType: 'svc',
      resourceSlots: { stateFile }, args: ['status', stateFile],
    });
    expect(statusRes.ok).toBe(true);
    expect(statusRes.data).toMatchObject({ version: 'v1', echo: '[redacted]', leakedHost: '' });
    expect(JSON.stringify(statusRes)).not.toContain('cli-secret-val');
    expect(JSON.stringify(statusRes)).not.toContain('must-not-leak');

    const tailRes = await executePinnedCli(cliConn, {
      operationId: 'tail', effect: 'read', resourceType: 'svc',
      resourceSlots: { stateFile }, args: ['tail'], responseMode: 'tail', maxOutputBytes: 18,
    });
    expect(tailRes.truncated).toBe(true);
    expect(tailRes.stdout).not.toContain('cli-secret-val');
    expect(tailRes.stdout).toContain('done');

    await expect(executePinnedCli(cliConn, {
      operationId: 'sleep', effect: 'read', resourceType: 'svc',
      resourceSlots: { stateFile }, args: ['sleep'], timeoutMs: 100,
    })).rejects.toThrow('CLI_TIMEOUT');

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 60);
    await expect(executePinnedCli(cliConn, {
      operationId: 'sleep', effect: 'read', resourceType: 'svc',
      resourceSlots: { stateFile }, args: ['sleep'], timeoutMs: 5000, signal: ac.signal,
    })).rejects.toThrow('CLI_TIMEOUT');

    const m = parseAdapterManifest(`
id: cli-apply
version: 1
binding: tool
carrier: pinned-cli
effect: write
resourceType: svc
input: { tag: string }
output: { tag: string }
reads:
  - id: live
    carrier: pinned-cli
    operation: status
    args: [status, "{resource.stateFile}"]
plan:
  version: { $read: live/version }
  state: { version: { $read: live/version } }
render:
  carrier: pinned-cli
  binding: tool
  operation: apply
  args: [apply, "{resource.stateFile}", "{input.tag}"]
interpret:
  phasePath: /phase
  output: { tag: /tag }
reconcile:
  reads:
    - id: live
      carrier: pinned-cli
      operation: status
      args: [status, "{resource.stateFile}"]
  phasePath: /phase
  map: { ready: applied }
  extract: { tag: /tag }
  output: { tag: /tag }
verify: { $eq: [ { $observed: tag }, { $input: tag } ] }
`, 'cli.yml');
    const opts = options(m, cliConn, { stateFile });
    opts.connections = new Map([['tool', cliConn]]);
    const payloadTag = '$(echo PWNED); v2';
    const { target, dispatch } = await request(opts, { tag: payloadTag });
    await target.send(dispatch);
    expect(await target.lookup(dispatch.effectId)).toMatchObject({ applied: 1, result: 'applied', verifiedOutput: { tag: payloadTag } });
    expect(JSON.parse(readFileSync(stateFile, 'utf8')).raw).toBe(payloadTag);
  } finally {
    if (envBackup === undefined) delete process.env.HOST_ONLY;
    else process.env.HOST_ONLY = envBackup;
  }
});

it('exchanges and caches OAuth2 client-credentials tokens and redacts them from responses', async () => {
  clearOAuth2TokenCache();
  let tokenCalls = 0;
  let apiCalls = 0;
  const conn = resolveConnection({
    carrier: 'http',
    binding: 'oauth',
    origin: 'https://api.example',
    read: {
      kind: 'oauth2-client-credentials',
      tokenUrl: 'https://auth.example/oauth/token',
      clientIdEnv: 'OAUTH_CID',
      clientSecretEnv: 'OAUTH_CSEC',
      scope: 'read:all',
    },
    operations: [{ id: 'info', resourceType: 'app', effect: 'read', method: 'GET', pathTemplate: '/info' }],
  }, { OAUTH_CID: 'client-1', OAUTH_CSEC: 'super-secret-cs' }, {
    fetch: async (url, init) => {
      if (String(url) === 'https://auth.example/oauth/token') {
        tokenCalls++;
        expect(init?.method).toBe('POST');
        const body = String(init?.body);
        expect(body).toContain('grant_type=client_credentials');
        expect(body).toContain('client_id=client-1');
        expect(body).toContain('scope=read%3Aall');
        return Response.json({ access_token: 'ephem-oauth-tok-' + tokenCalls, expires_in: 120 });
      }
      apiCalls++;
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ephem-oauth-tok-1');
      return Response.json({ ok: true, echo: 'ephem-oauth-tok-1' });
    },
  });
  const req: HttpAdmission = {
    operationId: 'info', effect: 'read', method: 'GET', pathTemplate: '/info', resourceType: 'app', resourceSlots: {},
  };
  const first = await executeHttpExchange(conn, req);
  const second = await executeHttpExchange(conn, req);
  expect(tokenCalls).toBe(1);
  expect(apiCalls).toBe(2);
  expect(first.data).toEqual({ ok: true, echo: '[redacted]' });
  expect(second.data).toEqual({ ok: true, echo: '[redacted]' });
  expect(conn.allSecrets).toContain('ephem-oauth-tok-1');
  clearOAuth2TokenCache();
});

it('performs real mutual TLS via node:https when mtls auth is configured without a fetch override', async () => {
  const dir = scratch();
  const runSsl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
  runSsl('genrsa', '-out', 'ca.key', '2048');
  runSsl('req', '-x509', '-new', '-nodes', '-key', 'ca.key', '-sha256', '-days', '1', '-subj', '/CN=TestCA', '-out', 'ca.crt');
  runSsl('genrsa', '-out', 'server.key', '2048');
  runSsl('req', '-new', '-key', 'server.key', '-subj', '/CN=127.0.0.1', '-out', 'server.csr');
  writeFileSync(join(dir, 'server.ext'), 'subjectAltName=IP:127.0.0.1,DNS:localhost\n');
  runSsl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'server.crt', '-days', '1', '-sha256', '-extfile', 'server.ext');
  runSsl('genrsa', '-out', 'client.key', '2048');
  runSsl('req', '-new', '-key', 'client.key', '-subj', '/CN=detent-client', '-out', 'client.csr');
  runSsl('x509', '-req', '-in', 'client.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'client.crt', '-days', '1', '-sha256');

  const server = createHttpsServer({
    key: readFileSync(join(dir, 'server.key')),
    cert: readFileSync(join(dir, 'server.crt')),
    ca: readFileSync(join(dir, 'ca.crt')),
    requestCert: true,
    rejectUnauthorized: true,
  }, (req, res) => {
    const socket = req.socket as import('node:tls').TLSSocket;
    const cn = socket.getPeerCertificate().subject?.CN;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ authorized: socket.authorized, cn }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const conn = resolveConnection({
      carrier: 'http',
      binding: 'mtls-svc',
      origin: `https://127.0.0.1:${port}`,
      read: { kind: 'mtls', certEnv: 'MTLS_CERT', keyEnv: 'MTLS_KEY', caEnv: 'MTLS_CA' },
      operations: [{ id: 'whoami', resourceType: 'svc', effect: 'read', method: 'GET', pathTemplate: '/whoami' }],
    }, {
      MTLS_CERT: readFileSync(join(dir, 'client.crt'), 'utf8'),
      MTLS_KEY: readFileSync(join(dir, 'client.key'), 'utf8'),
      MTLS_CA: readFileSync(join(dir, 'ca.crt'), 'utf8'),
    });
    const okRes = await executeHttpExchange(conn, {
      operationId: 'whoami', effect: 'read', method: 'GET', pathTemplate: '/whoami', resourceType: 'svc', resourceSlots: {},
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.data).toEqual({ authorized: true, cn: 'detent-client' });

    const plainConn = resolveConnection({
      carrier: 'http',
      binding: 'mtls-http',
      origin: `http://127.0.0.1:${port}`,
      read: { kind: 'mtls', certEnv: 'MTLS_CERT', keyEnv: 'MTLS_KEY', caEnv: 'MTLS_CA' },
      operations: [{ id: 'whoami', resourceType: 'svc', effect: 'read', method: 'GET', pathTemplate: '/whoami' }],
    }, {
      MTLS_CERT: readFileSync(join(dir, 'client.crt'), 'utf8'),
      MTLS_KEY: readFileSync(join(dir, 'client.key'), 'utf8'),
      MTLS_CA: readFileSync(join(dir, 'ca.crt'), 'utf8'),
    });
    await expect(executeHttpExchange(plainConn, {
      operationId: 'whoami', effect: 'read', method: 'GET', pathTemplate: '/whoami', resourceType: 'svc', resourceSlots: {},
    })).rejects.toThrow('READ_FAILED');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

it('signs SigV4 with mandatory host header and RFC3986-sorted query parameters', () => {
  expect(() => applyAuthRecipe(
    { kind: 'sigv4', accessKeyIdEnv: 'AK', secretAccessKeyEnv: 'SK', region: 'us-east-1', service: 's3' },
    { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' },
    { method: 'GET', pathWithQuery: '/bucket/key?b=2&a=1', date: '2026-12-19T00:00:00.000Z' },
  )).toThrow('HOST_REQUIRED');

  const h1 = applyAuthRecipe(
    { kind: 'sigv4', accessKeyIdEnv: 'AK', secretAccessKeyEnv: 'SK', region: 'us-east-1', service: 's3' },
    { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
    { method: 'GET', host: 'bucket.s3.amazonaws.com', pathWithQuery: '/key?z=%21%27%28%29%2A&b=2&a=1&a=0', date: '2026-12-19T00:00:00.000Z' },
  );
  const h2 = applyAuthRecipe(
    { kind: 'sigv4', accessKeyIdEnv: 'AK', secretAccessKeyEnv: 'SK', region: 'us-east-1', service: 's3' },
    { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' },
    { method: 'GET', host: 'bucket.s3.amazonaws.com', pathWithQuery: '/key?a=0&a=1&b=2&z=!\'()*', date: '2026-12-19T00:00:00.000Z' },
  );
  expect(h1.host).toBe('bucket.s3.amazonaws.com');
  expect(h1.Authorization).toContain('SignedHeaders=host;x-amz-content-sha256;x-amz-date');
  expect(h1.Authorization).toBe(h2.Authorization);
});

it('supports static-key SSH connections without issuerBindings and redacts private key material', async () => {
  const runner = vi.fn(async (args: { username: string; privateKey?: string; passphrase?: string; password?: string }) => {
    expect(args.privateKey).toContain('PRIVATE KEY');
    expect(args.passphrase).toBe('kp-secret');
    expect(args.password).toBeUndefined();
    return { exitCode: 0, output: 'ok ' + args.username + ' ' + args.privateKey + ' ' + args.passphrase };
  });
  const conn = resolveConnection({
    carrier: 'ssh',
    binding: 'static-shell',
    host: 'host.example',
    port: 22,
    requireHostKey: false,
    auth: { kind: 'static-key', privateKeyEnv: 'SSH_KEY', passphraseEnv: 'SSH_PASS', usernameEnv: 'SSH_USER' },
    operations: [{ id: 'uptime', resourceType: 'host', effect: 'read', allowedCommands: ['uptime'] }],
  }, { SSH_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----\nabc', SSH_PASS: 'kp-secret', SSH_USER: 'deploy' }, { sshRunner: runner });

  expect(conn.allSecrets).not.toContain('deploy');
  expect(conn.allSecrets).toContain('kp-secret');
  const res = await new SshExchangeCarrier(conn, new EphemeralSecretStore()).execute({
    targetId: 't1', operationId: 'uptime', effect: 'read', resourceType: 'host', command: 'uptime', timeoutMs: 5000,
  });
  expect(res.exitCode).toBe(0);
  expect(res.output).not.toContain('PRIVATE KEY');
  expect(res.output).not.toContain('kp-secret');
});

it('supports page, cursor, and Link-header pagination with SSRF and loop rejection', async () => {
  const pageConn = resolveConnection({
    ...http,
    operations: [{ id: 'list', resourceType: 'app', effect: 'read', method: 'GET', pathTemplate: '/items', allowAnyQuery: true }],
  }, {}, {
    fetch: async url => {
      const u = new URL(String(url));
      if (u.searchParams.get('mode') === 'cursor') {
        const cur = u.searchParams.get('after');
        if (!cur) return Response.json({ data: { items: [1] }, meta: { next: 'c2' } });
        if (cur === 'c2') return Response.json({ data: { items: [2] }, meta: { next: null } });
        return Response.json({ data: { items: [3] }, meta: { next: 'loop' } });
      }
      if (u.searchParams.get('mode') === 'link') {
        const p = u.searchParams.get('p') ?? '1';
        if (p === '1') return Response.json({ items: ['a'] }, { headers: { link: '<https://svc.example/items?mode=link&p=2>; rel="next"' } });
        if (p === '2') return Response.json({ items: ['b'] }, { headers: { link: '<https://evil.example/items?mode=link&p=3>; rel="next"' } });
        return Response.json({ items: ['c'] });
      }
      const p = u.searchParams.get('page');
      return p === '1' ? Response.json({ items: ['x'] }, { headers: { 'x-next-page': '2' } }) : Response.json({ items: ['y'] });
    },
  });
  const baseReq: HttpAdmission = {
    operationId: 'list', effect: 'read', method: 'GET', pathTemplate: '/items', resourceType: 'app', resourceSlots: {},
  };
  const pageRes = await executeHttpExchange(pageConn, {
    ...baseReq,
    paginate: { mode: 'page', maxPages: 3, pageParam: 'page', perPageParam: 'per_page', perPage: 10, nextHeader: 'x-next-page', itemsPath: '/items' },
  });
  expect(pageRes.data).toEqual(['x', 'y']);

  const cursorRes = await executeHttpExchange(pageConn, {
    ...baseReq,
    query: { mode: 'cursor' },
    paginate: {
      mode: 'cursor', maxPages: 3, pageParam: 'page', perPageParam: 'per_page', perPage: 10, nextHeader: 'x-next-page',
      itemsPath: '/data/items', nextCursorPath: '/meta/next', cursorParam: 'after',
    },
  });
  expect(cursorRes.data).toEqual([1, 2]);

  await expect(executeHttpExchange(pageConn, {
    ...baseReq,
    query: { mode: 'link', p: '1' },
    paginate: {
      mode: 'link', maxPages: 4, pageParam: 'page', perPageParam: 'per_page', perPage: 10, nextHeader: 'x-next-page',
      itemsPath: '/items', linkRel: 'next',
    },
  })).rejects.toThrow('PAGINATION_GAP');
});

it('offloads large seals to ArtifactStore, supports async SealBackend without filesystem, and lifts runner/bounds caps', async () => {
  expect(bounds.parse({}).timeoutMs).toBe(30000);
  expect(bounds.parse({ timeoutMs: 300000 }).timeoutMs).toBe(300000);
  expect(() => bounds.parse({ timeoutMs: 300001 })).toThrow();

  const large = await runAdapterHook('export const big = () => ({ text: "a".repeat(200000) })', 'big', {}, { timeoutMs: 2000, maxOutputBytes: 512000 });
  expect(String(large.text).length).toBe(200000);

  const key = randomUUID();
  const attemptId = digest('attempt-big') + '.attempt';
  const fsInline = new Seals(scratch(), key);
  fsInline.put(attemptId, { blob: 'z'.repeat(200_000) });
  expect(fsInline.get<{ blob: string }>(attemptId).blob.length).toBe(200_000);

  const artifactDir = scratch();
  const store = new ArtifactStore(artifactDir);
  const sealDir = scratch();
  const withStore = new Seals(sealDir, key, { artifactStore: store, inlineLimitBytes: 1024 });
  withStore.put(attemptId, { blob: 'q'.repeat(4096) });
  expect(readFileSync(join(sealDir, attemptId), 'utf8')).toContain('__detentArtifactRef');
  expect(withStore.get<{ blob: string }>(attemptId).blob.length).toBe(4096);
  const withoutStore = new Seals(sealDir, key, { inlineLimitBytes: 1024 });
  expect(() => withoutStore.get(attemptId)).toThrow('ARTIFACT_STORE_REQUIRED');

  const records = new Map<string, { body: string; mac: string }>();
  const backend: SealBackend = {
    async putOnce(id, body, mac) { if (records.has(id)) throw Error('EXISTS'); records.set(id, { body, mac }); },
    async putReplace(id, body, mac) { records.set(id, { body, mac }); },
    async get(id) { return records.get(id); },
    async has(id) { return records.has(id); },
    async retire(id) { records.delete(id); },
    async putFence(scope, epoch, body, mac) {
      const id = scope + '.fence';
      const cur = records.get(id);
      const prev = cur ? Number(JSON.parse(cur.body)) : 0;
      if (epoch <= prev) throw Error('STALE_FENCE');
      records.set(id, { body, mac });
    },
  };
  const remote = new Seals(undefined, key, { backend, artifactStore: store, inlineLimitBytes: 1024 });
  expect(() => remote.put(attemptId, {})).toThrow('ASYNC_BACKEND_REQUIRED');
  await remote.putAsync(attemptId, { large: 'm'.repeat(2048) });
  expect(await remote.hasAsync(attemptId)).toBe(true);
  expect((await remote.getAsync<{ large: string }>(attemptId)).large.length).toBe(2048);
  await remote.advanceAsync(digest('scope'), 3);
  await expect(remote.advanceAsync(digest('scope'), 2)).rejects.toThrow('STALE_FENCE');
  await remote.appendVoteAsync('D-AABBCCDD', { approver: 'u1', source: 's1', authorizedAt: Date.now() });
  expect(await remote.getAsync('D-AABBCCDD.votes')).toHaveLength(1);
  await remote.retireAsync(attemptId);
  expect(await remote.hasAsync(attemptId)).toBe(false);
});
