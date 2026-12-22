import { readModule, renderModule, adapterModule } from './adapter-fixture.ts';
import { generateKeyPairSync, verify } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as mysql from 'mysql2/promise';
import { expect, it, vi } from 'vitest';
import {
  AccessResolver, AdapterObserver, EphemeralSecretStore, SshExchangeCarrier, admitHttpRequest,
  authRecipe, createObserve, exchangeOAuth2PrivateKeyJwt, executeHttpExchange, executePinnedCli,
  executeSqlRead, expandPathTemplate, resolveConnection, runIsolatedModule, runIsolatedModuleSync,
  type CliRunner, type SqlRunner,
} from '../index.ts';
import { bounds, queryString } from '../connectors/types.ts';
import { ExchangeSession } from '../exchange/session.ts';
import { repository } from './hub-fixture.ts';
import { identity, using } from './fixture.ts';

vi.mock('mysql2/promise', async importOriginal => ({
  ...await importOriginal<typeof mysql>(), createConnection: vi.fn(),
}));

it('extracts frozen metadata and calls isolated modules with only staged relative or file imports', async () => {
  const extraFiles = {
    'lib/index.mjs': 'export { n } from "./n.mjs"',
    'lib/n.mjs': 'export const n = 7',
  };
  const src = 'import { n } from "./lib/index.mjs"; export const meta = { sub: {n} }; export const add = x => ({n:n+x})';
  const meta = runIsolatedModuleSync(src, 'meta', undefined, { mode: 'export', extraFiles });
  expect(meta).toEqual({ sub: { n: 7 } });
  expect(Object.isFrozen(meta)).toBe(true);
  expect(Object.isFrozen((meta as { sub: object }).sub)).toBe(true);
  expect(runIsolatedModuleSync(src, 'add', 4, { extraFiles })).toEqual({ n: 11 });
  expect(await runIsolatedModule(src, 'add', 2, { extraFiles })).toEqual({ n: 9 });
  expect(runIsolatedModuleSync('export default async () => ({n:(await import(new URL("./lib/n.mjs",import.meta.url))).n})',
    'default', {}, { extraFiles })).toEqual({ n: 7 });
  for (const spec of ['../x.mjs', './runner.mjs', 'node:fs', 'fs', 'data:text/javascript,export default 1',
    'https://outside.example/mod.mjs', 'file:///tmp/mod.mjs']) {
    const source = 'import ' + JSON.stringify(spec) + '; export default () => ({})';
    expect(() => runIsolatedModuleSync(source, 'default', {})).toThrow(/^IMPORT_DENIED$/);
  }
  await expect(runIsolatedModule(src, 'add', 0, { extraFiles: { 'lib/index.mjs': 'import "node:fs"; export const n=2' } }))
    .rejects.toThrow(/^IMPORT_DENIED$/);
  for (const path of ['/abs.mjs', '../escape.mjs', '.git/a.mjs', 'a/../a.mjs', 'x\\a.mjs', 'x\0.mjs', 'mod.mjs', 'runner.mjs', 'no.js']) {
    expect(() => runIsolatedModuleSync('export default () => ({})', 'default', {}, { extraFiles: { [path]: '' } }))
      .toThrow(/^INVALID_MODULE_PATH$/);
  }
  expect(() => runIsolatedModuleSync(src, 'add', 1, { extraFiles, maxModuleBytes: src.length + 1 })).toThrow(/^MODULE_LIMIT$/);
  expect(() => runIsolatedModuleSync('export const meta={n:Infinity}', 'meta', {}, { mode: 'export' })).toThrow(/^ISOLATE_FAILED$/);
  expect(() => runIsolatedModuleSync('export default () => {while(true){}}', 'default', {}, { timeoutMs: 100 })).toThrow(/^ISOLATE_TIMEOUT$/);
});

it('limits encoded query and trusted path slots without broadening the default', () => {
  const query = { $filter: 'state eq active', 'labels[]': 'one', cursor: 'x'.repeat(1024) };
  expect(Object.fromEntries(new URLSearchParams(queryString(query)))).toEqual(query);
  for (const value of ['', 'a\0b', 'a\rb', 'x'.repeat(4097), '中'.repeat(1366)]) expect(() => queryString({ value })).toThrow();
  const path = '/org/{resource.slug}';
  const expand = (slug: string) => expandPathTemplate(path, { slug }, {}, { allowTrustedSlashEncoding: true });
  expect(expand('group/repo')).toBe('/org/group%2Frepo');
  expect(() => expandPathTemplate(path, { slug: 'group/repo' })).toThrow();
  for (const bad of ['.', '..', '../a', 'a/.', 'a//b', 'a/', '/a', 'a\\b', 'a\nb', 'a%2fb', '%25', '%2e', '%5C'])
    expect(() => expand(bad)).toThrow();
});

const op = { id: 'inspect', resourceType: 'service', effect: 'read' } as const;
const get = { ...op, method: 'GET', pathTemplate: '/status' } as const;
const post = { ...op, method: 'POST', pathTemplate: '/query', readOnlyPost: true } as const;
const http = { binding: 'web', carrier: 'http', origin: 'https://a.example', level: 'internal' } as const;
const req = { operationId: op.id, resourceType: op.resourceType, effect: op.effect, resourceSlots: {} };
const read = { ...req, method: get.method, pathTemplate: get.pathTemplate };
const query = { ...req, method: post.method, pathTemplate: post.pathTemplate };

it('requires explicit read-only POST and trusted slash grants and signs canonical caller headers', async () => {
  for (const grant of [{}, { readOnlyPost: false }]) {
    const c = resolveConnection({ ...http, operations: [{ ...get, method: 'POST', pathTemplate: post.pathTemplate, ...grant }] }, {});
    expect(() => admitHttpRequest(c.envelope, query)).toThrow('OPERATION_DENIED');
  }
  const headers: Headers[] = [];
  const c = resolveConnection({ ...http, operations: [post], read: { kind: 'sigv4', region: 'east', service: 'svc',
    accessKeyIdEnv: 'KEY_ID', secretAccessKeyEnv: 'SIGNING_KEY' } }, { KEY_ID: 'test', SIGNING_KEY: 'test-secret' },
  { fetch: async (_, init) => { headers.push(new Headers(init?.headers)); return Response.json({ ok: true }); } });
  await executeHttpExchange(c, { ...query, headers: { 'X-Amz-Target': 'GetStatus' }, json: { q: 1 } });
  expect(headers[0].get('authorization')).toContain('SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-target');
  const pathTemplate = '/status/{resource.slug}';
  const slug = resolveConnection({ ...http, operations: [{ ...get, pathTemplate, allowTrustedSlashEncoding: true }] }, {});
  expect(admitHttpRequest(slug.envelope, { ...read, pathTemplate, resourceSlots: { slug: 'g/r' } }).url.pathname).toBe('/status/g%2Fr');
});

it.each(['RS256', 'ES256'] as const)('signs and caches %s assertions and scrubs the exchanged token', async algorithm => {
  const pair = algorithm === 'RS256' ? generateKeyPairSync('rsa', { modulusLength: 2048 })
    : generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const key = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const tokenUrl = 'https://auth.example/token';
  const attempts: URLSearchParams[] = [];
  const send: typeof fetch = async (url, init) => {
    if (String(url) === tokenUrl) {
      attempts.push(new URLSearchParams(String(init?.body)));
      return Response.json({ access_token: 'fresh-value', expires_in: 90 });
    }
    return Response.json({ echoed: new Headers(init?.headers).get('authorization')?.slice(7) });
  };
  const c = resolveConnection({ ...http, operations: [get], read: { kind: 'oauth2-private-key-jwt', tokenUrl, algorithm,
    issuerEnv: 'ISSUER', subjectEnv: 'SUBJECT', keyIdEnv: 'KEY_ID', privateKeyEnv: 'KEY_PEM', scope: 'read' } },
  { ISSUER: 'client', SUBJECT: 'viewer', KEY_ID: 'key1', KEY_PEM: key }, { fetch: send });
  expect(c.allSecrets).toEqual([key]);
  if (c.envelope.carrier !== 'http' || c.envelope.read?.kind !== 'oauth2-private-key-jwt') throw Error('MISSING_RECIPE');
  const recipe = c.envelope.read;
  const start = Date.now();
  const exchange = (delta: number) => exchangeOAuth2PrivateKeyJwt(recipe, c.readAuth!, { fetch: send, now: () => start + delta });
  expect(await exchange(0)).toBe('fresh-value');
  expect((await executeHttpExchange(c, read)).data).toEqual({ echoed: '[redacted]' });
  await exchange(59999);
  expect(attempts).toHaveLength(1);
  await exchange(60000);
  expect(attempts).toHaveLength(2);
  expect(attempts[0].get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [header, claims, signature] = attempts[0].get('assertion')!.split('.');
  expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toMatchObject({ alg: algorithm, kid: 'key1' });
  const fields = JSON.parse(Buffer.from(claims, 'base64url').toString());
  expect(fields).toMatchObject({ iss: 'client', sub: 'viewer', aud: tokenUrl, iat: Math.floor(start / 1000), jti: expect.any(String) });
  expect(fields.exp - fields.iat).toBe(300);
  expect(verify('sha256', Buffer.from(header + '.' + claims), { key: pair.publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url'))).toBe(true);
});

it('injects independent headers, reserves their names and strips them on an allowlisted redirect', async () => {
  const recipe = { kind: 'headers', headers: { 'X-Key': 'FIRST', 'X-Second': 'SECOND' } } as const;
  for (const headers of [{}, { Host: 'FIRST' }, { 'content-length': 'FIRST' }, { Key: 'FIRST', KEY: 'SECOND' }])
    expect(() => authRecipe.parse({ ...recipe, headers })).toThrow();
  const sent: Headers[] = [];
  const c = resolveConnection({ ...http, operations: [get], read: recipe, allowRedirects: true,
    allowedRedirectOrigins: ['https://b.example'] }, { FIRST: 'first-value', SECOND: 'second-value' },
  { fetch: async (_, init) => {
    sent.push(new Headers(init?.headers));
    return sent.length === 1 ? Response.redirect('https://b.example/next') : Response.json({ echoed: 'first-value second-value' });
  } });
  expect(c.allSecrets).toEqual(['first-value', 'second-value']);
  expect(() => admitHttpRequest(c.envelope, { ...read, headers: { 'x-KEY': 'replace' } })).toThrow('HEADER_DENIED');
  expect((await executeHttpExchange(c, read)).data).toEqual({ echoed: '[redacted] [redacted]' });
  expect(Object.fromEntries(sent[0])).toEqual({ 'x-key': 'first-value', 'x-second': 'second-value' });
  expect([...sent[1]]).toEqual([]);
});

it('follows at most three opted-in read redirects and never sends authorization across origins', async () => {
  const seen: Array<string | null> = [];
  const send = (next: string[]): typeof fetch => async (_, init) => {
    seen.push(new Headers(init?.headers).get('authorization'));
    return next.length ? new Response(null, { status: 307, headers: { location: next.shift()! } }) : Response.json({ ok: true });
  };
  const make = (next: string[], allowRedirects = true, operation: typeof get | typeof post = get) =>
    resolveConnection({ ...http, operations: [operation], read: { kind: 'bearer', tokenEnv: 'AUTH' },
      allowRedirects, allowedRedirectOrigins: ['https://b.example'] }, { AUTH: 'secret-value' }, { fetch: send(next) });
  expect((await executeHttpExchange(make(['/next', 'https://b.example/data', '/last']), read)).ok).toBe(true);
  expect(seen).toEqual(['Bearer secret-value', 'Bearer secret-value', null, null]);
  for (const next of [['/status'], ['/1', '/2', '/3', '/4'], ['https://unlisted.example'], ['https://user@b.example']])
    await expect(executeHttpExchange(make(next), read)).rejects.toThrow('READ_FAILED');
  await expect(executeHttpExchange(make(['/next'], false), read)).rejects.toThrow('READ_FAILED');
  await expect(executeHttpExchange(make(['/next'], true, post), query)).rejects.toThrow('READ_FAILED');
  const ca = resolveConnection({ ...http, operations: [get], caEnv: 'CUSTOM_CA' }, { CUSTOM_CA: 'public-ca' });
  expect(ca.ca).toBe('public-ca');
  expect(ca.allSecrets).toEqual([]);
  expect(() => resolveConnection({ ...http, operations: [get], caEnv: 'CUSTOM_CA' }, {})).toThrow('MISSING_CA');
});

const issue = (secrets: EphemeralSecretStore, consumerBinding: string, value = { token: 'one-time-value' } as
  { token?: string; username?: string; password?: string }) => secrets.issue({ consumerBinding, issuerBinding: 'issuer',
  targetId: 'target', purpose: 'http-auth', operationId: op.id, ttlSeconds: 30 }, value);

it('consumes bound ephemeral bearer and basic identities exactly once and scrubs echoes', async () => {
  const secrets = new EphemeralSecretStore();
  const runtime = { secrets, targetId: 'target' };
  const seen: string[] = [];
  const c = resolveConnection({ ...http, operations: [get] }, {}, { fetch: async (_, init) => {
    const auth = new Headers(init?.headers).get('authorization')!;
    seen.push(auth);
    return Response.json({ echoed: auth.split(' ')[1] });
  } });
  for (const value of [{ token: 'one-time-value' }, { username: 'tester', password: 'one-time-value' }]) {
    const request = { ...read, authFromStep: issue(secrets, 'web', value) };
    await expect(executeHttpExchange(c, request, { ...runtime, targetId: 'wrong' })).rejects.toThrow('SECRET_BINDING_MISMATCH');
    expect((await executeHttpExchange(c, request, runtime)).data).toEqual({ echoed: '[redacted]' });
    await expect(executeHttpExchange(c, request, runtime)).rejects.toThrow('SECRET_BINDING_MISMATCH');
  }
  expect(seen).toEqual(['Bearer one-time-value', 'Basic ' + Buffer.from('tester:one-time-value').toString('base64')]);
});

it('returns a bounded UTF-8 preview after scrubbing oversized JSON objects', async () => {
  const data = { header: 'hidden-value', body: '中🎯"\\'.repeat(10000), password: 'hidden-value' };
  const c = resolveConnection({ ...http, operations: [get], read: { kind: 'bearer', tokenEnv: 'AUTH' } },
    { AUTH: 'hidden-value' }, { fetch: async () => Response.json(data) });
  const observer = new AdapterObserver({ connections: new Map([['web', c]]), secrets: new EphemeralSecretStore() });
  const m = readModule({ ...op, binding: 'web', version: 1, carrier: 'http' }, { id: 'read', operation: op.id, path: get.pathTemplate });
  for (const maxBytes of [128, 32768]) {
    const result = await observer.read(m, {}, {}, 'internal', { limits: bounds.parse({ maxBytes }) });
    expect(result).toMatchObject({ status: 'ok', truncated: true, data: { _truncated: true,
      byteLength: expect.any(Number), keys: ['header', 'body'], excerpt: expect.stringContaining('[redacted]') } });
    const serialized = JSON.stringify(result.data);
    expect(Buffer.byteLength(serialized)).toBeLessThanOrEqual(maxBytes);
    expect(serialized).not.toMatch(/hidden-value|\ufffd/);
  }
});

const cli = { carrier: 'pinned-cli', binding: 'cli', level: 'internal', binary: '/bin/echo', defaultTimeoutMs: 120000 } as const;
const job = { ...req, args: ['inspect'] };
const ok = { stdout: '{"ok":true}', stderr: '', exitCode: 0, truncated: false };

it('validates variable arguments, protects temporary files and cleans private writable directories', async () => {
  const paths: string[] = [];
  const observed: string[] = [];
  const c = resolveConnection({ ...cli, allowedArgs: ['inspect', '--mode='], envSecrets: { key: 'STATIC_KEY' },
    operations: [{ ...op, argsTemplate: ['inspect'], allowVariableArgs: true, secretFiles: { KEY_FILE: 'key' } }] },
  { STATIC_KEY: 'file-credential' }, { cliRunner: async ({ env, args }) => {
    expect(args).toEqual(['inspect', 'svc', '--mode=json']);
    expect(env.HOME).not.toBe(process.env.HOME);
    expect(env.TMPDIR).not.toBe(process.env.TMPDIR);
    for (const dir of [env.HOME, env.TMPDIR]) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      writeFileSync(join(dir, 'cache'), 'ok');
    }
    expect(statSync(env.KEY_FILE).mode & 0o777).toBe(0o400);
    paths.push(env.HOME, env.TMPDIR, env.KEY_FILE);
    const secret = readFileSync(env.KEY_FILE, 'utf8');
    observed.push(secret);
    return { ...ok, stdout: JSON.stringify({ value: secret }), stderr: secret };
  } });
  for (const args of [[], ['other'], ['inspect', '--forbidden'], ['inspect', ''], ['inspect', 'bad\0arg']])
    await expect(executePinnedCli(c, { ...job, args })).rejects.toThrow();
  const args = ['inspect', 'svc', '--mode=json'];
  await expect(executePinnedCli(c, { ...job, args, env: { KEY_FILE: '/etc/file' } })).rejects.toThrow('ENV_DENIED');
  const result = await executePinnedCli(c, { ...job, args });
  expect(JSON.stringify(result)).not.toContain('file-credential');
  expect(result.data).toEqual({ value: '[redacted]' });
  const secrets = new EphemeralSecretStore();
  const runtime = { secrets, targetId: 'target' };
  const request = { ...job, args, authFromStep: issue(secrets, 'cli') };
  expect(JSON.stringify(await executePinnedCli(c, request, runtime))).not.toContain('one-time-value');
  await expect(executePinnedCli(c, request, runtime)).rejects.toThrow('SECRET_BINDING_MISMATCH');
  expect(observed).toEqual(['file-credential', 'one-time-value']);
  expect(paths.some(existsSync)).toBe(false);
  await expect(executePinnedCli({ ...c, cliRunner: async ({ env }) => {
    paths.push(env.KEY_FILE);
    throw Error('private');
  } }, { ...job, args })).rejects.toThrow('CLI_FAILED');
  expect(paths.some(existsSync)).toBe(false);
});

it('honors longer CLI deadlines for baseline and write steps', async () => {
  const timeouts: number[] = [];
  const c = resolveConnection({ ...cli, operations: [{ ...op, argsTemplate: ['inspect'] },
    { ...op, id: 'apply', effect: 'write', argsTemplate: ['apply'] }] }, {},
  { cliRunner: async ({ timeoutMs }) => { timeouts.push(timeoutMs); return ok; } });
  const m = adapterModule({ ...op, id: 'apply', version: 1, binding: cli.binding, carrier: cli.carrier, effect: 'write' },
    `export const reads = () => [{ id: 'head', operation: '${op.id}', carrier: 'pinned-cli', args: ${JSON.stringify(job.args)} }];
     export const render = () => [{ id: 'run', operation: 'apply', carrier: 'pinned-cli', binding: '${cli.binding}', args: ['apply'] }];`);
  const s = new ExchangeSession({ connections: new Map([['cli', c]]), secrets: new EphemeralSecretStore() }, m, {}, {});
  await s.read();
  await s.run('target', async () => undefined);
  expect(timeouts).toEqual([120000, 120000]);
});

const ssh = { binding: 'shell', carrier: 'ssh', level: 'internal', host: 'default.example', hostKey: 'pinned',
  auth: { kind: 'static-key', usernameEnv: 'SSH_USER', privateKeyEnv: 'SSH_KEY' } } as const;
const sshEnv = { SSH_USER: 'reader', SSH_KEY: 'key-credential' };
it('allows only authorized hosts while retaining the pinned host key', async () => {
  const seen: string[] = [];
  const c = resolveConnection({ ...ssh, allowedHosts: ['second.example'], operations: [{ ...op, allowedCommands: ['uptime'] }] },
    sshEnv, { sshRunner: async ({ host, hostKey }) => {
      expect(hostKey).toBe('pinned');
      seen.push(host);
      return { exitCode: 0, output: sshEnv.SSH_KEY };
    } });
  const run = (targetHost?: string) => new SshExchangeCarrier(c, new EphemeralSecretStore()).execute({ ...req, targetHost,
    targetId: 'target', command: 'uptime', timeoutMs: 500 });
  expect((await run()).output).toBe('[redacted]');
  await run('second.example');
  await expect(run('other.example')).rejects.toThrow('HOST_DENIED');
  expect(seen).toEqual([ssh.host, 'second.example']);
});

const sql = { binding: 'db', carrier: 'sql', dialect: 'generic', host: 'db.example', database: 'reports', level: 'internal',
  readUserEnv: 'REPORT_USER', readPasswordEnv: 'REPORT_PASSWORD' } as const;
const dbEnv = { REPORT_USER: 'reader', REPORT_PASSWORD: 'db-credential' };
it('admits single parameterized SQL reads and bounds scrubbed rows for custom runners', async () => {
  const requests: Parameters<SqlRunner>[0][] = [];
  const c = resolveConnection({ ...sql, allowedSchemas: ['reports'], maxRows: 2, sslCaEnv: 'DB_CA' }, { ...dbEnv, DB_CA: 'public-ca' },
    { sqlRunner: async request => {
      requests.push(request);
      return { rows: [{ field: request.password, password: 'other' }, { n: 2 }, { n: 3 }] };
    } });
  expect(c.allSecrets).toEqual([dbEnv.REPORT_PASSWORD]);
  for (const stmt of ['', 'SELECT 1; SELECT 2', 'select 1\0', 'INSERT INTO x VALUES (1)', 'SELECT 1 FOR UPDATE',
    'SELECT 1 INTO OUTFILE "other"', 'SELECT 1 /*!; UPDATE x */', "SELECT 'unterminated", 'SELECT * FROM other.t',
    'SELECT * FROM `other`.`t`', 'SHOW TABLES FROM other', 'EXPLAIN DELETE FROM t'])
    await expect(executeSqlRead(c, { sql: stmt })).rejects.toThrow();
  expect(requests).toHaveLength(0);
  const query = { sql: "SELECT 'semi;colon', ? FROM reports.items;", params: [42] };
  const result = await executeSqlRead(c, query);
  expect(requests[0]).toMatchObject({ ...query, readOnly: true, ca: 'public-ca', maxRows: 2, timeoutMs: 15000 });
  expect(result).toEqual({ rows: [{ field: '[redacted]' }, { n: 2 }], truncated: true });
  const maxBytes = Buffer.byteLength(JSON.stringify(result.rows.slice(0, 1)));
  expect(await executeSqlRead(c, { sql: 'SHOW TABLES' }, { limits: { maxBytes } }))
    .toEqual({ rows: result.rows.slice(0, 1), truncated: true });
  await expect(executeSqlRead(resolveConnection(sql, dbEnv), query)).rejects.toThrow('SQL_RUNNER_REQUIRED');
  await expect(executeSqlRead({ ...c, sqlRunner: async () => { throw Error(dbEnv.REPORT_PASSWORD); } }, query))
    .rejects.toThrow(/^SQL_READ_FAILED$/);
});

it('uses a read-only session, a parameterized query, and rolls back and closes even on a driver failure', async () => {
  const commands: string[] = [];
  const client = {
    query: vi.fn(async ({ sql }) => { commands.push(sql); }),
    execute: vi.fn(async ({ sql }) => {
      commands.push(sql);
      throw Error('private driver error');
    }),
    end: vi.fn(async () => { commands.push('close'); }),
  };
  vi.mocked(mysql.createConnection).mockResolvedValueOnce(client as unknown as mysql.Connection);
  const c = resolveConnection({ ...sql, dialect: 'mysql', sslCaEnv: 'DB_CA' }, { ...dbEnv, DB_CA: 'test-ca' });
  await expect(executeSqlRead(c, { sql: 'SELECT ?', params: [21] })).rejects.toThrow(/^SQL_READ_FAILED$/);
  expect(mysql.createConnection).toHaveBeenCalledWith(expect.objectContaining({ multipleStatements: false,
    ssl: { ca: 'test-ca', rejectUnauthorized: true }, connectTimeout: 15000 }));
  expect(client.execute).toHaveBeenCalledWith({ sql: 'SELECT ?', timeout: 15000 }, [21]);
  expect(commands).toEqual(['SET SESSION TRANSACTION READ ONLY', expect.stringContaining('sql_select_limit'),
    'START TRANSACTION READ ONLY', 'SELECT ?', 'ROLLBACK', 'close']);
});

it('passes only a bound handle between a credential issuer and a CLI consumer', async () => {
  const issuer = resolveConnection({ ...http, operations: [{ ...post, id: 'issue', effect: 'credential-issue',
    allowedSecretOutput: { tokenPaths: ['/value'], allowedConsumers: ['cli'] } }] }, {},
  { fetch: async () => Response.json({ value: 'fresh-credential' }) });
  const consumer = resolveConnection({ ...cli, operations: [{ ...op, secretFiles: { AUTH_FILE: 'value' } }] }, {},
    { cliRunner: async ({ env }) => ({ ...ok, stdout: JSON.stringify({ echoed: readFileSync(env.AUTH_FILE, 'utf8') }) }) });
  const m = renderModule({ ...op, version: 1, binding: http.binding, carrier: 'pipeline' },
    { id: 'issue', operation: 'issue', carrier: 'http', effect: 'credential-issue', method: 'POST', path: post.pathTemplate,
      secretOutput: { token: { path: '/value' }, consumerBinding: consumer.envelope.binding } },
    { id: 'consume', operation: op.id, carrier: cli.carrier, binding: cli.binding, authFromStep: 'issue',
      secretFileOverrides: { AUTH_FILE: 'token' } },
  );
  const observer = new AdapterObserver({ connections: new Map([['web', issuer], ['cli', consumer]]), secrets: new EphemeralSecretStore() });
  expect(await observer.read(m, {}, {}, 'internal')).toMatchObject({ status: 'ok', data: { echoed: '[redacted]' } });
});

function rpc(url: string, token: string) {
  return async (method: string, params: object) => {
    const response = await fetch(url + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + token,
      'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    expect(response.status).toBe(200);
    return (await response.json()).result;
  };
}

it('exposes thin MCP reads, rechecks audience and resource access and preserves legacy HTTP restrictions', async () => {
  const calls: string[] = [];
  const connections = [
    resolveConnection({ ...http, operations: [post, { ...post, id: 'no', pathTemplate: '/no', readOnlyPost: false }] }, {},
      { fetch: async (_, init) => {
        calls.push('web');
        return Response.json({ body: JSON.parse(String(init?.body)), header: new Headers(init?.headers).get('x-mode') });
      } }),
    resolveConnection({ ...cli, operations: [{ ...op, argsTemplate: ['inspect'] }, { ...op, id: 'change', effect: 'write' }] }, {},
      { cliRunner: async () => { calls.push('cli'); return ok; } }),
    resolveConnection(sql, dbEnv, { sqlRunner: async () => { calls.push('db'); return { rows: [{ n: 1 }] }; } }),
    resolveConnection({ ...ssh, operations: [{ ...op, allowedCommands: ['uptime'] }] }, sshEnv,
      { sshRunner: async () => { calls.push('shell'); return { exitCode: 0, output: 'up' }; } }),
  ];
  let authorized = true;
  const service = using(await createObserve({
    connections: new Map(connections.map(c => [c.envelope.binding, c])),
    accessResolver: new AccessResolver({ canReadExternal: () => authorized ? 'allow' : 'deny' }),
    http: [{ name: 'legacy', baseUrl: http.origin, paths: ['/query'], level: 'internal', maxStalenessSeconds: 60 }],
  }, async () => true));
  const caller = (audience: 'internal' | 'public') => rpc(service.url, service.issue({ ...identity, audience,
    sessionId: 'session', expiresAt: Date.now() + 60000 }).token);
  const active = caller('internal'), limited = caller('public');
  const invoke = async (name: string, args: object, call = active) =>
    JSON.parse((await call('tools/call', { name, arguments: args })).content[0].text);
  const cases = [
    ['observe_http', { binding: 'web', path: '/query', method: 'POST', body: { q: 1 }, headers: { 'X-Mode': 'small' } }, { body: { q: 1 }, header: 'small' }],
    ['observe_cli', { binding: 'cli', operation: op.id, args: job.args }, { stdout: ok.stdout }],
    ['observe_sql', { binding: 'db', sql: 'SELECT 1' }, [{ n: 1 }]],
    ['observe_ssh', { binding: 'shell', operation: op.id, command: 'uptime' }, { output: 'up' }],
  ] as const;
  const listing = await active('tools/list', {});
  const catalog = await invoke('observe_capabilities', {});
  expect(catalog.data.carriers.map((item: { binding: string }) => item.binding)).toEqual(['web', 'cli', 'db', 'shell']);
  expect(JSON.stringify(catalog)).not.toMatch(/SSH_KEY|REPORT_PASSWORD|\/no|change|\/bin\/echo/);
  expect((await invoke('observe_capabilities', {}, limited)).data.carriers).toBeUndefined();
  for (const [name, args, data] of cases) {
    expect(listing.tools.some((t: { name: string }) => t.name === name)).toBe(true);
    expect(await invoke(name, args)).toMatchObject({ status: 'ok', data });
    expect((await invoke(name, args, limited)).status).toBe('unauthorized');
  }
  for (const args of [{ source: 'legacy', path: '/query' }, { binding: 'web', path: '/no' }, { binding: 'web', path: '/unknown' }])
    expect((await invoke('observe_http', { ...args, method: 'POST' })).status).toBe('unauthorized');
  expect((await invoke('observe_cli', { binding: 'cli', operation: 'change', args: [] })).status).toBe('unauthorized');
  authorized = false;
  expect((await invoke('observe_capabilities', {})).data.carriers).toBeUndefined();
  for (const [name, args] of cases) expect((await invoke(name, args)).status).toBe('unauthorized');
  expect(calls).toEqual(['web', 'cli', 'db', 'shell']);
});

it('mounts only visible pinned repo snapshots for both direct and adapter CLI requests', async () => {
  const { repo, sha } = repository();
  const dirs: string[] = [];
  const run: CliRunner = async ({ cwd, env }) => {
    expect(statSync(cwd!).mode & 0o777).toBe(0o500);
    expect(readFileSync(join(cwd!, 'README.md'), 'utf8')).toContain('Hub repository');
    expect(env.HOME.startsWith(cwd!)).toBe(false);
    dirs.push(cwd!);
    return ok;
  };
  const c = resolveConnection({ ...cli, operations: [{ ...op, argsTemplate: job.args, allowRepoSnapshot: true }] }, {},
    { cliRunner: run });
  const manifest = renderModule({ ...op, version: 1, carrier: cli.carrier, binding: cli.binding, level: 'internal' }, { carrier: cli.carrier, binding: cli.binding, operation: op.id, args: job.args,
      workdirRepo: { repoSlot: 'alias', commitSha: sha } });
  const service = using(await createObserve({ connections: new Map([['cli', c]]),
    repos: { app: { repo, level: 'internal', ref: sha }, hidden: { repo, level: 'restricted' } },
    adapters: [{ key: 'read', adapterId: op.id, adapter: manifest, resourceSlots: { alias: 'app' }, level: 'internal' }] }, async () => true));
  const call = rpc(service.url, service.issue({ ...identity, sessionId: 'session', expiresAt: Date.now() + 60000 }).token);
  const invoke = async (name: string, args: object) => JSON.parse((await call('tools/call', { name, arguments: args })).content[0].text);
  const args = { binding: 'cli', operation: op.id, args: job.args, commitSha: sha, repoSlot: 'app' };
  expect((await invoke('observe_cli', args)).status).toBe('ok');
  expect((await invoke('observe_resource', { adapterId: op.id })).status).toBe('ok');
  for (const change of [{ repoSlot: 'hidden' }, { repoSlot: 'missing' }, { commitSha: 'b'.repeat(40) }])
    expect((await invoke('observe_cli', { ...args, ...change })).status).toBe('unauthorized');
  expect(dirs).toHaveLength(2);
  expect(dirs.some(existsSync)).toBe(false);
});
