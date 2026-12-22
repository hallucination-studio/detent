import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, globalAgent } from 'node:https';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { connect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import { gunzipSync } from 'node:zlib';
import { afterEach, expect, it, vi } from 'vitest';
import { localExecutionHost, reloadConnectionsFromFile } from '../../channels/executor.ts';
import { adapterMeta, httpStepSpec, readStepSpec, type AdapterModule } from '../adapters/schema.ts';
import { snapshot } from '../connectors/target.ts';
import { bounds } from '../connectors/types.ts';
import { buildZipArchive } from '../connectors/zip.ts';
import { buildPinnedGitArchiveFromRepo, buildPinnedGitArchiveFromZip, buildTarGzArchive } from '../exchange/archive.ts';
import { clearOAuth2TokenCache, exchangeOAuth2ClientCredentials } from '../exchange/auth-recipes.ts';
import { resolveConnection, type ResolvedConnection } from '../exchange/envelope.ts';
import { executeHttpExchange } from '../exchange/http.ts';
import { EphemeralSecretStore } from '../exchange/secrets.ts';
import { ExchangeSession } from '../exchange/session.ts';
import { createAdapterTarget } from '../exchange/target.ts';
import { digest } from '../seal.ts';
import { adapterModule, moduleSource, renderModule } from './adapter-fixture.ts';
import { scratch } from './delivery-fixture.ts';
import { using } from './fixture.ts';
import { policy, repository } from './hub-fixture.ts';

const get = { id: 'info', method: 'GET', effect: 'read', resourceType: 'app', pathTemplate: '/info' } as const;
const post = { id: 'sync', method: 'POST', effect: 'write', resourceType: 'app', pathTemplate: '/sync' } as const;
const read = { ...get, operationId: get.id, resourceSlots: {} };
const write = { ...post, operationId: post.id, resourceSlots: {} };
const web = { carrier: 'http', binding: 'svc', origin: 'https://svc.example' } as const;
const base = { version: 1, id: post.id, carrier: web.carrier, binding: web.binding, resourceType: 'app', effect: 'write' } as const;
const oauth = { kind: 'oauth2-client-credentials', tokenUrl: 'https://auth.example/token',
  clientIdEnv: 'CLIENT_ID', clientSecretEnv: 'CLIENT_SECRET' } as const;
const credentials = { CLIENT_ID: 'reader', CLIENT_SECRET: 'read-secret' };
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const registry = (...items: ResolvedConnection[]) => new Map(items.map(c => [c.envelope.binding, c]));
afterEach(clearOAuth2TokenCache);

function targets(adapter: AdapterModule) {
  const stateDir = scratch(), signingKey = randomUUID(), { meta: m } = adapter;
  return (...items: ResolvedConnection[]) => createAdapterTarget({
    stateDir, signingKey, adapter, resourceSlots: {}, connections: registry(...items), secrets: new EphemeralSecretStore(),
    policy: { ...policy, operation: m.id, action: { kind: 'adapter', adapterId: m.id, adapterDigest: digest(m),
      carrier: m.carrier, binding: m.binding, effect: 'write', resourceType: 'app', resourceSlots: {}, inputSchema: {}, units: 1 } },
  });
}

it('keeps a sealed attempt reconcilable across unrelated additions and rejects referenced drift', async () => {
  const make = targets(adapterModule(base, `
    export const render = () => [{method:'POST',path:'/sync'}]
    export const reconcileReads = () => [{id:'status',operation:'info',path:'/info'}]
    export const reconcile = ({response}) => ({state:response.state})`));
  const send = vi.fn(async (_url: unknown, init?: RequestInit) => init?.method === 'POST'
    ? Response.json({}, { status: 202 }) : Response.json({ state: 'applied' }));
  const config = { ...web, write: { kind: 'none' as const }, operations: [get, post] };
  const svc = resolveConnection(config, {}, { fetch: send });
  const target = make(svc);
  const live = await target.read();
  const { payload, units } = await target.plan!({}, live);
  const { resourceScope, target: name } = policy;
  const effectId = digest([resourceScope, name, post.id, live.version, digest(payload)]);
  await target.send({ resourceScope, target: name, operation: post.id, units, effectId, payload,
    baselineDigest: snapshot(live), expectedVersion: live.version, authorizedAt: Date.now(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(), fencingEpoch: 1, protectionEpoch: 0 });
  const extra = resolveConnection({ ...config, binding: 'new_service' }, {});
  expect(await make(extra, svc).lookup(effectId)).toMatchObject({ result: 'applied' });
  const drift = resolveConnection({ ...config, origin: 'https://changed.example' }, {}, { fetch: send });
  expect(await make(drift, extra).lookup(effectId)).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(2);
});

it('includes literal pipeline dependencies and SSH issuers unless explicitly scoped', async () => {
  const http = (binding: string, origin: string = web.origin) => resolveConnection({ ...web, binding, origin, operations: [get] }, {});
  const svc = http('svc'), shell = resolveConnection({ binding: 'shell', carrier: 'ssh', host: 'host',
    issuerBindings: ['issuer'], operations: [{ id: 'run', resourceType: 'app', effect: 'read' }] }, {});
  const fingerprint = (referencedBindings?: string[]) => {
    const make = targets({ meta: adapterMeta.parse({ ...base, carrier: 'pipeline', referencedBindings }),
      moduleSource: 'export const binding = "shell"', extraFiles: { 'helpers.mjs': 'export const b = "side"' }, exports: [] });
    return async (...items: ResolvedConnection[]) => {
      const target = make(svc, shell, ...items);
      return (await target.plan!({}, await target.read())).payload;
    };
  };
  const inferred = fingerprint(), declared = fingerprint(['computed']);
  const before = [http('side'), http('issuer'), http('computed')];
  const changed = (binding: string) => http(binding, 'https://changed.example');
  const original = await inferred(...before);
  expect(await inferred(...before, http('new_service'))).toEqual(original);
  for (const name of ['side', 'issuer']) {
    expect(await inferred(...before, changed(name))).not.toEqual(original);
    expect(await declared(...before, changed(name))).toEqual(await declared(...before));
  }
  expect(await declared(...before, changed('computed'))).not.toEqual(await declared(...before));
});

it('recompiles a pinned hub on reload and leaves registry, redactions and registrations intact after rejection', async () => {
  const { repo, commit } = repository();
  const sha = commit({
    'projects/one.json': JSON.stringify({ id: 'one', repositories: { app: { projectId: 99 } }, owners: { project: ['uid:7'] },
      resources: { pool: { binding: 'svc', type: 'app', identity: { id: 42 }, allowedOperations: ['sync'] } } }),
    'adapters/svc/sync.mjs': moduleSource(base, "export const render = () => [{method:'POST',path:'/sync'}]"),
  });
  const file = join(scratch(), 'connections.json');
  const save = (...items: object[]) => writeFileSync(file, JSON.stringify(items));
  save();
  const token = randomUUID();
  for (const [k, v] of Object.entries({ DETENT_GIT_REPO: repo, DETENT_GIT_REF: 'HEAD', DETENT_GIT_REMOTE: '',
    DETENT_TARGETS: '', DETENT_CONNECTIONS: '', DETENT_CONNECTIONS_FILE: file, DETENT_PERMISSION_DOMAIN: 'ops',
    DETENT_LEDGER_KEY: randomUUID(), DETENT_CHANGE_KEY: randomUUID(), DETENT_CARD_KEY: randomUUID(), APP_TOKEN: token,
    DETENT_CHANGE_DIR: scratch(), DETENT_STORAGE_PROFILE: 'development', MYSQL_HOST: '127.0.0.1',
    MYSQL_DATABASE: '', DETENT_CONTROL_MYSQL_DATABASE: '', MYSQL_USER: 'test', MYSQL_PASSWORD: randomUUID(),
    DETENT_CLEARINGHOUSE_MYSQL_DATABASE: 'detent_test', DETENT_KILL_SWITCH_MYSQL_DATABASE: 'detent_test' }))
    vi.stubEnv(k, v);
  const host = using(localExecutionHost(vi.fn())!);
  expect(await host.refreshHubRevision()).toMatchObject({ ok: true, revision: sha });
  const available = () => host.executor.available({ channel: 'gitlab', permissionDomain: 'ops', projectId: 99, speakerId: '7',
    topic: 'issue/2', threadScope: 'timeline', internal: false, audience: 'internal' }).map(r => r.policy.operation);
  expect(available()).not.toContain('one.pool.sync');
  const old = host.currentHub()!.sources.connections!;
  const config = { ...web, operations: [post], write: { kind: 'bearer', tokenEnv: 'APP_TOKEN' } };
  save(config);
  expect(reloadConnectionsFromFile().get('svc')?.writeAuth?.token).toBe(token);
  host.refreshConnections();
  const current = host.currentHub()!;
  expect(current.revision).toBe(sha);
  expect(old.has('svc')).toBe(false);
  expect(current.sources.connections!.has('svc')).toBe(true);
  expect(available()).toContain('one.pool.sync');
  expect(host.secrets).toContain(token);
  for (const invalid of [config, { binding: 'broken' }, { ...config, binding: 'other', origin: 'not-a-url' },
    { ...config, binding: 'other', write: { kind: 'bearer', tokenEnv: 'DETENT_CARD_KEY' } }]) {
    save({ ...config, origin: 'https://changed.example' }, invalid);
    expect(() => host.refreshConnections()).toThrow();
    expect(host.currentHub()).toBe(current);
    expect(host.secrets).toContain(token);
    expect(available()).toContain('one.pool.sync');
  }
  save({ ...config, operations: [{ ...post, resourceType: 'other' }] });
  expect(() => host.refreshConnections()).toThrow('ADAPTER_BINDING_MISMATCH');
  expect(host.currentHub()).toBe(current);
  save();
  host.refreshConnections();
  expect(available()).not.toContain('one.pool.sync');
  expect(host.secrets).not.toContain(token);
});

const tls = { caEnv: 'ROOT_CA', certEnv: 'CLIENT_CERT', keyEnv: 'CLIENT_KEY' };

it('reads PEM paths for TLS, legacy mTLS, private JWT keys and static SSH keys, redacting the actual key', () => {
  const dir = scratch(), file = join(dir, 'key.pem'), key = '-----BEGIN PRIVATE KEY-----\nkey material\n-----END PRIVATE KEY-----\n';
  writeFileSync(file, key);
  const env = { CLIENT_CERT: join(dir, 'cert.pem'), CLIENT_KEY: file, ROOT_CA: join(dir, 'ca.pem'), ISSUER: 'user' };
  writeFileSync(env.CLIENT_CERT, 'public cert');
  writeFileSync(env.ROOT_CA, 'trusted root');
  const config = { ...web, operations: [get] };
  const transport = resolveConnection({ ...config, tls }, env);
  expect(transport.tls).toEqual({ ca: 'trusted root', cert: 'public cert', key });
  const legacy = resolveConnection({ ...config, read: { kind: 'mtls', ...tls } }, env);
  expect(legacy.readAuth).toEqual(transport.tls);
  const jwt = resolveConnection({ ...config, read: { kind: 'oauth2-private-key-jwt', tokenUrl: oauth.tokenUrl,
    issuerEnv: 'ISSUER', privateKeyEnv: 'CLIENT_KEY' } }, env);
  const ssh = resolveConnection({ carrier: 'ssh', host: 'node', binding: 'shell',
    auth: { kind: 'static-key', privateKeyEnv: 'CLIENT_KEY' },
    operations: [{ id: 'inspect', resourceType: 'node', effect: 'read' }] }, env);
  for (const c of [jwt, ssh]) expect(c.readAuth?.privateKey).toBe(key);
  for (const c of [transport, legacy, jwt, ssh]) {
    expect(c.allSecrets).toContain(key);
    expect(c.allSecrets).not.toContain(file);
    expect(c.allSecrets).not.toContain('trusted root');
  }
  for (const partial of [{ keyEnv: 'CLIENT_KEY' }, { certEnv: 'CLIENT_CERT' }])
    expect(() => resolveConnection({ ...config, tls: partial }, env)).toThrow('MISSING_MTLS_CREDENTIALS');
  expect(() => resolveConnection({ ...config, tls }, { ...env, CLIENT_KEY: dir })).toThrow('INVALID_MTLS_CREDENTIALS');
});

it('verifies mutual TLS on bearer, token exchange and OAuth resource requests', async () => {
  const dir = scratch();
  writeFileSync(join(dir, 'tls.cnf'), '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n' +
    '[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:TRUE\n');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', 'tls.cnf',
    '-out', 'cert.pem', '-keyout', 'key.pem'], { cwd: dir, stdio: 'pipe' });
  const cert = join(dir, 'cert.pem'), key = join(dir, 'key.pem');
  const env = { ...credentials, CLIENT_CERT: cert, CLIENT_KEY: key, ROOT_CA: cert, APP_TOKEN: 'secret-bearer' };
  const seen: unknown[] = [];
  const server = createServer({ cert: readFileSync(cert), key: readFileSync(key), ca: readFileSync(cert),
    requestCert: true, rejectUnauthorized: true }, (req, res) => {
    seen.push([req.url, (req.socket as TLSSocket).authorized, req.headers.authorization]);
    req.resume();
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify(req.url === '/token' ? { access_token: 'issued-bearer' } : { ok: true }));
  });
  // Replace only TCP. The client and server still perform the actual certificate checks.
  const wire = vi.spyOn(globalAgent, 'createConnection').mockImplementation(options => {
    const [client, peer] = duplexPair();
    server.emit('connection', peer);
    return connect({ ...options as ConnectionOptions, socket: client });
  });
  try {
    const origin = 'https://127.0.0.1';
    for (const recipe of [{ kind: 'bearer', tokenEnv: 'APP_TOKEN' }, { ...oauth, tokenUrl: origin + '/token' }] as const) {
      const c = resolveConnection({ ...web, origin, tls, read: recipe, operations: [get] }, env);
      expect((await executeHttpExchange(c, read)).data).toEqual({ ok: true });
    }
    expect(seen).toEqual([['/info', true, 'Bearer secret-bearer'], ['/token', true, undefined],
      ['/info', true, 'Bearer issued-bearer']]);
  } finally {
    wire.mockRestore();
    server.closeAllConnections();
  }
});

function ephemeral() {
  const secrets = new EphemeralSecretStore(), targetId = 'app-42';
  const issue = (operationId: string = post.id) => secrets.issue({ issuerBinding: 'issuer', consumerBinding: web.binding,
    operationId, targetId, purpose: 'http-auth', ttlSeconds: 30 }, { token: 'one-use-token' });
  return { issue, runtime: { secrets, targetId } };
}

it('admits a single bound write with bearer auth and denies mismatched operations, headers and replay', async () => {
  const { issue, runtime } = ephemeral();
  const send = vi.fn(async (_url: unknown, init?: RequestInit) =>
    Response.json({ echo: new Headers(init?.headers).get('authorization')?.slice(7) }));
  const c = resolveConnection({ ...web, operations: [post] }, {}, { fetch: send });
  const req = { ...write, authFromStep: issue() };
  await expect(executeHttpExchange(c, { ...write, authFromStep: issue('other') }, runtime)).rejects.toThrow('SECRET_BINDING_MISMATCH');
  await expect(executeHttpExchange(c, { ...req, authFromStepHeader: { name: 'X-Auth-Token' } }, runtime))
    .rejects.toThrow('HEADER_DENIED');
  expect((await executeHttpExchange(c, req, runtime)).data).toEqual({ echo: '[redacted]' });
  expect(new Headers(send.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer one-use-token');
  await expect(executeHttpExchange(c, req, runtime)).rejects.toThrow('SECRET_BINDING_MISMATCH');
  expect(send).toHaveBeenCalledOnce();
});

it('permits a distinct custom header alongside app auth and rejects overrides before consuming the handle', async () => {
  const { issue, runtime } = ephemeral();
  const allowedAuthFromStepHeaders = ['X-Auth-Token', 'Authorization', 'X-Owner', 'Host', 'Cookie'];
  const send = vi.fn(async (_url: unknown, init?: RequestInit) =>
    Response.json({ echo: new Headers(init?.headers).get('x-auth-token') }));
  const c = resolveConnection({ ...web, operations: [{ ...post, allowedAuthFromStepHeaders }],
    write: { kind: 'header', headerName: 'X-Owner', valueEnv: 'OWNER' } }, { OWNER: 'owner-secret' }, { fetch: send });
  const req = { ...write, authFromStep: issue(), authFromStepHeader: { name: 'x-auth-token' } };
  for (const name of ['authorization', 'X-OWNER', 'Host', 'cookie', 'Other'])
    await expect(executeHttpExchange(c, { ...req, authFromStepHeader: { name } }, runtime)).rejects.toThrow('HEADER_DENIED');
  await expect(executeHttpExchange(c, { ...req, headers: { 'X-Auth-Token': 'override' } }, runtime)).rejects.toThrow('HEADER_DENIED');
  await expect(executeHttpExchange(c, { ...req, authFromStepHeader: { name: 'X-Auth-Token', prefix: 'x\r\n' } }, runtime))
    .rejects.toThrow('HEADER_DENIED');
  expect((await executeHttpExchange(c, req, runtime)).data).toEqual({ echo: '[redacted]' });
  const headers = new Headers(send.mock.calls[0][1]?.headers);
  expect(headers.get('x-owner')).toBe('owner-secret');
  expect(headers.get('x-auth-token')).toBe('one-use-token');
  await expect(executeHttpExchange(c, req, runtime)).rejects.toThrow('SECRET_BINDING_MISMATCH');
  expect(send).toHaveBeenCalledOnce();
});

it('passes a scoped credential and a pinned tar.gz through the HTTP pipeline without exposing the token', async () => {
  const { repo, sha } = repository();
  const issuer = resolveConnection({ ...web, binding: 'issuer', operations: [{ ...post, id: 'issue', effect: 'credential-issue',
    allowedSecretOutput: { tokenPaths: ['/token'], allowedConsumers: ['svc'] } }] }, {},
  { fetch: async () => Response.json({ token: 'pipeline-token' }) });
  let sent: RequestInit | undefined;
  const svc = resolveConnection({ ...web, operations: [{ ...post, allowedAuthFromStepHeaders: ['X-Auth-Token'] }],
    write: { kind: 'bearer', tokenEnv: 'STATIC' } }, { STATIC: 'static-secret' }, { fetch: async (_, init) => {
    sent = init;
    return Response.json({ echo: 'pipeline-token' });
  } });
  const adapter = renderModule({ ...base, carrier: 'pipeline' },
    { id: 'login', method: 'POST', path: '/sync', binding: 'issuer', operation: 'issue', effect: 'credential-issue',
      secretOutput: { consumerBinding: 'svc', token: { path: '/token' } } },
    { method: 'POST', path: '/sync', authFromStep: 'login', authFromStepHeader: { name: 'X-Auth-Token', prefix: 'Key ' },
      multipart: [{ name: 'file', filename: 'src.tar.gz', contentType: 'application/gzip',
        archive: { format: 'tar.gz', repoSlot: 'source', commitSha: sha } }] });
  const session = new ExchangeSession({ connections: registry(issuer, svc), secrets: new EphemeralSecretStore(),
    repos: new Map([['app', repo]]) }, adapter, { source: 'app' }, {});
  expect((await session.run('target', async () => {}))?.ok).toBe(true);
  const headers = new Headers(sent?.headers);
  expect(headers.get('authorization')).toBe('Bearer static-secret');
  expect(headers.get('x-auth-token')).toBe('Key pipeline-token');
  const form = await new Response(sent?.body, { headers }).formData();
  expect(gunzipSync(await (form.get('file') as File).arrayBuffer()).subarray(0, 9).toString()).toBe('README.md');
  expect(session.data).toEqual({ echo: '[redacted]' });
  expect(JSON.stringify(session.ctx)).not.toContain('pipeline-token');
});

it('enforces the connection origin policy in OAuth admission and exchange, including cached tokens', async () => {
  const tokenUrl = 'http://identity.internal/token';
  const recipe = { ...oauth, tokenUrl, authMethod: 'basic', scope: 'inspect', audience: 'service',
    extraParams: { 'resource.name': 'a+b & c', 'x-tenant': 'abc' } } as const;
  const config = { ...web, read: recipe, operations: [get] };
  const calls: RequestInit[] = [];
  const send: typeof fetch = async (url, init) => {
    if (String(url) === tokenUrl) {
      calls.push(init!);
      return Response.json({ access_token: 'ephemeral-token' });
    }
    return Response.json({});
  };
  expect(() => resolveConnection(config, credentials)).toThrow('INVALID_TOKEN_URL');
  expect(() => resolveConnection({ ...config, read: { kind: 'oauth2-private-key-jwt', tokenUrl,
    issuerEnv: 'USER', privateKeyEnv: 'KEY' } }, {})).toThrow('INVALID_TOKEN_URL');
  const c = resolveConnection({ ...config, allowedInsecureHosts: ['identity.internal'] }, credentials, { fetch: send });
  expect((await executeHttpExchange(c, read)).ok).toBe(true);
  expect(new Headers(calls[0].headers).get('authorization')).toBe('Basic ' + Buffer.from('reader:read-secret').toString('base64'));
  expect(Object.fromEntries(new URLSearchParams(String(calls[0].body)))).toEqual({ grant_type: 'client_credentials',
    scope: 'inspect', audience: 'service', ...recipe.extraParams });
  await expect(exchangeOAuth2ClientCredentials(recipe, c.readAuth!, { fetch: send })).rejects.toThrow('INVALID_TOKEN_URL');
  await exchangeOAuth2ClientCredentials(recipe, c.readAuth!, { fetch: send, allowInsecureHttp: true });
  expect(calls).toHaveLength(1);
  await expect(exchangeOAuth2ClientCredentials({ ...recipe, extraParams: { client_id: 'override' } }, c.readAuth!,
    { fetch: send, allowInsecureHttp: true })).rejects.toThrow('INVALID_TOKEN_PARAMS');
});

it('evicts the oldest OAuth token after 256 identities and isolates audience, parameters and transport', async () => {
  let calls = 0;
  const send = async () => Response.json({ access_token: 'token-' + ++calls });
  const exchange = (n: number, forceRefresh = false) => exchangeOAuth2ClientCredentials({ ...oauth, audience: String(n) },
    { clientId: 'test', clientSecret: 'secret' }, { fetch: send, forceRefresh });
  for (let n = 0; n <= 256; n++) await exchange(n);
  expect(await exchange(1)).toBe('token-2');
  expect(await exchange(0)).toBe('token-258');
  expect(await exchange(0, true)).toBe('token-259');
  for (const cert of ['client-one', 'client-two']) {
    for (const tenant of ['east', 'west']) {
      await exchangeOAuth2ClientCredentials({ ...oauth, audience: '0', extraParams: { tenant } },
        { clientId: 'test', clientSecret: 'secret' }, { fetch: send, cert });
    }
  }
  expect(calls).toBe(263);
});

it('cancels the first 401 body and refreshes an OAuth read once, rechecking authority and scrubbing both tokens', async () => {
  let grants = 0;
  const cancel = vi.fn(), beforeSend = vi.fn(async () => {});
  const requests: (string | null)[] = [];
  const c = resolveConnection({ ...web, operations: [get], read: oauth }, credentials, { fetch: async (url, init) => {
    if (String(url) === oauth.tokenUrl) return Response.json({ access_token: 'access-' + ++grants });
    requests.push(new Headers(init?.headers).get('authorization'));
    if (requests.length === 1) return new Response(new ReadableStream({ cancel }), { status: 401 });
    return Response.json({ old: 'access-1', fresh: 'access-2' });
  } });
  expect((await executeHttpExchange(c, read, { beforeSend })).data).toEqual({ old: '[redacted]', fresh: '[redacted]' });
  expect(beforeSend).toHaveBeenCalledTimes(2);
  expect(cancel).toHaveBeenCalledOnce();
  await executeHttpExchange(c, read);
  expect(requests).toEqual(['Bearer access-1', 'Bearer access-2', 'Bearer access-2']);
  expect(grants).toBe(2);
});

it('stops after the second read 401 and never retries a rejected write, even with the same token endpoint', async () => {
  const requests: string[] = [];
  let grants = 0;
  const c = resolveConnection({ ...web, operations: [get, post], read: oauth,
    write: { ...oauth, clientSecretEnv: 'WRITE_SECRET' } }, { ...credentials, WRITE_SECRET: 'write-secret' },
  { fetch: async (url, init) => {
    if (String(url) === oauth.tokenUrl) return Response.json({ access_token: 'grant-' + ++grants });
    requests.push(init?.method + ' ' + new Headers(init?.headers).get('authorization'));
    return Response.json({}, { status: 401 });
  } });
  expect(await executeHttpExchange(c, read)).toMatchObject({ status: 401, ok: false, definitive: false });
  expect(await executeHttpExchange(c, write)).toMatchObject({ status: 401, ok: false, definitive: true });
  expect(requests).toEqual(['GET Bearer grant-1', 'GET Bearer grant-2', 'POST Bearer grant-3']);
  expect(grants).toBe(3);
  await executeHttpExchange(c, write);
  expect(requests.slice(3)).toEqual(['POST Bearer grant-4']);
});

it('does not evict a newer token when a delayed 401 rejects the previous one', async () => {
  const started = Promise.withResolvers<void>(), delayed = Promise.withResolvers<Response>();
  let grants = 0, requests = 0;
  const c = resolveConnection({ ...web, operations: [get], read: oauth }, credentials, { fetch: async (url, init) => {
    if (String(url) === oauth.tokenUrl) return Response.json({ access_token: 'access-' + ++grants });
    if (++requests === 1) { started.resolve(); return delayed.promise; }
    return new Headers(init?.headers).get('authorization') === 'Bearer access-2'
      ? Response.json({}) : new Response(null, { status: 401 });
  } });
  const first = executeHttpExchange(c, read);
  await started.promise;
  expect((await executeHttpExchange(c, read)).ok).toBe(true);
  delayed.resolve(new Response(null, { status: 401 }));
  expect((await first).ok).toBe(true);
  expect(grants).toBe(2);
  expect(requests).toBe(4);
});

it('does not send or refresh OAuth credentials after crossing a redirect origin', async () => {
  const sent: (string | null)[] = [];
  let grants = 0;
  const c = resolveConnection({ ...web, operations: [get], read: oauth, allowRedirects: true,
    allowedRedirectOrigins: ['https://other.example'] }, credentials, { fetch: async (url, init) => {
    if (String(url) === oauth.tokenUrl) return Response.json({ access_token: 'access-' + ++grants });
    sent.push(new Headers(init?.headers).get('authorization'));
    return String(url).startsWith(web.origin) ? Response.redirect('https://other.example/data') : new Response(null, { status: 401 });
  } });
  expect((await executeHttpExchange(c, read)).status).toBe(401);
  expect(sent).toEqual(['Bearer access-1', null]);
  expect(grants).toBe(1);
});

it('hashes binary responses without text conversion, respects explicit limits and withholds error bodies', async () => {
  const bytes = new Uint8Array(100000).fill(0xff);
  bytes.set([0, 255, 254, 0, 5, 6]);
  const contentType = 'application/octet-stream';
  const c = resolveConnection({ ...web, operations: [get] }, {}, {
    fetch: async () => new Response(bytes, { headers: { 'Content-Type': contentType } }),
  });
  const req = { ...read, responseMode: 'digest' } as const;
  expect(readStepSpec.parse({ id: 'file', operation: 'info', path: '/info', responseMode: 'digest' }))
    .toHaveProperty('responseMode', 'digest');
  expect(httpStepSpec.parse({ method: 'GET', path: '/info', responseMode: 'digest' }).responseMode).toBe('digest');
  expect(await executeHttpExchange(c, req)).toMatchObject({ truncated: false,
    data: { sha256: sha256(bytes), byteLength: bytes.byteLength, contentType } });
  await expect(executeHttpExchange(c, req, { limits: bounds.parse({ maxBytes: 10 }) })).rejects.toThrow('READ_FAILED');
  c.fetch = async () => new Response('private upstream detail', { status: 400 });
  expect(JSON.stringify(await executeHttpExchange(c, req))).not.toContain('private upstream detail');
  c.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      const block = new Uint8Array(1 << 20);
      for (let i = 0; i < 65; i++) controller.enqueue(block);
      controller.close();
    },
  }));
  await expect(executeHttpExchange(c, req)).rejects.toThrow('READ_FAILED');
});

it('preserves exact unsigned and signed 64-bit JSON literals only on opted-in connections', async () => {
  const raw = '{"id":18446744073709551615,"nested":[-9223372036854775808,9007199254740991]}';
  const config = { ...web, operations: [get] };
  const hooks = { fetch: async () => new Response(raw) };
  await expect(executeHttpExchange(resolveConnection(config, {}, hooks), read)).rejects.toThrow('READ_FAILED');
  const c = resolveConnection({ ...config, preserveUnsafeIntegersAsStrings: true }, {}, hooks);
  const exact = { id: '18446744073709551615', nested: ['-9223372036854775808', 9007199254740991] };
  expect((await executeHttpExchange(c, read)).data).toEqual(exact);
  c.fetch = async () => new Response(raw, { status: 400 });
  expect((await executeHttpExchange(c, read)).data).toEqual(exact);
  c.fetch = async () => new Response('{"__proto__":1}');
  await expect(executeHttpExchange(c, read)).rejects.toThrow('READ_FAILED');
});

it('builds deterministic POSIX tar.gz from a pinned repo or ZIP and validates long paths in bytes', () => {
  const { repo, sha, commit } = repository();
  commit({ 'README.md': 'unrelated newer revision' });
  const prefix = 'a'.repeat(155), options = { format: 'tar.gz', prefix } as const;
  const pinned = buildPinnedGitArchiveFromRepo(repo, sha, options);
  const zipped = buildZipArchive(new Map([['root/README.md', Buffer.from('Hub repository\n')]]));
  const rebuilt = buildPinnedGitArchiveFromZip(zipped, sha, options);
  expect(pinned.blobDigest).toBe(sha256(pinned.bytes));
  expect(rebuilt.blobDigest).toBe(pinned.blobDigest);
  expect(rebuilt.manifestDigest).toBe(pinned.manifestDigest);
  const tar = gunzipSync(pinned.bytes);
  expect(tar.subarray(257, 265).toString()).toBe('ustar\x0000');
  expect(tar.subarray(512, 527).toString()).toBe('Hub repository\n');
  expect(tar.subarray(-1024)).toEqual(Buffer.alloc(1024));
  const list = (input: Uint8Array) => execFileSync('tar', ['-tzf', '-'], { input, encoding: 'utf8' }).trim();
  expect(list(pinned.bytes)).toBe(prefix + '/README.md');
  const archive = (name: string) => buildTarGzArchive(new Map([[name, Buffer.from('x')]]));
  const longest = prefix + '/' + 'b'.repeat(99);
  expect(list(archive(longest))).toBe(longest);
  const multi = '界'.repeat(46) + '/folder/' + 'z'.repeat(98);
  expect(gunzipSync(archive(multi)).subarray(345, 345 + 145).toString()).toBe('界'.repeat(46) + '/folder');
  for (const name of ['../x', '/root', 'a//b', '.git/config', 'C:/x', 'x'.repeat(101), longest + 'x', '界'.repeat(52) + '/a'])
    expect(() => archive(name)).toThrow('UNSAFE_ARCHIVE_PATH');
});
