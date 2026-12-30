import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request as socketRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { expect, it, vi, type TestContext } from 'vitest';
import { ledgerFixture } from './ledger-fixture.ts';
import { renderApprovalCard, renderReceiptCard } from '../cards.ts';
import { gatewayActionRequestSchema, gatewayCallMetaSchema, hubGovernanceSchema, matchesBranchPattern, type ActionProposal, type GatewayActionRequest,
  type GatewayCallMeta, type GatewayService, type HubSnapshot, type Partition } from '../contracts.ts';
import { authorityFromVerifier } from '../gateway/authority.ts';
import { classifySqlError, resolveSqlSsl } from '../exchange/sql.ts';
import { scrub } from '../exchange/http.ts';
import { executeCli, type CliRunner } from '../exchange/cli.ts';
import { classifyRequest } from '../gateway/classifier.ts';
import { RatchetGateway, type GatewayOptions } from '../gateway/engine.ts';
import { createGatewaySocketHandler, startGatewaySocketServer } from '../gateway/socket-server.ts';
import { listServiceSummaries, resolveKeyring } from '../keyring/index.ts';
import { getJsonPointer, parseSafeJson, Seals } from '../seal.ts';
import { createGatewayClient, createGatewayRpcHandler, createGatewayServer } from '../service.ts';

const owner: Partition = { channel: 'test', permissionDomain: 'domain', projectId: 7, topic: 'issue',
  threadScope: 'thread', speakerId: 'alice', audience: 'restricted', internal: true };
const signingKey = 'test-signing-key'.repeat(3);
const sha = 'a'.repeat(40);
const root = 'https://example.org';
const env = { READ_TOKEN: 'read-credential', WRITE_TOKEN: 'write-credential', SSH_KEY: 'key-material',
  DB_USER: 'viewer', DB_PASSWORD: 'db-secret', ENV_SECRET: 'cli-identity' };
const defaultServices = [
  { kind: 'http', id: 'api', origin: root, read: { kind: 'bearer', tokenEnv: 'READ_TOKEN' },
    write: { kind: 'header', headerName: 'X-Write', valueEnv: 'WRITE_TOKEN' },
    allowRedirects: true },
  { kind: 'git', id: 'git', origin: root, readTokenEnv: 'READ_TOKEN', writeTokenEnv: 'WRITE_TOKEN' },
  { kind: 'ssh', id: 'ssh', host: 'target', hostKey: 'ssh-ed25519 test',
    auth: { kind: 'static-key', privateKeyEnv: 'SSH_KEY', usernameEnv: 'DB_USER' } },
  { kind: 'sql', id: 'sql', host: 'db', database: 'reports',
    readUserEnv: 'DB_USER', readPasswordEnv: 'DB_PASSWORD', maxRows: 1 },
  { kind: 'cli', id: 'cli', binary: '/usr/bin/printf',
    envSecrets: { SERVICE_KEY: 'ENV_SECRET' }, maxOutputBytes: 64 },
] as const;
const keyring = resolveKeyring({ services: defaultServices.map(service => {
  if (service.kind === 'ssh' || service.kind === 'cli') return { ...service, access: 'read' as const };
  return service;
}) }, env);
const action = (raw: unknown) => gatewayActionRequestSchema.parse(raw);
const http = (method = 'GET', path = '/objects', extra = {}) =>
  action({ carrier: 'http', serviceId: 'api', method, path, ...extra });
const git = (fields: object) => action({ carrier: 'git', serviceId: 'git', repo: 7, ...fields });
const ssh = (command: string, extra = {}) => action({ carrier: 'ssh', serviceId: 'ssh', command, ...extra });
const cli = (...args: string[]) => action({ carrier: 'cli', serviceId: 'cli', args });
const sql = (sql: string) => action({ carrier: 'sql', serviceId: 'sql', sql });
const push = (branch: string, force = false, path = '.gitlab-ci.yml') => git({ action: 'push_files', branch, force,
  baseSha: sha, commitMessage: 'change', changes: [{ path, content: 'ok' }] });
const merge = git({ action: 'merge_mr', expectedSourceSha: sha, mrIid: 5 });
const precheck = { carrier: 'http', serviceId: 'api', path: '/version', jsonPointer: '/revision' } as const;
const httpRule = { kind: 'http_rule', project: 'app', id: 'limited', method: 'POST', serviceId: 'api', pathPrefix: '/objects' };
const mergeRule = { kind: 'gitlab_mr_merge', project: 'app', repo: 7, id: 'merge', sourceBranch: 'dev',
  targetBranch: 'main', requiredJobs: ['build'], allowedPaths: ['src/**'] };
function snapshot(autoApprove: object[] = []): HubSnapshot {
  return { revision: sha, rootOwners: ['root'], fileCount: 1, isBootstrap: false,
    governance: hubGovernanceSchema.parse({ autoApprove, projects: { app: { repos: [7], owners: ['one', 'two'],
      environments: { prod: { owners: ['one', 'two'], minApprovers: 2 } } } } }) };
}

function classify(r: GatewayActionRequest, meta?: GatewayCallMeta, hub = snapshot(), hubRepoIds: (string | number)[] = []) {
  return classifyRequest({ service: keyring.get(r.serviceId)!, request: r, owner, meta, hub, hubRepoIds });
}

it('distinguishes SQL table references from aliases, literals and scalar functions', () => {
  for (const stmt of [
    "SELECT 'a;b'", 'SHOW TABLES', 'DESCRIBE x', 'EXPLAIN SELECT * FROM reports.t',
    'SELECT s.id FROM settlements s JOIN items i ON s.id = i.id',
    "SELECT REPLACE(url, 'http', 'https'), INSERT('abc', 2, 1, 'x') FROM t",
    "SELECT `update`, `lock`, \"DELETE\" FROM t WHERE k LIKE 'foo\\_%'",
    'WITH cte AS (SELECT id FROM reports.t) SELECT cte.id FROM cte',
    "SELECT 'FOR SHARE' /* FOR UPDATE */; -- comment",
    "SELECT '/*!' AS marker", "SELECT 'it''s /*!' AS marker", "SELECT 'it\\'s /*!' AS marker",
    'SELECT "/*!" AS marker', 'SELECT `/*!` FROM t', "SELECT '#; -- /* */' AS marker; # trailing",
    'DESCRIBE /* target */ reports.t; -- details', 'SHOW TABLES IN reports; /* ; */',
    'DESCRIBE reports.t', 'DESC `reports`.`t`;', 'SHOW FULL TABLES FROM reports',
    'SHOW TABLE STATUS IN reports', 'SHOW INDEX FROM t FROM reports', 'SHOW COLUMNS FROM t IN reports',
  ]) expect(classify(sql(stmt)), stmt).toMatchObject({ tier: 'AUTO', read: true });
});

it.each([
  ['*', 'dev', true], ['**', 'detent/team/task', true],
  ['detent/*', 'detent/team/task', true], ['detent/*', 'other/detent/task', false],
  ['release/*', 'release/v2', true], ['release/*', 'dev', false],
  ['a*a', 'a', false], ['a*a', 'aa', true],
  ['a*b*c', 'a/b/c', true], ['a*b*c', 'acb', false],
  ['a*b*a', 'aba', true], ['a*b*a', 'ab', false], ['a*b*ba', 'aba', false],
  ['dev', 'dev', true], ['dev', 'develop', false],
  ['', 'dev', false], ['*', '', false], ['', '', false],
])('matches branch pattern %j against %j without overlapping literals', (pattern, branch, expected) => {
  expect(matchesBranchPattern(pattern, branch)).toBe(expected);
});

it.each(['gitlab_pipeline', 'gitlab_push'])('validates branch patterns on %s wakeups', kind => {
  const rule = { kind, id: 'work', project: 'app', repo: 7 };
  const accepts = (branch?: string) => hubGovernanceSchema.safeParse({
    wakeups: [branch === undefined ? rule : { ...rule, branch }],
  }).success;
  expect(accepts()).toBe(kind === 'gitlab_pipeline');
  for (const branch of ['*', 'detent/*', 'dev']) expect(accepts(branch), branch).toBe(true);
  for (const branch of ['foo?bar', 'a..b', 'detent/', '/*', '.hidden', 'foo.lock', 'HEAD', '-dev',
    'dev.', 'a//b', 'a/.hidden', 'a'.repeat(201), '']) expect(accepts(branch), branch).toBe(false);
});

function setup(ctx: TestContext, overrides: Partial<GatewayOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'detent-test-'));
  ctx.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const state = ledgerFixture();
  const options: GatewayOptions = { signingKey, keyring, seals: new Seals(dir, signingKey), ledger: state.ledger,
    killSwitch: { assertNotHeld: () => 0 }, currentHub: () => snapshot(), fetch: async () => Response.json({ ok: true }),
    authority: authorityFromVerifier({ async verify(challenge) {
      return { approved: true, challengeDigest: challenge.challengeDigest, approverId: challenge.source.split('/')[0] };
    } }), ...overrides };
  return { ...state, options, gateway: new RatchetGateway(options), dir };
}


it('normalizes numeric SQL driver errors and only preserves exact validation messages', () => {
  for (const [reason, numbers] of Object.entries({
    SQL_AUTH_FAILED: [1044, 1045, 1251], SCHEMA_DENIED: [1142, 1143], SQL_READ_ONLY: [1290, 1792],
    SQL_TIMEOUT: [3024], SQL_CONNECT_FAILED: [1040], SQL_QUERY_ERROR: [1052, 1054, 1055, 1064, 1146, 1241],
  })) for (const errno of numbers) expect(classifySqlError({ errno })).toBe(reason);
  expect(classifySqlError(Error('INVALID_SQL_PARAMS'))).toBe('INVALID_SQL_PARAMS');
  expect(classifySqlError(Error('INVALID_SQL_PARAMS secret'))).toBe('SQL_READ_FAILED');
  expect(classifySqlError({ errno: '1045' })).toBe('SQL_READ_FAILED');
  expect(classifySqlError(null)).toBe('SQL_READ_FAILED');
});

it('returns only safe SQL reasons and logs no driver message or query', async ctx => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const registry = resolveKeyring({ services: [{ kind: 'sql', id: 'sql', host: 'private.host', database: 'reports',
    readUserEnv: 'DB_USER', readPasswordEnv: 'DB_PASSWORD' }] }, env);
  const sqlRunner = vi.fn<NonNullable<GatewayOptions['sqlRunner']>>();
  const { gateway } = setup(ctx, { keyring: registry, sqlRunner });
  for (const [code, reason] of Object.entries({
    PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED: 'SQL_AUTH_FAILED', HANDSHAKE_SSL_ERROR: 'SQL_TLS_ERROR',
    ERR_TLS_CERT_ALTNAME_INVALID: 'SQL_TLS_ERROR', ECONNREFUSED: 'SQL_CONNECT_FAILED', ER_BAD_FIELD_ERROR: 'SQL_QUERY_ERROR',
    ER_MAX_EXECUTION_TIME_EXCEEDED: 'SQL_TIMEOUT', ER_TABLEACCESS_DENIED_ERROR: 'SCHEMA_DENIED',
    ER_OPTION_PREVENTS_STATEMENT: 'SQL_READ_ONLY', UNKNOWN_DRIVER_SECRET: 'SQL_READ_FAILED',
  })) {
    const error = Object.assign(Error('private.host SELECT 1 ' + env.DB_PASSWORD), { code });
    expect(classifySqlError(error)).toBe(reason);
    sqlRunner.mockRejectedValueOnce(error);
    const result = await gateway.dispatch(owner, 's', sql('SELECT 1'));
    expect(result).toEqual({ tier: 'DENY', outcome: 'denied', reason });
    expect(warn).toHaveBeenCalledExactlyOnceWith('GATEWAY_EXCHANGE_FAILED',
      JSON.stringify({ serviceId: 'sql', carrier: 'sql', read: true, reason }));
    warn.mockClear();
  }
  expect(sqlRunner).toHaveBeenCalled();
});

it.for([
  ['secret_token_123', 'EXCHANGE_FAILED'], ['SQL_AUTH_FAILED', 'SQL_AUTH_FAILED'],
  ['A', 'EXCHANGE_FAILED'], ['A'.repeat(49), 'EXCHANGE_FAILED'], ['ERR_42', 'ERR_42'], ['ECONNRESET', 'ECONNRESET'],
])('returns only bounded uppercase diagnostic codes for %s', async ([driverCode, code], ctx) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { gateway } = setup(ctx, { fetch: async () => {
    throw Object.assign(Error('transport failed'), { code: driverCode });
  } });
  const result = await gateway.dispatch(owner, 's', http());
  expect(result).toEqual({ tier: 'DENY', outcome: 'denied', reason: code });
  expect(warn).toHaveBeenCalledExactlyOnceWith('GATEWAY_EXCHANGE_FAILED',
    JSON.stringify({ serviceId: 'api', carrier: 'http', read: true, reason: code }));
  expect(JSON.stringify(warn.mock.calls)).not.toContain('secret_token_123');
});

it('exposes only proven read connection failures and logs nested reset codes without details', async ctx => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetch = vi.fn<typeof globalThis.fetch>();
  const { gateway } = setup(ctx, { fetch });
  for (const cause of [{ syscall: 'connect', code: 'ECONNREFUSED' }, { syscall: 'getaddrinfo', code: 'ENOTFOUND' },
    { code: 'UND_ERR_CONNECT_TIMEOUT' }]) {
    fetch.mockRejectedValueOnce(Error('private details', { cause }));
    expect(await gateway.dispatch(owner, 's', http())).toMatchObject({ outcome: 'denied', reason: 'CONNECT_FAILED' });
  }
  fetch.mockRejectedValueOnce(Error('private details', { cause: { code: 'ECONNRESET' } }));
  expect(await gateway.dispatch(owner, 's', http())).toMatchObject({ reason: 'ECONNRESET' });
  fetch.mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  expect(await gateway.dispatch(owner, 's', http())).toMatchObject({ reason: 'EXCHANGE_FAILED' });
  expect(warn).toHaveBeenLastCalledWith('GATEWAY_EXCHANGE_FAILED', expect.stringContaining('EXCHANGE_FAILED'));
  expect(JSON.stringify(warn.mock.calls)).not.toContain('private details');
});

it('blocks a return from an untrusted redirect and honors an explicit same-origin opt-out', async ctx => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.redirect('https://redirect.example.org/start'))
    .mockResolvedValueOnce(Response.redirect(root + '/end'));
  const { gateway } = setup(ctx, { fetch });
  expect(await gateway.dispatch(owner, 's', http())).toMatchObject({ reason: 'REDIRECT_DENIED' });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(new Headers(fetch.mock.calls[1][1]?.headers).has('authorization')).toBe(false);
  const registry = resolveKeyring({ services: [{ kind: 'http', id: 'api', origin: root, allowRedirects: false }] }, env);
  fetch.mockClear().mockResolvedValueOnce(Response.redirect(root + '/end'));
  const strict = setup(ctx, { keyring: registry, fetch });
  expect(await strict.gateway.dispatch(owner, 's', http())).toMatchObject({ reason: 'REDIRECT_DENIED' });
  expect(fetch).toHaveBeenCalledOnce();
});

it('reports a missing SSH mint parameter without contacting the issuer', async ctx => {
  const registry = resolveKeyring({ services: [
    { kind: 'http', id: 'issuer', origin: root, read: { kind: 'bearer', tokenEnv: 'READ_TOKEN' } },
    { kind: 'ssh', id: 'ssh', host: 'target', hostKey: 'ssh-ed25519 test', access: 'read', auth: {
      kind: 'http-minted-ephemeral', issuerServiceId: 'issuer', mintPath: '/credential', usernamePath: '/id',
      bodyTemplate: { asset: '${assetId}' } } },
  ] }, env);
  const fetch = vi.fn();
  const { gateway } = setup(ctx, { keyring: registry, fetch });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const reason = 'INVALID_MINT_PARAMETER';
  expect(await gateway.dispatch(owner, 's', ssh('uptime'))).toEqual({
    outcome: 'denied', tier: 'DENY', reason,
    issues: [{ path: 'request.mintParams.assetId', code: reason, message: 'Missing mint parameter: assetId' }],
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledExactlyOnceWith('GATEWAY_EXCHANGE_FAILED',
    JSON.stringify({ serviceId: 'ssh', carrier: 'ssh', read: true, reason }));
});

async function propose(gateway: GatewayService, meta: GatewayCallMeta = {}, req = http('POST')) {
  const result = await gateway.dispatch(owner, 'session', req, meta);
  if (result.outcome !== 'gated') throw Error(JSON.stringify(result));
  return result.proposal;
}

async function approve(gateway: GatewayService, p: ActionProposal, source = 'one/1') {
  await gateway.bind(p.id, owner, 'thread', 3);
  const vote = await gateway.authorizeVote(p.id, source);
  if (!vote.ready) throw Error('MISSING_VOTE');
  return vote.grantId;
}

it.for(['new', 'update', 'stale', 'denied'] as const)('checks GitLab push metadata before dispatch: %s', async (mode, ctx) => {
  const writes: unknown[] = [];
  const { gateway } = setup(ctx, { hubRepoIds: [7], fetch: async (url, init) => {
    if (init?.method === 'POST') {
      writes.push(JSON.parse(String(init.body)));
      return Response.json({ id: sha });
    }
    expect(new Headers(init?.headers).get('private-token')).toBe(env.READ_TOKEN);
    if (init?.method === 'HEAD') {
      expect(String(url)).toContain('/files/src%2Fapp?ref=' + sha);
      return new Response(null, { status: mode === 'new' ? 404 : mode === 'denied' ? 403 : 200,
        headers: { 'x-gitlab-last-commit-id': sha } });
    }
    return mode === 'new' ? new Response(null, { status: 404 }) :
      Response.json({ commit: { id: mode === 'stale' ? 'b'.repeat(40) : sha } });
  } });
  const p = await propose(gateway, {}, push('detent/change', false, 'src/app'));
  const receipt = await gateway.commit(p.id, await approve(gateway, p, 'root/1'));
  if (mode === 'stale' || mode === 'denied') {
    expect(receipt.status).toBe('stale');
    expect(writes).toHaveLength(0);
  } else {
    expect(receipt.status).toBe('confirmed');
    expect(writes).toMatchObject([{ actions: [mode === 'new' ? { action: 'create' } :
      { action: 'update', last_commit_id: sha }] }]);
    expect(Object.hasOwn(writes[0] as object, 'start_sha')).toBe(mode === 'new');
  }
});

it('uses only read identity on arbitrary paths, follows approved redirects without credentials, and records monotone taint', async ctx => {
  const onTaint = vi.fn();
  const calls: Array<[string, Headers]> = [];
  const { gateway } = setup(ctx, { onTaint, fetch: async (url, init) => {
    calls.push([String(url), new Headers(init?.headers)]);
    if (calls.length === 1) return Response.redirect('https://redirect.example.org/data');
    return Response.json({ text: env.READ_TOKEN + env.WRITE_TOKEN, nested: { password: 'hidden' } });
  }, sqlRunner: async req => {
    expect(req).toMatchObject({ readOnly: true, maxRows: 1, password: env.DB_PASSWORD });
    return { rows: [{ n: 1 }, { n: 2 }] };
  } });
  expect(await gateway.dispatch(owner, 's', sql('SELECT 1'))).toMatchObject({ outcome: 'executed', data: [{ n: 1 }], truncated: true });
  const result = await gateway.dispatch(owner, 's', http('GET', '/new/path', { query: { q: 'a b' } }));
  expect(result).toMatchObject({ outcome: 'executed', tier: 'AUTO',
    data: { text: '[redacted][redacted]', nested: { password: '[redacted]' } } });
  expect(calls[0][0]).toBe(root + '/new/path?q=a+b');
  expect(calls[0][1].get('authorization')).toBe('Bearer ' + env.READ_TOKEN);
  expect(calls[0][1].has('x-write')).toBe(false);
  expect(calls[1][1].has('authorization')).toBe(false);
  expect(gateway.sessionReadMark('s')).toMatchObject({ sessionId: 's', maxTaintLevel: 'confidential', readCount: 2 });
  expect(onTaint.mock.calls).toEqual([['s', 'confidential'], ['s', 'confidential']]);
  expect(gateway.sessionReadMark('other')).toBeUndefined();
});

it('preserves metadata, counters and cursors while redacting credentials in keys and values', () => {
  const metadata = { has_password: true, prompt_tokens: 128, sync_token: 'seq-1', next_page_token: 'cur-2',
    cancel_token: 'cancel-3', password: null, credentials: { enabled: true, secret: false } };
  expect(scrub([metadata, { accessToken: 'hidden', api_key: 'hidden', [env.READ_TOKEN + '-label']: 'value',
    next_page_token: env.READ_TOKEN }], [env.READ_TOKEN])).toEqual([metadata, {
    accessToken: '[redacted]', api_key: '[redacted]', '[redacted]-label': 'value', next_page_token: '[redacted]',
  }]);
});

it('masks all strings inside credential containers and treats unfamiliar token names as sensitive', () => {
  const metadata = { next_page_token: 'page1', prompt_token: 'prompt', sync_token: 'seq', cancel_token: 'cancel',
    completion_tokens: 13, syntaxToken: 'word', cursor_token: 'item', remaining_tokens: '20' };
  expect(scrub({ ...metadata, authentication_token: 'secret', gitlab_token: 'secret', vaultToken: 'secret',
    access_tokens: ['new-token', 42, true], credentials: [{ nested: { sync_token: 'secret',
      [env.READ_TOKEN]: ['hidden', null, false] } }] }, [env.READ_TOKEN])).toEqual({
    ...metadata, authentication_token: '[redacted]', gitlab_token: '[redacted]', vaultToken: '[redacted]',
    access_tokens: ['[redacted]', 42, true], credentials: [{ nested: { sync_token: '[redacted]',
      '[redacted]': ['[redacted]', null, false] } }],
  });
});

it('keeps redacted HTTP and Git error details and cancels long error pages at the byte ceiling', async ctx => {
  for (const req of [http('GET', '/missing', { responseMode: 'json' }), git({ action: 'api_get', path: '/missing' })]) {
    const canceled = vi.fn();
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: 'denied ' + env.READ_TOKEN, secret: 'omit' }, { status: 403 }))
      .mockResolvedValueOnce(new Response('missing ' + env.WRITE_TOKEN, { status: 404 }))
      .mockResolvedValueOnce(new Response(null, { status: 400 }))
      .mockResolvedValueOnce(new Response(new ReadableStream({
        start(c) { c.enqueue(Buffer.from('<html>')); c.enqueue(Buffer.alloc(300000, 97)); },
        cancel: canceled,
      }), { status: 500 }));
    const { gateway } = setup(ctx, { fetch: send });
    const run = () => gateway.dispatch(owner, 's', req);
    expect(await run()).toMatchObject({ outcome: 'executed', status: 403,
      data: { error: 'denied [redacted]', secret: '[redacted]' } });
    expect(await run()).toMatchObject({ status: 404, data: 'missing [redacted]' });
    expect(await run()).toMatchObject({ status: 400, data: null });
    expect(await run()).toMatchObject({ status: 500, data: '<html>' + 'a'.repeat(262144 - 6), truncated: true });
    expect(canceled).toHaveBeenCalledOnce();
    expect(gateway.sessionReadMark('s')?.readCount).toBe(3);
  }
});

it('uses the host timeout for SSH and HTTP and rejects values above ten minutes', async ctx => {
  const services = [
    { kind: 'ssh', id: 'ssh', host: 'target', hostKey: 'ssh-ed25519 test', access: 'read', defaultTimeoutMs: 600000,
      auth: { kind: 'static-key', privateKeyEnv: 'SSH_KEY', usernameEnv: 'DB_USER' } },
    { kind: 'http', id: 'api', origin: root, defaultTimeoutMs: 420000 },
  ];
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const { gateway } = setup(ctx, { keyring: resolveKeyring({ services }, env), sshRunner: async input => {
    expect(input.timeoutMs).toBe(600000);
    return { exitCode: 0, output: 'ok' };
  } });
  expect(await gateway.dispatch(owner, 's', ssh('uptime'))).toMatchObject({ data: { exitCode: 0, output: 'ok' } });
  expect(await gateway.dispatch(owner, 's', http())).toMatchObject({ status: 200 });
  expect(timeout).toHaveBeenCalledWith(420000);
  for (const service of [...services, { kind: 'cli', id: 'cli', binary: '/bin/cat' }]) {
    expect(() => resolveKeyring({ services: [{ ...service, defaultTimeoutMs: 600001 }] }, env)).toThrow('INVALID_KEYRING');
  }
});

it('applies a read-only container filesystem when requested by either the service or the caller', async () => {
  const service = resolveKeyring({ services: [{ id: 'cli', kind: 'cli', binary: '/bin/tool',
    containerImage: 'test/tool:1' }] }, env).get('cli');
  const req = cli('get');
  if (service?.kind !== 'cli' || req.carrier !== 'cli') throw Error('WRONG_SERVICE');
  const cliRunner: CliRunner = async ({ args }) => {
    expect(args.slice(5, 8)).toEqual(['--security-opt=no-new-privileges:true', '--read-only', '--network=bridge']);
    return { exitCode: 0, stdout: '', stderr: '', truncated: false };
  };
  await executeCli({ ...service, cliRunner, containerReadOnly: true }, { ...req, readOnly: false });
  await executeCli({ ...service, cliRunner }, { ...req, readOnly: true });
});

it('runs a local tool in the staged directory and removes it even on failure', async () => {
  const service = resolveKeyring({ services: [{ id: 'cli', kind: 'cli', binary: '/bin/cat', allowBundle: true }] }, env).get('cli');
  const req = action({ ...cli('input'), bundle: [{ path: 'input', content: 'from the bundle' }] });
  if (service?.kind !== 'cli' || req.carrier !== 'cli') throw Error('WRONG_SERVICE');
  expect((await executeCli(service, req)).stdout).toBe('from the bundle');
  let cwd = '';
  await expect(executeCli({ ...service, cliRunner: async input => {
    cwd = input.cwd!;
    expect(existsSync(join(cwd, 'input'))).toBe(true);
    throw Error('RUN_FAILED');
  } }, req)).rejects.toThrow('RUN_FAILED');
  expect(cwd).toBeTruthy();
  expect(existsSync(cwd)).toBe(false);
});

it('enforces SSH host pins and CLI env injection without returning host credentials', async ctx => {
  const { gateway } = setup(ctx, { sshRunner: async req => {
    expect(req.hostKey).toBe('ssh-ed25519 test');
    return { exitCode: 0, output: req.privateKey! };
  }, cliRunner: async req => {
    expect(req.env.SERVICE_KEY).toBe(env.ENV_SECRET);
    return { exitCode: 0, stdout: req.env.SERVICE_KEY, stderr: '', truncated: false };
  } });
  expect(await gateway.dispatch(owner, 's', ssh('uptime'))).toMatchObject({ data: { exitCode: 0, output: '[redacted]' } });
  expect(await gateway.dispatch(owner, 's', cli('show'))).toMatchObject({ data: { stdout: '[redacted]' } });
  expect(await gateway.dispatch(owner, 's', action({ ...cli('show'), env: { SERVICE_KEY: 'override' } })))
    .toMatchObject({ tier: 'DENY' });
});

it('rejects caller-defined reconciliation and invalid precheck pointers', async ctx => {
  const { gateway } = setup(ctx);
  const read = { carrier: 'http', serviceId: 'api', path: '/state' } as const;
  expect(gatewayCallMetaSchema.safeParse({ reconcile: { ...read, successValues: [true] } }).success).toBe(false);
  expect(await gateway.dispatch(owner, 's', merge, { precheck: { ...read, jsonPointer: '/~' } }))
    .toMatchObject({ reason: 'INVALID_REQUEST', issues: [{ path: 'meta.precheck.jsonPointer' }] });
});

it('blocks a new ancestor hold between approval and commit', async ctx => {
  const fetch = vi.fn(async () => Response.json({}));
  let held = false;
  const { gateway } = setup(ctx, { fetch, killSwitch: { assertNotHeld(scope) {
    if (held && scope.includes('app')) throw Error('PROTECTION_HELD');
    return 0;
  } } });
  const p = await propose(gateway);
  const grant = await approve(gateway, p);
  held = true;
  expect((await gateway.commit(p.id, grant)).status).toBe('stale');
  expect(fetch).not.toHaveBeenCalled();
  expect(await gateway.dispatch(owner, 's', http('POST'), { targetScope: 'other' })).toMatchObject({ tier: 'DENY' });
});

it('never repeats an ambiguous send or accepts caller-defined evidence after restart', async ctx => {
  const fetch = vi.fn(async () => {
    events.push('send');
    throw Error('transport ' + env.WRITE_TOKEN);
  });
  const { gateway, options, events } = setup(ctx, { fetch });
  const p = await propose(gateway);
  const grant = await approve(gateway, p);
  const first = await gateway.commit(p.id, grant);
  expect(first.status).toBe('unknown');
  expect(gateway.sessionReadMark('session')).toBeUndefined();
  expect(events).toEqual(['prepare', 'mark', 'send']);
  const restarted = new RatchetGateway(options);
  expect(await restarted.commit(p.id, grant)).toEqual(first);
  expect(await restarted.reconcile(p.effectId)).toEqual(first);
  expect(await gateway.receipt(p.id)).toEqual(first);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(events).toEqual(['prepare', 'mark', 'send']);
});

it('serializes voting across instances and releases the key after a failed vote', async ctx => {
  const { options, dir } = setup(ctx);
  const peer = new Seals(dir, signingKey);
  const order: number[] = [];
  const first = options.seals.voting('one', async () => {
    order.push(1);
    await peer.voting('two', async () => { order.push(2); });
    throw Error('FAILED');
  });
  const second = peer.voting('one', async () => { order.push(3); });
  await expect(first).rejects.toThrow('FAILED');
  await second;
  expect(order).toEqual([1, 2, 3]);
});

it('renders mechanical cards that omit body secrets, raw responses and unregistered approval instructions', async ctx => {
  const { gateway } = setup(ctx, { fetch: async () => Response.json({ error: 'never-print', secret: 'sensitive' }, { status: 403 }) });
  const p = await propose(gateway, { summary: 'Token=hide-this' }, http('PATCH', '/config', { body: { password: 'private-value' } }));
  const preview = renderApprovalCard(p, false, signingKey);
  expect(JSON.stringify(preview)).not.toContain('回复「同意」批准执行');
  const grant = await approve(gateway, p);
  const card = renderApprovalCard(p, true, signingKey);
  const cardProse = card.filter(part => part.kind === 'prose').map(part => part.value).join('\n');
  expect(cardProse).toContain('回复「同意」批准执行，或「拒绝」取消（可选填原因：拒绝 原因）。');
  expect(cardProse).not.toContain(p.id);
  const receipt = await gateway.commit(p.id, grant);
  expect(receipt.status).toBe('failed');
  expect(receipt.output).toEqual({ error: 'never-print', secret: '[redacted]' });
  const report = renderReceiptCard(p, receipt, signingKey);
  const reportProse = report.filter(part => part.kind === 'prose').map(part => part.value).join('\n');
  expect(reportProse).toContain('执行失败');
  expect(reportProse).toContain('httpStatus=403');
  expect(reportProse).not.toContain(p.id);
  for (const parts of [preview, card, report]) {
    expect(parts.some(part => part.kind === 'audit-signature')).toBe(true);
    for (const secret of ['hide-this', 'private-value', 'sensitive', signingKey])
      expect(JSON.stringify(parts)).not.toContain(secret);
  }
});

it('preserves large integers and resolves only own, escaped JSON pointer segments', () => {
  const doc = parseSafeJson('{"a/b":{"~":[9007199254740993]}}', { preserveUnsafeIntegersAsStrings: true });
  expect(getJsonPointer(doc, '/a~1b/~0/0')).toBe('9007199254740993');
  expect(getJsonPointer(doc, '/toString')).toBeUndefined();
  expect(() => parseSafeJson('{"__proto__":{}}')).toThrow('UNSAFE_JSON');
});

// Use the same request handlers even where the OS disallows listener creation.
async function deliver(handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>,
  url: string, authorization: string, body?: string) {
  const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {
    url, method: body ? 'POST' : 'GET', headers: { authorization },
  });
  let response: Response | undefined;
  const res = { writeHead(status: number) {
    return { end(raw: string) { response = new Response(raw, { status }); } };
  } };
  await handle(req as IncomingMessage, res as ServerResponse);
  if (!response) throw Error('MISSING_RESPONSE');
  return response;
}

it('prunes expired proposals while preserving reads and still-valid proposals', async ctx => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  ctx.onTestFinished(() => clock.mockRestore());
  const { gateway } = setup(ctx, { proposalTtlSeconds: 2 });
  await gateway.dispatch(owner, 'session', http());
  expect(gateway.sessionReadMark('session')?.pendingProposalIds).toEqual([]);
  const first = await propose(gateway);
  await gateway.dispatch(owner, 'only-pending', http('POST'));
  clock.mockReturnValue(now + 1000);
  const second = await propose(gateway);
  expect(gateway.sessionReadMark('session')?.pendingProposalIds).toEqual([first.id, second.id]);
  clock.mockReturnValue(now + 2000);
  expect(gateway.sessionReadMark('session')?.pendingProposalIds).toEqual([second.id]);
  expect(gateway.sessionReadMark('only-pending')).toBeUndefined();
  clock.mockReturnValue(now + 3000);
  expect(gateway.sessionReadMark('session')).toMatchObject({ readCount: 1, pendingProposalIds: [] });
});

it('reports outstanding proposals and confirmed mutations independently of reads through the session socket', async ctx => {
  const { gateway } = setup(ctx);
  const canceled = new Set<string>();
  const server = createGatewaySocketHandler(gateway, signingKey, {
    async cancel(_owner, _sessionId, id) { canceled.add(id); return { ok: true }; },
    isCanceled: id => canceled.has(id),
  });
  ctx.onTestFinished(() => server.clear());
  const auth = 'Bearer ' + server.issueSessionToken(owner, 'session');
  const mark = async () => (await deliver(server.handle, '/v1/read-mark', auth)).json();
  expect(await mark()).toBeNull();
  const first = await propose(gateway);
  expect((await deliver(server.handle, '/v1/cancel/' + first.id, auth, '{}')).status).toBe(200);
  expect((await mark()).pendingProposalIds).toEqual([]);
  const pending = await propose(gateway);
  const second = await propose(gateway);
  const original = gateway.sessionReadMark('session');
  expect(Object.isFrozen(original)).toBe(true);
  expect(Object.isFrozen(original?.pendingProposalIds)).toBe(true);
  expect(await mark()).toEqual({ sessionId: 'session', readCount: 0, lastReadAt: '', maxTaintLevel: 'public',
    pendingProposalIds: [pending.id, second.id] });
  expect((await deliver(server.handle, '/v1/cancel/' + pending.id, auth, '{}')).status).toBe(200);
  expect((await mark()).pendingProposalIds).toEqual([second.id]);
  const rejected = await propose(gateway);
  await gateway.rejectVote(rejected.id, 'one');
  expect((await mark()).pendingProposalIds).toEqual([second.id]);
  const receipt = await gateway.commit(second.id, await approve(gateway, second));
  expect(receipt.status).toBe('confirmed');
  expect(await mark()).toEqual({ sessionId: 'session', readCount: 0, lastReadAt: '', maxTaintLevel: 'public',
    pendingProposalIds: [], lastConfirmedMutationAt: receipt.executedAt, lastConfirmedProposalId: second.id });
  expect(original?.pendingProposalIds).toEqual([first.id, pending.id, second.id]);
  await gateway.dispatch(owner, 'session', http());
  expect(await mark()).toMatchObject({ readCount: 1, lastConfirmedProposalId: second.id });
  const edit = await gateway.dispatch(owner, 'session', git({ action: 'open_mr', sourceBranch: 'dev',
    targetBranch: 'main', title: 'change' }));
  expect(edit).toMatchObject({ outcome: 'executed', tier: 'AUTO', read: false, status: 200 });
  expect(await mark()).toMatchObject({ readCount: 1, pendingProposalIds: [], lastConfirmedProposalId: second.id });
  const branch = await gateway.dispatch(owner, 'session', git({ action: 'create_branch', branch: 'detent/fix', ref: 'dev' }));
  expect(branch).toMatchObject({ outcome: 'executed', tier: 'AUTO', read: false, status: 200 });
  expect(await gateway.dispatch(owner, 'session', push('detent/../main', false, 'src/app.py'))).toMatchObject({ outcome: 'gated' });
  expect(await gateway.dispatch(owner, 'session', push('detent/fix', true, 'src/app.py'))).toMatchObject({ outcome: 'gated' });
  expect(await gateway.dispatch(owner, 'session', git({ action: 'create_branch', branch: 'release/v1.0.0', ref: 'main' }))).toMatchObject({ outcome: 'gated' });
  expect(await mark()).toMatchObject({ readCount: 1, lastConfirmedProposalId: second.id });
  expect(gateway.sessionReadMark('other')).toBeUndefined();
});

it('binds Lab routes to an immutable owner and session and isolates receipts after revocation', async ctx => {
  const { gateway } = setup(ctx);
  const server = createGatewaySocketHandler(gateway, signingKey);
  try {
    const copy = { ...owner };
    const token = server.issueSessionToken(copy, 'bound');
    copy.speakerId = 'changed';
    const other = server.issueSessionToken(owner, 'other');
    async function request(path: string, bearer: string, body?: unknown) {
      const result = await deliver(server.handle, '/v1/' + path, 'Bearer ' + bearer, JSON.stringify(body));
      return { status: result.status, data: await result.json() };
    }
    expect((await request('services', token)).status).toBe(200);
    const schema = await request('schema', token);
    expect(schema.status).toBe(200);
    expect(schema.data).toHaveProperty('request');
    expect(schema.data).toHaveProperty('meta');
    expect(schema.data).not.toHaveProperty('watch');
    expect(schema.data).toHaveProperty('governance');
    const bad = await request('dispatch', token, { owner: copy, sessionId: 'other', request: http(), extraSecret: 'do-not-echo' });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toBe('INVALID_REQUEST');
    expect(Array.isArray(bad.data.issues) && bad.data.issues.length > 0).toBe(true);
    expect(JSON.stringify(bad.data)).not.toContain('do-not-echo');
    const invalid = await request('dispatch', token, { request: merge, meta: { reconcile: {
      carrier: 'http', serviceId: 'git', path: '/state', matchPointer: '/state', successValues: ['merged'] } } });
    expect(invalid).toMatchObject({ status: 400, data: { error: 'INVALID_REQUEST',
      issues: [{ path: 'meta', code: 'unrecognized_keys', message: 'Unexpected field' }] } });
    expect((await request('dispatch', token, { request: http() })).status).toBe(200);
    expect((await request('read-mark', token)).data).toMatchObject({ sessionId: 'bound', readCount: 1 });
    expect((await request('read-mark', other)).data).toBeNull();
    const { proposal } = (await request('dispatch', token, { request: http('POST') })).data;
    expect(proposal.owner).toEqual(owner);
    expect(await request('receipt/' + proposal.id, token)).toEqual({ status: 200, data: {
      proposalId: proposal.id, status: 'waiting', project: proposal.project, resourceScope: proposal.resourceScope,
    } });
    expect(await request('cancel/' + proposal.id, token, {})).toEqual({ status: 400, data: { error: 'CANCEL_UNSUPPORTED' } });
    await gateway.commit(proposal.id, await approve(gateway, proposal));
    expect((await request('receipt/' + proposal.id, token)).data.status).toBe('confirmed');
    expect((await request('receipt/' + proposal.id, other)).status).toBe(404);
    server.revokeSessionToken(token);
    expect((await request('services', token)).status).toBe(401);
  } finally { server.clear(); }
});

it('shares receipt reads only inside the same session and thread while keeping cancellation owner-only', async ctx => {
  const { gateway } = setup(ctx);
  const p = await propose(gateway);
  const peer = { ...owner, projectId: String(owner.projectId), speakerId: 'bob' };
  const cancel = vi.fn(), list = vi.fn(async () => [{ proposalId: p.id }]);
  const shared = createGatewaySocketHandler(gateway, signingKey, { cancel, list }, true);
  const personal = createGatewaySocketHandler(gateway, signingKey);
  const auth = (who: Partition, session = 'session', server = shared) => 'Bearer ' + server.issueSessionToken(who, session);
  const path = '/v1/receipt/' + p.id;
  const get = (who: Partition, session = 'session') => deliver(shared.handle, path, auth(who, session));
  expect((await get(peer)).status).toBe(200);
  expect((await get(peer, 'other')).status).toBe(404);
  expect((await deliver(personal.handle, path, auth({ ...owner, speakerId: 'bob' }, 'session', personal))).status).toBe(404);
  expect(await (await deliver(shared.handle, '/v1/receipts', auth(peer))).json()).toEqual([{ proposalId: p.id }]);
  expect(list).toHaveBeenCalledWith(peer, 'session');
  for (const patch of [{ channel: 'cli' }, { permissionDomain: 'other' }, { projectId: 9 }, { topic: 'mr' },
    { threadScope: 'other' }, { audience: 'confidential' as const }, { internal: false }])
    expect((await get({ ...peer, ...patch })).status).toBe(404);
  for (const token of [auth(peer), auth(owner, 'other')])
    expect((await deliver(shared.handle, '/v1/cancel/' + p.id, token, '{}')).status).toBe(404);
  expect(cancel).not.toHaveBeenCalled();
  await gateway.commit(p.id, await approve(gateway, p));
  expect(await (await get(peer)).json()).toMatchObject({ proposalId: p.id, status: 'confirmed' });
  for (const channel of ['schedule', 'webhook']) {
    const proposal = { ...p, owner: { ...owner, channel } };
    const isolated = createGatewaySocketHandler({ proposal: () => proposal } as unknown as GatewayService,
      signingKey, undefined, true);
    expect((await deliver(isolated.handle, path, auth({ ...peer, channel }, 'session', isolated))).status).toBe(404);
  }
  const sessionless = createGatewaySocketHandler({
    proposal: () => ({ ...p, sessionId: undefined }), receipt: () => undefined,
  } as unknown as GatewayService, signingKey, undefined, true);
  expect((await deliver(sessionless.handle, path, auth(peer, 'session', sessionless))).status).toBe(404);
  expect((await deliver(sessionless.handle, path, auth(owner, 'other', sessionless))).status).toBe(200);
});

it('exposes only the exact GET health probe without gateway authentication', async ctx => {
  const handle = createGatewayRpcHandler(setup(ctx).gateway, signingKey);
  const health = await deliver(handle, '/healthz', '');
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({ ok: true });
  for (const path of ['/rpc', '/proposals/D-1234ABCD/reject']) {
    expect((await deliver(handle, path, '', '{}')).status).toBe(403);
    expect((await deliver(handle, path, 'Bearer invalid', '{}')).status).toBe(403);
    expect((await deliver(handle, path, '')).status).toBe(404);
  }
  expect((await deliver(handle, '/healthz', '', '{}')).status).toBe(404);
  expect((await deliver(handle, '/healthz?extra', '')).status).toBe(404);
});

it('round-trips trusted RPC including optional values and verified approval methods', async ctx => {
  const { gateway, options: { seals } } = setup(ctx);
  const handle = createGatewayRpcHandler(gateway, signingKey);
  const server = { url: 'http://127.0.0.1' };
  const transport: typeof fetch = async (url, init) => deliver(handle, new URL(String(url)).pathname,
    new Headers(init?.headers).get('authorization') ?? '', String(init?.body));
  vi.stubGlobal('fetch', transport);
  try {
    const client = createGatewayClient(server.url, signingKey);
    const rejected = await propose(client);
    await client.rejectVote(rejected.id, 'one');
    await expect(client.authorizeVote(rejected.id, 'one/1')).rejects.toThrow('ALREADY_REJECTED');
    const path = '/proposals/' + rejected.id + '/reject';
    const body = JSON.stringify({ approver: 'one' });
    expect((await deliver(handle, path, '', body)).status).toBe(403);
    expect((await deliver(handle, path, 'Bearer ' + signingKey, body)).status).toBe(200);
    const explained = await propose(client);
    await expect(client.rejectVote(explained.id, 'one', 'x'.repeat(513))).rejects.toThrow();
    const reason = 'x'.repeat(512);
    await client.rejectVote(explained.id, 'one', reason);
    expect(await seals.getAsync(explained.id + '.rejected')).toMatchObject({ reason });
    const viaRoute = await propose(client);
    const reject = (reason: string) => deliver(handle, '/proposals/' + viaRoute.id + '/reject',
      'Bearer ' + signingKey, JSON.stringify({ approver: 'one', reason }));
    expect((await reject('')).status).toBe(400);
    expect((await reject('wrong scope')).status).toBe(200);
    expect(await seals.getAsync(viaRoute.id + '.rejected')).toMatchObject({ reason: 'wrong scope' });
    const invalid = createGatewayClient(server.url, signingKey + 'x');
    await expect(invalid.listServices(owner)).rejects.toThrow('FORBIDDEN');
    expect(await client.hubInfo()).toEqual(await gateway.hubInfo());
    const p = await propose(client);
    expect(await client.thread(p.id)).toBeUndefined();
    expect(await client.proposal(p.id)).toEqual(p);
    const grantId = await approve(client, p);
    expect(await client.bound(p.id)).toBe(true);
    expect(await client.voted(p.id)).toBe(true);
    expect(await client.votes(p.id)).toHaveLength(1);
    expect(await client.commit(p.id, grantId)).toEqual(await client.receipt(p.id));
  } finally { vi.unstubAllGlobals(); }
});

async function listenLocally<T>(ctx: TestContext, server: Promise<T>) {
  try { return await server; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM' && (error as NodeJS.ErrnoException).syscall === 'listen')
      ctx.skip('Sandbox does not permit local listeners');
    throw error;
  }
}

it('creates a 0600 Unix socket and accepts an authenticated HTTP request', async ctx => {
  const { gateway, dir } = setup(ctx);
  const socketPath = join(dir, 'lab.sock');
  const server = await listenLocally(ctx, startGatewaySocketServer({ gateway, signingKey, socketPath }));
  try {
    expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    const token = server.issueSessionToken(owner, 'bound');
    const response = await new Promise<number | undefined>((resolve, reject) => {
      socketRequest({ socketPath, path: '/v1/services', headers: { authorization: 'Bearer ' + token }, agent: false }, res => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject).end();
    });
    expect(response).toBe(200);
  } finally { await server.close(); }
});

it('serves the gateway client over a loopback HTTP connection', async ctx => {
  const { gateway } = setup(ctx);
  const server = await listenLocally(ctx, createGatewayServer(gateway, signingKey));
  try {
    const client = createGatewayClient(server.url, signingKey);
    expect(await client.hubInfo()).toEqual(await gateway.hubInfo());
  } finally { server.close(); }
});

it('never consults a write credential on an AUTO read, including a custom transport', async ctx => {
  const services = new Map(keyring);
  const api = { ...keyring.get('api')! };
  const touched = vi.fn(() => { throw Error('WRITE_AUTH_READ'); });
  Object.defineProperty(api, 'writeAuth', { enumerable: true, get: touched });
  services.set('api', api);
  const { gateway } = setup(ctx, { keyring: services });
  expect(await gateway.dispatch(owner, 's', http())).toMatchObject({ status: 200 });
  expect(touched).not.toHaveBeenCalled();
});

it('does not send when the durable mark loses its acknowledgement', async ctx => {
  const send = vi.fn(async () => Response.json({}));
  const { gateway, ledger, events } = setup(ctx, { fetch: send });
  const mark = ledger.markMayHaveApplied;
  ledger.markMayHaveApplied = async (...args) => { await mark(...args); throw Error('LOST_ACK'); };
  const p = await propose(gateway);
  const grant = await approve(gateway, p);
  expect((await gateway.commit(p.id, grant)).status).toBe('unknown');
  expect((await gateway.commit(p.id, grant)).status).toBe('unknown');
  expect(events).toEqual(['prepare', 'mark']);
  expect(send).not.toHaveBeenCalled();
});

it('serializes concurrent commits and recovers a committed receipt after a lost settlement acknowledgement', async ctx => {
  const send = vi.fn(async () => Response.json({ accepted: true }));
  const { gateway, ledger } = setup(ctx, { fetch: send });
  const settle = ledger.settleAttempt;
  ledger.settleAttempt = async (...args) => { await settle(...args); throw Error('LOST_ACK'); };
  const p = await propose(gateway);
  const grant = await approve(gateway, p);
  const [first, second] = await Promise.all([gateway.commit(p.id, grant), gateway.commit(p.id, grant)]);
  expect(first.status).toBe('confirmed');
  expect(second).toEqual(first);
  expect(send).toHaveBeenCalledTimes(1);
});

it('runs a real pinned executable with only its configured environment and bounds after redaction', async ctx => {
  const registry = resolveKeyring({ services: [{ id: 'cli', kind: 'cli', binary: '/usr/bin/printenv',
    envSecrets: { SERVICE_KEY: 'ENV_SECRET' }, access: 'read',
    maxOutputBytes: 10 }] }, env);
  const { gateway } = setup(ctx, { keyring: registry });
  expect(await gateway.dispatch(owner, 's', cli('SERVICE_KEY'))).toMatchObject({
    outcome: 'executed', status: 200, truncated: true, data: { stdout: '[redacted]', exitCode: 0 },
  });
});

it('uses the configured issuer, consumes a temporary SSH identity, and redacts both output fields', async ctx => {
  const registry = resolveKeyring({ services: [
    { kind: 'http', id: 'issuer', origin: root, read: { kind: 'bearer', tokenEnv: 'READ_TOKEN' } },
    { kind: 'ssh', id: 'ssh', host: 'target', hostKey: 'ssh-ed25519 test', access: 'read', auth: {
      kind: 'http-minted-ephemeral', issuerServiceId: 'issuer', mintPath: '/credential', usernamePath: '/id',
      bodyTemplate: { asset: '{assetId}' } } },
  ] }, env);
  const { gateway } = setup(ctx, { keyring: registry, fetch: async (_, init) => {
    expect(JSON.parse(String(init?.body))).toEqual({ asset: 'asset-3' });
    return Response.json({ id: 'temporary-user', password: 'temporary-pass' });
  }, sshRunner: async req => {
    expect(req.username).toBe('temporary-user');
    expect(req.password).toBe('temporary-pass');
    return { exitCode: 0, output: req.username + '/' + req.password };
  } });
  const result = await gateway.dispatch(owner, 's', ssh('uptime', { assetId: 'asset-3' }));
  expect(result).toMatchObject({ outcome: 'executed', data: { exitCode: 0, output: '[redacted]/[redacted]' } });
});

it('returns allowlisted redacted response headers including ETag on AUTO HTTP reads', async ctx => {
  const { gateway } = setup(ctx, { fetch: async () => new Response(JSON.stringify({ ok: true }), {
    headers: { etag: '"rev-7"', 'content-type': 'application/json', 'x-secret': 'never', 'set-cookie': 'sid=1', 'x-total': env.READ_TOKEN },
  }) });
  const res = await gateway.dispatch(owner, 's', http());
  expect(res).toMatchObject({ outcome: 'executed', read: true, status: 200,
    headers: { etag: '"rev-7"', 'content-type': 'application/json', 'x-total': '[redacted]' } });
  if (res.outcome === 'executed') {
    expect(res.headers).not.toHaveProperty('x-secret');
    expect(res.headers).not.toHaveProperty('set-cookie');
  }
});

it('allows metadata but reserves signing and authentication headers', () => {
  const check = (name: string) => classify(http('GET', '/', { headers: { [name]: 'x' } }));
  for (const key of ['x-amz-meta-tag', 'x-amz-acl']) expect(check(key).read).toBe(true);
  for (const key of ['security-token', 'date', 'content-sha256', 'credential', 'signature', 'algorithm', 'signedheaders', 'expires'])
    expect(check('X-Amz-' + key).reason).toBe('HEADER_DENIED');
});

it('seals a rejection after a partial vote against human and delegated approvals across restarts', async ctx => {
  const { gateway, options } = setup(ctx);
  const p = await propose(gateway, { environment: 'prod' });
  await gateway.bind(p.id, owner, 'thread', 3);
  expect(await gateway.authorizeVote(p.id, 'one/1')).toEqual({ ready: false, approvedCount: 1, requiredCount: 2 });
  await expect(gateway.rejectVote(p.id, 'other')).rejects.toThrow('INELIGIBLE');
  await gateway.rejectVote(p.id, 'two');
  const restarted = new RatchetGateway(options);
  await restarted.rejectVote(p.id, 'two');
  await expect(restarted.authorizeVote(p.id, 'two/2')).rejects.toThrow('ALREADY_REJECTED');
  expect(await gateway.voted(p.id)).toBe(false);
  const another = await propose(gateway);
  await gateway.bind(another.id, owner, 'thread', 4);
  await gateway.authorizeVote(another.id, 'one/3');
  await expect(gateway.rejectVote(another.id, 'two')).rejects.toThrow('ALREADY_AUTHORIZED');
});

it('accepts boolean webhook event maps without a hardcoded key allowlist', () => {
  expect(gatewayActionRequestSchema.safeParse({
    carrier: 'git', serviceId: 'gitlab', action: 'configure_webhook', repo: 1,
    url: 'https://example.org/hook', events: { note_events: true, pipeline_events: true, custom_events: false },
  }).success).toBe(true);
  expect(gatewayActionRequestSchema.safeParse({
    carrier: 'git', serviceId: 'gitlab', action: 'configure_webhook', repo: 1,
    url: 'https://example.org/hook', events: { note_events: 'yes' },
  }).success).toBe(false);
});

it('preserves literal XML across chunks of a fence nested in a quoted list', async ctx => {
  const { gateway } = setup(ctx);
  const plan = ['# Review', '> - ~~~~xml', '>   ' + 'x'.repeat(31_980), '>   ~~~',
    '>   <tag>keep</tag>', '>   ~~~~', 'After'].join('\n');
  const p = await propose(gateway, {}, action({ carrier: 'plan', serviceId: 'plan', plan }));
  const parts = renderApprovalCard(p, true, signingKey).filter(part => part.kind === 'prose');
  expect(parts.some(part => part.value.includes('<tag>keep</tag>'))).toBe(true);
  expect(parts.at(-1)?.value).toContain('After');
});

it('checks merge paths page by page and stops fetching jobs once all required jobs passed', async ctx => {
  const diff = { new_path: 'src/a', old_path: 'src/b' };
  const pages: string[] = [];
  let next = '2', first = diff;
  const { gateway } = setup(ctx, { deferAutoApprove: true, currentHub: () => snapshot([mergeRule]),
    fetch: async url => {
      const { pathname, searchParams } = new URL(String(url));
      const page = searchParams.get('page');
      if (page) pages.push(pathname.split('/').at(-1) + page);
      if (pathname.endsWith('/jobs')) return Response.json([{ name: 'build', status: 'success' }],
        { headers: { 'x-next-page': '2' } });
      if (pathname.endsWith('/diffs')) return page === '1'
        ? Response.json([first], { headers: { 'x-next-page': next } }) : Response.json([diff]);
      if (pathname.endsWith('/pipelines/11')) return Response.json({ id: 11, status: 'success', sha });
      return Response.json({ sha, state: 'opened', source_branch: 'dev', target_branch: 'main',
        source_project_id: 7, target_project_id: 7, head_pipeline: { id: 11 } });
    } });
  expect((await propose(gateway, {}, merge)).autoApproveEligible).toBe(true);
  expect(pages.splice(0)).toEqual(['jobs1', 'diffs1', 'diffs2']);
  next = '3';
  expect((await propose(gateway, {}, merge)).autoApproveEligible).toBe(false);
  expect(pages.splice(0)).toEqual(['jobs1', 'diffs1']);
  next = '2';
  first = { ...diff, old_path: 'private/key' };
  expect((await propose(gateway, {}, merge)).autoApproveEligible).toBe(false);
  expect(pages).toEqual(['jobs1', 'diffs1']);
});

it('rechecks live jobs before issuing a grant even immediately after dispatch', async ctx => {
  let jobs = 0, writes = 0;
  const { gateway } = setup(ctx, { currentHub: () => snapshot([mergeRule]), fetch: async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === 'PUT') { writes++; return Response.json({ state: 'merged' }); }
    if (path.endsWith('/jobs')) return Response.json([{ name: 'build', status: ++jobs === 1 ? 'success' : 'failed' }]);
    if (path.endsWith('/diffs')) return Response.json([{ new_path: 'src/file', old_path: 'src/old' }]);
    if (path.endsWith('/pipelines/11')) return Response.json({ id: 11, status: 'success', sha });
    return Response.json({ sha, state: 'opened', has_conflicts: false, source_branch: 'dev', target_branch: 'main',
      source_project_id: 7, target_project_id: 7, head_pipeline: { id: 11 } });
  } });
  const result = await gateway.dispatch(owner, 'session', merge);
  expect(result).toMatchObject({ outcome: 'gated', proposal: { autoApproveEligible: true } });
  expect(result).not.toHaveProperty('autoApproved');
  expect(jobs).toBe(2);
  expect(writes).toBe(0);
});

it('rejects removed authorizeAutoReview RPC calls', async ctx => {
  const { gateway } = setup(ctx);
  const handle = createGatewayRpcHandler(gateway, signingKey);
  const p = await propose(gateway);
  const res = await deliver(handle, '/rpc', 'Bearer ' + signingKey,
    JSON.stringify({ method: 'authorizeAutoReview', args: [p.id, 'jev:one'] }));
  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ ok: false, code: 'UNKNOWN_METHOD' });
});

it('runs any SSH or CLI command on access=read, gates access=write without DENY, and defaults SQL SSL to CA-less TLS', () => {
  for (const cmd of ['uptime', 'systemctl status kafka && ps aux | grep kafka | head', 'kafka-consumer-groups.sh --describe --all-groups'])
    expect(classify(ssh(cmd)).tier).toBe('AUTO');
  expect(classify(cli('get', 'pods', '--output=json')).tier).toBe('AUTO');
  const writeSsh = resolveKeyring({ services: [{ kind: 'ssh', id: 'ssh', host: 'target', access: 'write',
    auth: { kind: 'static-key', privateKeyEnv: 'SSH_KEY', usernameEnv: 'DB_USER' } }] }, env).get('ssh')!;
  expect(classifyRequest({ service: writeSsh, owner, request: ssh('systemctl restart kafka') }).tier).toBe('GATED');
  expect(classifyRequest({ service: writeSsh, owner, request: ssh('uptime', { readOnly: true }) }).tier).toBe('GATED');
  expect(resolveSqlSsl({ host: 'db', port: 3306 })).toEqual({ minVersion: 'TLSv1.2', rejectUnauthorized: false, verifyIdentity: false });
  expect(resolveSqlSsl({ host: 'db', port: 3306, ca: 'cert' })).toEqual({ minVersion: 'TLSv1.2', ca: 'cert', rejectUnauthorized: true, verifyIdentity: true });
  expect(resolveSqlSsl({ host: 'db', port: 3306, requireTls: true })).toEqual({ minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true });
});

it('requires rootOwners for all hub repo git mutations even when environment is prod', async ctx => {
  const { gateway } = setup(ctx, { hubRepoIds: [7], defaultRootOwners: ['root'],
    currentHub: () => ({ ...snapshot(), rootOwners: ['root'] }) });
  const branch = await propose(gateway, { project: 'app', environment: 'prod' },
    { carrier: 'git', serviceId: 'git', repo: 7, action: 'create_branch', branch: 'detent/skill', ref: 'main' });
  expect(branch.eligibleApprovers).toEqual(['root']);
  const mr = await propose(gateway, { project: 'app', environment: 'prod' },
    { carrier: 'git', serviceId: 'git', repo: 7, action: 'open_mr', sourceBranch: 'detent/skill', targetBranch: 'main', title: 'skill', description: '' });
  expect(mr.eligibleApprovers).toEqual(['root']);
});

it('blocks AUTO work-branch git writes when the kill switch is held', async ctx => {
  const { gateway } = setup(ctx, { killSwitch: { assertNotHeld() { throw Error('PROTECTION_HELD'); } } });
  expect(await gateway.dispatch(owner, 's', git({ action: 'create_branch', branch: 'detent/fix', ref: 'dev' })))
    .toMatchObject({ outcome: 'denied', reason: 'PROTECTION_HELD' });
});

it('preserves exitCode and redacted output on AUTO and GATED SSH/CLI without unknown deadlock', async ctx => {
  const writeKeyring = resolveKeyring({ services: defaultServices.map(service =>
    service.kind === 'ssh' || service.kind === 'cli' ? { ...service, access: 'write' as const } : service) }, env);
  for (const exitCode of [0, 3, 255]) {
    const sshRunner = vi.fn(async () => ({ exitCode, output: `out-${exitCode} ${env.SSH_KEY}` }));
    const cliRunner = vi.fn<CliRunner>(async () => ({ exitCode, stdout: `stdout-${exitCode} ${env.ENV_SECRET}`, stderr: `stderr-${exitCode} ${env.ENV_SECRET}`, truncated: false }));
    const autoGw = setup(ctx, { sshRunner, cliRunner }).gateway;
    expect(await autoGw.dispatch(owner, 's', ssh('kafka-consumer-groups.sh --describe'))).toMatchObject({
      outcome: 'executed', tier: 'AUTO', read: true, data: { exitCode, output: `out-${exitCode} [redacted]` },
    });
    expect(await autoGw.dispatch(owner, 's', cli('show'))).toMatchObject({
      outcome: 'executed', tier: 'AUTO', read: true, data: { exitCode, stdout: `stdout-${exitCode} [redacted]`, stderr: `stderr-${exitCode} [redacted]`, truncated: false },
    });
    const gatedGw = setup(ctx, { keyring: writeKeyring, sshRunner, cliRunner }).gateway;
    const pSsh = await propose(gatedGw, {}, ssh('restart'));
    const gSsh = await approve(gatedGw, pSsh);
    const rSsh = await gatedGw.commit(pSsh.id, gSsh);
    expect(rSsh).toMatchObject({ status: exitCode === 0 ? 'confirmed' : 'failed', exitCode, appliedCount: exitCode === 0 ? 1 : 0, output: { exitCode, output: `out-${exitCode} [redacted]` } });
    expect(await gatedGw.commit(pSsh.id, gSsh)).toEqual(rSsh);
    const pCli = await propose(gatedGw, {}, cli('set'));
    const gCli = await approve(gatedGw, pCli, 'one/2');
    const rCli = await gatedGw.commit(pCli.id, gCli);
    expect(rCli).toMatchObject({ status: exitCode === 0 ? 'confirmed' : 'failed', exitCode, appliedCount: exitCode === 0 ? 1 : 0 });
  }
});

it('renders simple approval and receipt cards with redacted output and no required short code', async ctx => {
  const writeKeyring = resolveKeyring({ services: defaultServices.map(service =>
    service.kind === 'ssh' ? { ...service, access: 'write' as const } : service) }, env);
  const { gateway } = setup(ctx, { keyring: writeKeyring, sshRunner: async () => ({ exitCode: 3, output: `${env.SSH_KEY}\n` + 'a'.repeat(4200) }) });
  const p = await propose(gateway, {}, ssh('systemctl status kafka'));
  const approvalText = renderApprovalCard(p, true, signingKey).map(part => part.value).join('\n');
  expect(approvalText).toContain('同意');
  expect(approvalText).not.toContain('同意 ' + p.id);
  const g = await approve(gateway, p);
  const failed = await gateway.commit(p.id, g);
  const prose = renderReceiptCard(p, failed, signingKey).filter(part => part.kind === 'prose').map(part => part.value).join('\n');
  expect(prose).toContain('执行失败');
  expect(prose).toContain('exitCode=3');
  expect(prose).not.toContain(p.id);
  expect(prose).not.toContain(env.SSH_KEY);
  expect(prose).toContain('[redacted]');
});

it('classifies using the current access mode after awaiting hub state', async ctx => {
  const services = new Map(keyring);
  const cliRunner = vi.fn();
  const { gateway } = setup(ctx, { keyring: services, cliRunner, currentHub: async () => {
    services.set('cli', resolveKeyring({ services: [{ ...defaultServices[4], access: 'write' }] }, env).get('cli')!);
    return snapshot();
  } });
  expect(await gateway.dispatch(owner, 's', cli('set'))).toMatchObject({ outcome: 'gated' });
  expect(cliRunner).not.toHaveBeenCalled();
});

it('redacts old and new identities across in-flight keyring reloads', async ctx => {
  const services = new Map(keyring);
  let token = 'OLD_IDENTITY';
  const reload = () => services.set('cli', resolveKeyring({ services: [defaultServices[4]] },
    { ...env, ENV_SECRET: token }).get('cli')!);
  reload();
  const { gateway } = setup(ctx, { keyring: services, fetch: async () => {
    const old = token;
    token += '_NEXT';
    reload();
    return Response.json({ text: old + ' ' + token }, { headers: { etag: old } });
  } });
  const clean = { text: '[redacted] [redacted]' };
  expect(await gateway.dispatch(owner, 's', http())).toMatchObject({ data: clean, headers: { etag: '[redacted]' } });
  const proposal = await propose(gateway);
  const grant = await approve(gateway, proposal);
  expect(await gateway.commit(proposal.id, grant)).toMatchObject({ status: 'confirmed', output: clean });
  expect(await gateway.receipt(proposal.id)).toMatchObject({ output: clean });
});

it('avoids redundant seal reads and recomputes policyDigest when hub revision or keyring changes', async ctx => {
  let revision = sha;
  const keyring = new Map(resolveKeyring({ services: defaultServices }, env));
  const { gateway, options } = setup(ctx, { keyring, currentHub: () => ({ ...snapshot(), revision }) });
  const getSpy = vi.spyOn(options.seals, 'getAsync');
  const findSpy = vi.spyOn(options.seals, 'findAsync');
  const hasSpy = vi.spyOn(options.seals, 'hasAsync');

  const first = await gateway.dispatch(owner, 's', merge);
  expect(first.outcome).toBe('gated');
  if (first.outcome !== 'gated') throw Error('expected gated');
  expect(getSpy).not.toHaveBeenCalled();
  expect(hasSpy).not.toHaveBeenCalled();

  const second = await gateway.dispatch(owner, 's', merge);
  expect(second.outcome).toBe('gated');
  if (second.outcome !== 'gated') throw Error('expected gated');
  expect(second.proposal.policyDigest).toBe(first.proposal.policyDigest);

  // In-place keyring reload (SIGHUP) must invalidate policyDigest even on the same hub revision.
  const currentGit = keyring.get('git')!;
  keyring.set('git', { ...currentGit, level: 'restricted' });
  const reloaded = await gateway.dispatch(owner, 's', merge);
  expect(reloaded.outcome).toBe('gated');
  if (reloaded.outcome !== 'gated') throw Error('expected gated');
  expect(reloaded.proposal.policyDigest).not.toBe(first.proposal.policyDigest);

  // Changing hub revision also changes policyDigest.
  keyring.set('git', currentGit);
  revision = 'b'.repeat(40);
  const third = await gateway.dispatch(owner, 's', merge);
  expect(third.outcome).toBe('gated');
  if (third.outcome !== 'gated') throw Error('expected gated');
  expect(third.proposal.policyDigest).not.toBe(first.proposal.policyDigest);

  // receipt() checks via findAsync once without calling hasAsync first.
  expect(await gateway.receipt(first.proposal.id)).toBeUndefined();
  expect(hasSpy).not.toHaveBeenCalled();
  expect(findSpy).toHaveBeenCalledTimes(1);
});
