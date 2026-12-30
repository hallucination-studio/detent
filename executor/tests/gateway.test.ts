import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request as socketRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { expect, it, vi, type TestContext } from 'vitest';
import { ledgerFixture } from './ledger-fixture.ts';
import { renderApprovalCard, renderReceiptCard } from '../cards.ts';
import { gatewayActionRequestSchema, gatewayCallMetaSchema, hubGovernanceSchema, matchesBranchPattern, type ActionProposal, type GatewayActionRequest,
  type GatewayCallMeta, type PrecheckSpec, type ReconcileSpec, type GatewayService, type HubSnapshot, type Partition } from '../contracts.ts';
import { authorityFromVerifier } from '../gateway/authority.ts';
import { classifySqlError, resolveSqlSsl } from '../exchange/sql.ts';
import { executeHttpExchange, scrub } from '../exchange/http.ts';
import { executeCli, type CliRunner } from '../exchange/cli.ts';
import { executeGitAction } from '../gateway/git.ts';
import { classifyRequest, isRead, isStrictRead } from '../gateway/classifier.ts';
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
const keyring = resolveKeyring({ services: [
  { kind: 'http', id: 'api', origin: root, read: { kind: 'bearer', tokenEnv: 'READ_TOKEN' },
    write: { kind: 'header', headerName: 'X-Write', valueEnv: 'WRITE_TOKEN' }, denyPathPrefixes: ['/admin'],
    allowRedirects: true, allowedRedirectOrigins: ['https://redirect.example.org'] },
  { kind: 'git', id: 'git', origin: root, readTokenEnv: 'READ_TOKEN', writeTokenEnv: 'WRITE_TOKEN' },
  { kind: 'ssh', id: 'ssh', host: 'target', hostKey: 'ssh-ed25519 test',
    auth: { kind: 'static-key', privateKeyEnv: 'SSH_KEY', usernameEnv: 'DB_USER' } },
  { kind: 'sql', id: 'sql', host: 'db', database: 'reports', allowedSchemas: ['reports'],
    readUserEnv: 'DB_USER', readPasswordEnv: 'DB_PASSWORD', maxRows: 1 },
  { kind: 'cli', id: 'cli', binary: '/usr/bin/printf', allowedSubcommands: ['show', 'set'],
    envSecrets: { SERVICE_KEY: 'ENV_SECRET' }, maxOutputBytes: 64 },
] }, env);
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

it('checks audience, method, path and credential boundaries before HTTP policy', () => {
  expect(classifyRequest({ service: keyring.get('api')!, request: http(), owner: { ...owner, audience: 'public' } }))
    .toMatchObject({ tier: 'DENY', reason: 'AUDIENCE_DENIED' });
  for (const path of ['/admin/users', '/%61dmin', '/%2e%2e/file', '/a//b', '//elsewhere', '/a%00b', '/%252e%252e'])
    expect(classify(http('GET', path)).tier).toBe('DENY');
  for (const name of ['Authorization', 'X-Write', 'Host', 'Connection', 'X-Http-Method-Override'])
    expect(classify(http('GET', '/any', { headers: { [name]: 'value' } })).tier).toBe('DENY');
  for (const method of ['GET', 'HEAD']) expect(classify(http(method)).tier).toBe('AUTO');
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'])
    expect(classify(http(method, '/objects', { readOnly: true })).tier).toBe('GATED');
  expect(classify(http('GET', '/objects', { readOnly: false })).tier).toBe('GATED');
  const hub = snapshot([httpRule]);
  expect(classify(http('POST'), {}, hub).autoApproveRuleId).toBeUndefined();
  expect(classify(http('POST'), { precheck }, hub)).toMatchObject({ tier: 'GATED', autoApproveRuleId: 'limited' });
});

it('preserves trailing slashes on collection reads without allowing empty interior segments', async ctx => {
  const paths: string[] = [];
  const { gateway } = setup(ctx, { fetch: async url => {
    paths.push(new URL(String(url)).pathname);
    return Response.json([]);
  } });
  const collections = ['/items/', '/api/v1/assets/hosts/'];
  for (const path of collections)
    expect(await gateway.dispatch(owner, 's', http('GET', path))).toMatchObject({ tier: 'AUTO', status: 200 });
  for (const path of ['/items//', '/items//data/', '/items%2F/'])
    expect(await gateway.dispatch(owner, 's', http('GET', path))).toMatchObject({ tier: 'DENY', reason: 'INVALID_PATH' });
  expect(paths).toEqual(collections);
});

it('resolves only unambiguous visible repository identities as governance projects', () => {
  const hub = snapshot();
  const projects = hub.governance.projects;
  projects.app.repos = [7, 101, 'team/app'];
  projects.other = { ...projects.app, repos: [102] };
  for (const project of ['101', 'team/app.git', 'app'])
    expect(classify(merge, { project }, hub)).toMatchObject({ tier: 'GATED', project: 'app' });
  expect(classify(merge, { project: '102' }, hub).reason).toBe('PROJECT_MISMATCH');
  projects.other.repos.push(101);
  expect(classify(merge, { project: '101' }, hub).reason).toBe('PROJECT_MISMATCH');
  projects.other.audience = 'restricted';
  const check = (project: string) => classifyRequest({ service: keyring.get('api')!, request: http('POST'),
    owner: { ...owner, audience: 'confidential' }, hub, meta: { project } });
  expect(check('101')).toMatchObject({ tier: 'GATED', project: 'app' });
  expect(check('102').reason).toBe('PROJECT_MISMATCH');
});

it('denies undeclared environments only for projects in active governance', () => {
  const denied = { tier: 'DENY', reason: 'UNKNOWN_ENVIRONMENT' };
  expect(classify(http('POST'), { environment: 'production' })).toMatchObject(denied);
  expect(classify(merge, { environment: 'production' })).toMatchObject(denied);
  expect(classify(ssh('uptime'), { project: 'app', environment: 'staging' })).toMatchObject(denied);
  expect(classify(http('POST'), { environment: 'prod' }).tier).toBe('GATED');
  expect(classify(merge, { project: 'other', environment: 'staging' }).reason).toBe('PROJECT_MISMATCH');
  const hub = snapshot();
  const fromOutside = (project: string, environment: string) => classifyRequest({
    service: keyring.get('ssh')!, request: ssh('uptime'), owner: { ...owner, projectId: 99 },
    hub, meta: { project, environment },
  });
  expect(fromOutside('app', 'staging')).toMatchObject(denied);
  expect(fromOutside('unknown', 'staging').tier).toBe('AUTO');
  expect(classify(http('POST'), { environment: 'staging' }, { ...hub, isBootstrap: true }).tier).toBe('GATED');
  hub.governance.projects.app.environments = {};
  expect(fromOutside('app', 'prod')).toMatchObject(denied);
  expect(classify(ssh('uptime'), { project: 'app', environment: 'prod' }, hub)).toMatchObject(denied);
});

it('binds service environments before checking active governance and projects safe capabilities', () => {
  const services = [
    { kind: 'http', id: 'api', origin: root },
    { kind: 'ssh', id: 'ssh', host: 'target', hostKey: 'ssh-ed25519 test', readCommandPrefixes: ['uptime'],
      auth: { kind: 'static-key', privateKeyEnv: 'SSH_KEY', usernameEnv: 'DB_USER' } },
    { kind: 'cli', id: 'cli', binary: '/usr/bin/printf', readSubcommands: ['show'], allowedSubcommands: ['show', 'set'] },
  ];
  const bound = resolveKeyring({ services: services.map(s => ({ ...s, environment: 'prod' })) }, env);
  expect(listServiceSummaries(bound, owner.audience)).toMatchObject([
    { environment: 'prod', origin: root }, { environment: 'prod', readCommandPrefixes: ['uptime'] },
    { environment: 'prod', readSubcommands: ['show'], allowedSubcommands: ['show', 'set'] },
  ]);
  expect(listServiceSummaries(keyring, owner.audience)).toEqual(expect.arrayContaining([
    expect.objectContaining({ allowedSchemas: ['reports'] }),
    expect.objectContaining({ kind: 'git', provider: 'gitlab', apiPathPrefix: '/api/v4',
      workBranchPrefixes: expect.arrayContaining(['detent/']), protectedBranches: expect.arrayContaining(['main']) }),
  ]));
  for (const request of [http(), ssh('uptime'), cli('show')]) {
    const check = (meta?: GatewayCallMeta) => classifyRequest({ service: bound.get(request.serviceId)!, owner, request, hub: snapshot(), meta });
    const expected = { tier: 'AUTO', environment: 'prod', resourceScope: 'app:prod:' + request.serviceId };
    expect(check()).toMatchObject(expected);
    expect(check({ environment: 'prod' })).toMatchObject(expected);
    expect(check({ environment: 'dev' })).toMatchObject({ tier: 'DENY', reason: 'ENVIRONMENT_MISMATCH' });
  }
});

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

it('denies writes and cross-schema reads with specific SQL diagnostics', () => {
  const cases = {
    MULTIPLE_STATEMENTS: ['SELECT 1; SELECT 2', 'SHOW TABLES FROM reports; DELETE FROM t',
      'DESCRIBE reports.t; /* comment */ SELECT 2', 'SHOW TABLES; -- note\nDROP TABLE t'],
    SCHEMA_DENIED: ['SELECT * FROM private.t', 'SELECT * FROM (SELECT * FROM private.t) s',
      'WITH cte AS (SELECT id FROM private.t) SELECT * FROM cte', 'DESCRIBE private.t',
      'SHOW TABLES IN private', 'SHOW KEYS FROM t FROM private', 'SHOW CREATE TABLE private.t',
      'SHOW TABLES /* schema */ IN private; # note', 'DESCRIBE /* comment */ private.t;'],
    SQL_READ_ONLY: ['UPDATE t SET i=1', 'SELECT 1 FOR UPDATE', 'SELECT 1 FOR SHARE', 'SELECT 1 LOCK IN SHARE MODE',
      'SELECT 1 INTO OUTFILE x', 'SELECT 1 INTO @v', 'SELECT /*!50000 1 */', "SELECT GET_LOCK('a', 1)",
      'SELECT 1 UNION SELECT SLEEP(1)', "EXPLAIN SELECT LOAD_FILE('x')",
      "SELECT '/*!' AS marker /*!50000 INTO @v */", 'SHOW TABLES /*! FROM private */',
      'DESCRIBE reports.t /*!; DROP TABLE t */', 'SELECT 1 FOR /* note */ SHARE',
      'SELECT /*+ SET_VAR(sql_select_limit=100) */ 1'],
    INVALID_SQL: ['SELECT (', '/* no statement */', "SELECT 'FOR SHARE' FROM ("],
  };
  for (const [reason, statements] of Object.entries(cases)) {
    for (const stmt of statements) expect(classify(sql(stmt)), stmt).toMatchObject({ tier: 'DENY', reason });
  }
  const pg = resolveKeyring({ services: [{ kind: 'sql', id: 'pg', dialect: 'postgres', host: 'db', database: 'reports',
    allowedSchemas: ['reports'], readUserEnv: 'DB_USER', readPasswordEnv: 'DB_PASSWORD' }] }, env).get('pg')!;
  expect(classifyRequest({ service: pg, owner, request: action({ carrier: 'sql', serviceId: 'pg',
    sql: 'WITH removed AS (DELETE FROM reports.t RETURNING *) SELECT * FROM removed' }) }))
    .toMatchObject({ tier: 'DENY', reason: 'SQL_READ_ONLY' });
});

it('restricts SSH command boundaries, hosts and CLI flags', () => {
  for (const cmd of ['uptime', 'df -h', 'systemctl status unit']) expect(classify(ssh(cmd)).tier).toBe('AUTO');
  for (const cmd of ['uptimex', 'df;x', 'df && x', 'df || x', 'df | x', 'df >x', 'df >>x', 'df `x`', 'df $(x)', 'df\nx', 'df\rx']) {
    expect(classify(ssh(cmd)).tier).toBe('GATED');
    expect(classify(ssh(cmd, { readOnly: true }))).toMatchObject({ tier: 'DENY', reason: 'READ_ONLY_NOT_PERMITTED' });
  }
  expect(classify(ssh('uptime', { targetHost: 'other' })).tier).toBe('DENY');
  expect(classify(cli('show', 'config')).tier).toBe('AUTO');
  expect(classify(action({ ...cli('show'), readOnly: true })).tier).toBe('AUTO');
  for (const args of [['set'], ['show', '--exec'], ['show', '>out']]) {
    expect(classify(cli(...args)).tier).toBe('GATED');
    expect(classify(action({ ...cli(...args), readOnly: true }))).toMatchObject({ tier: 'DENY', reason: 'READ_ONLY_NOT_PERMITTED' });
  }
  expect(classify(cli('remove')).tier).toBe('DENY');
  expect(classify(cli('show', '\0')).tier).toBe('DENY');
});

it('resolves only declared global CLI flags and permits inline output formats', () => {
  const flags = { globalValueFlags: ['-n', '--namespace'], globalBooleanFlags: ['-A'] };
  const registry = resolveKeyring({ services: [
    { kind: 'cli', id: 'cli', binary: '/bin/tool', allowOutputFormatFlag: true, ...flags },
    { kind: 'cli', id: 'git_cli', binary: '/usr/bin/git' },
  ] }, env);
  expect(listServiceSummaries(registry, owner.audience)).toMatchObject([flags, {}]);
  const gitCli = registry.get('git_cli')!;
  expect(classifyRequest({ service: gitCli, owner, request: action({ carrier: 'cli', serviceId: 'git_cli', args: ['diff', '--output=json'] }) }).tier).toBe('GATED');
  const service = registry.get('cli');
  if (service?.kind !== 'cli') throw Error('WRONG_SERVICE');
  const check = (...args: string[]) => classifyRequest({ service, owner, request: cli(...args) });
  for (const args of [['-n', 'order-prod', 'get', 'pods', '-o', 'json'], ['-A', 'get', 'pods', '-o=wide'],
    ['-nprod', 'get', 'pods'], ['-Anprod', 'get', 'pods', '-o', 'json'], ['-An', 'dev', 'get'],
    ['--namespace=dev', 'get', 'pods', '--output=yaml'], ['get', '--output', 'jsonpath={.items[*].metadata.name}']])
    expect(check(...args).tier, args.join(' ')).toBe('AUTO');
  for (const args of [['--profile', 'get', 'set'], ['--', 'get'], ['-n', 'get', 'set'], ['get', '-o', '/tmp/x'],
    ['-Ax', 'get'], ['--n', 'dev', 'get'], ['-Anprod', 'set'], ['-nprod;sh', 'get'], ['-Anprod', 'get', '-f'],
    ['get', '--output=custom-columns-file=/tmp/x'], ['get', '-o', 'json', '--exec'], ['get', '--output-file=x']])
    expect(check(...args).tier, args.join(' ')).toBe('GATED');
  for (const args of [['-n'], ['-An'], ['--namespace'], ['--namespace=', 'get'], ['-n', '--', 'get']])
    expect(check(...args)).toMatchObject({ tier: 'DENY', reason: 'INVALID_CLI_REQUEST' });
  for (const flag of ['--profile', '--namespace']) {
    expect(classifyRequest({ service: { ...service, allowedSubcommands: ['get'] }, owner,
      request: cli(flag, 'get', 'delete-cluster') })).toMatchObject({ tier: 'DENY', reason: 'SUBCOMMAND_DENIED' });
  }
});

it('limits automatic SSH to complete commands when configured, including an empty list', () => {
  const service = keyring.get('ssh');
  if (service?.kind !== 'ssh') throw Error('WRONG_SERVICE');
  const exact = { ...service, readCommands: ['uptime', 'whoami'] };
  const [summary] = listServiceSummaries(new Map([['ssh', exact]]), owner.audience);
  expect(summary.readCommands).toEqual(exact.readCommands);
  expect(summary.readCommandPrefixes).toBeUndefined();
  expect(classifyRequest({ owner, service: exact, request: ssh('uptime') }).tier).toBe('AUTO');
  for (const command of ['uptime -s', 'whoami ', 'whoami\nid', 'cat file']) {
    expect(classifyRequest({ owner, service: exact, request: ssh(command) }).tier).toBe('GATED');
    expect(classifyRequest({ owner, service: exact, request: ssh(command, { readOnly: true }) }).tier).toBe('DENY');
  }
  expect(classifyRequest({ owner, service: { ...exact, readCommands: [] }, request: ssh('uptime') }).tier).toBe('GATED');
});

it('permits SSH display formats while gating file output and shell operators', () => {
  const service = keyring.get('ssh');
  if (service?.kind !== 'ssh') throw Error('WRONG_SERVICE');
  const check = (cmd: string) => classifyRequest({ owner, request: ssh(cmd),
    service: { ...service, readCommandPrefixes: ['kubectl get', 'uptime'] } });
  for (const suffix of ['-o json', '--output=json', '--output yaml'])
    expect(check('kubectl get pods ' + suffix).tier).toBe('AUTO');
  for (const cmd of ['kubectl get pods --output-file=/tmp/x', 'kubectl get pods --output /tmp/x',
    'kubectl get pods --output=json --output-dir=x', 'uptime | sh']) expect(check(cmd).tier).toBe('GATED');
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

it('separates work branches, protected branches, edits and merges', () => {
  for (const r of [push('detent/task'), git({ action: 'api_get', path: '/hooks' }),
    git({ action: 'create_branch', branch: 'detent/task', ref: 'main' }),
    git({ action: 'trigger_pipeline', ref: 'detent/task' }),
    git({ action: 'open_mr', sourceBranch: 'x', targetBranch: 'main', title: 'title' }),
    git({ action: 'update_mr', mrIid: 1, description: 'body' })]) expect(classify(r).tier).toBe('AUTO');
  for (const r of [merge, push('main'), push('detent/task', true), git({ action: 'delete_branch', branch: 'detent/task' }),
    git({ action: 'retry_pipeline', ref: 'main', pipelineId: 1 })]) expect(classify(r).tier).toBe('GATED');
  for (const branch of ['main', 'release/v2']) expect(classify(push(branch, true)).reason).toBe('FORCE_PUSH_PROTECTED');
  for (const path of ['../file', 'nested/.GiT/config']) expect(classify(push('detent/task', false, path)).tier).toBe('DENY');
  expect(classify(git({ action: 'api_get', path: '/variables' })).tier).toBe('DENY');
  expect(classify(merge, {}, snapshot([mergeRule]), [7]).autoApproveRuleId).toBeUndefined();
});

it('checks Git endpoints independently of encoded file paths and refs', () => {
  const check = (path: string) => classify(git({ action: 'api_get', path }));
  for (const path of ['/projects/7/repository/files/src%2Fadmin%2Findex.ts', '/repository/files/ansible%2Fvariables.yml',
    '/repository/branches/fix%2Frunners', '/api/v4/projects/7/repository/files/secrets/raw',
    '/projects/group%2Fadmin/repository/files/variables/blame']) expect(check(path).tier, path).toBe('AUTO');
  for (const path of ['/projects/7/variables', '/projects/7/%76ariables', '/%61dmin', '/api/v4/projects/7/secure_files'])
    expect(check(path), path).toMatchObject({ tier: 'DENY', reason: 'PATH_DENIED' });
  for (const path of ['/repository/files/src%2F.git%2Fconfig/raw', '/repository/files/a%2F..%2Fb',
    '/repository/files/%252e%252e', '/repository/files/a%2F%2Fb', '/repository/files/%xy'])
    expect(check(path), path).toMatchObject({ tier: 'DENY', reason: 'INVALID_PATH' });
});

it('limits repository payload exemptions to GitLab project and relative routes', async () => {
  const gitService = keyring.get('git');
  if (gitService?.kind !== 'git') throw Error('WRONG_SERVICE');
  const fetch = vi.fn<typeof globalThis.fetch>();
  for (const [provider, path] of [
    ['github', '/repos/repository/files/actions/secrets'],
    ['github', '/repository/files/secrets'], ['generic', '/projects/7/repository/files/secrets'],
    ['gitlab', '/groups/7/repository/files/secrets'], ['gitlab', '/api/v4/projects/7/hooks/repository/files/secrets'],
  ] as const) {
    const service = { ...gitService, provider, fetch };
    const request = git({ action: 'api_get', path });
    if (request.carrier !== 'git') throw Error('WRONG_SERVICE');
    expect(classifyRequest({ owner, service, request }), path).toMatchObject({ tier: 'DENY', reason: 'PATH_DENIED' });
    await expect(executeGitAction(service, request)).rejects.toThrow('PATH_DENIED');
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('checks root hub governance before allowing a work branch push or gating a force push', () => {
  const hubId = 7;
  const check = (path: string, content: string | null, encoding = 'utf8', repo: string | number = hubId, force = false) =>
    classify(git({ action: 'push_files', repo, branch: 'detent/task', baseSha: sha, commitMessage: 'change', force,
      changes: [{ path: 'README.md', content: 'docs' }, { path, content, encoding }] }), {}, snapshot(), ['group/hub', hubId]);
  const auto = { tier: 'AUTO', reason: 'WORK_BRANCH' };
  const denied = { tier: 'DENY', reason: 'INVALID_HUB_GOVERNANCE' };
  const yaml = 'governance.yaml';
  const policy = (branch: string) =>
    "wakeups:\n  - {kind: gitlab_pipeline, id: ci, project: app, repo: 7, branch: '" + branch + "'}\n";
  for (const branch of ['*', 'detent/*']) expect(check(yaml, policy(branch))).toMatchObject(auto);
  expect(check('governance.yml', policy('dev'))).toMatchObject(auto);
  expect(check('governance.json', '{"version":1}')).toMatchObject(auto);
  expect(check(yaml, Buffer.from(policy('*')).toString('base64'), 'base64')).toMatchObject(auto);

  const atLimit = 'version: 1\n#'.padEnd(256 * 1024, 'x');
  expect(check(yaml, atLimit)).toMatchObject(auto);
  for (const raw of ['wakeups: [', 'wakeups: {}', policy('a..b'), 'rootOwners: [glpat-example]', atLimit + 'x'])
    expect(check(yaml, raw)).toMatchObject(denied);
  expect(check('governance.json', 'version: 1')).toMatchObject(denied);
  expect(check('governance.yml', 'version: 2')).toMatchObject(denied);
  expect(check(yaml, 'version: 2', 'utf8', hubId, true)).toMatchObject(denied);
  for (const repo of ['group/hub', '/Group/Hub.git', '007'])
    expect(check(yaml, 'wakeups: [', 'utf8', repo)).toMatchObject(denied);
  const badUtf8 = Buffer.concat([Buffer.from('version: 1\n#'), Buffer.from([0xff])]);
  expect(check(yaml, badUtf8.toString('base64'), 'base64')).toMatchObject(denied);
  expect(check(yaml, 'e30', 'base64')).toMatchObject({ tier: 'DENY', reason: 'INVALID_CONTENT' });

  expect(check(yaml, null)).toMatchObject(auto);
  expect(check(yaml, 'wakeups: [', 'utf8', 8)).toMatchObject(auto);
  expect(check('docs/governance.yaml', 'wakeups: [')).toMatchObject(auto);
  expect(check('notes.txt', 'wakeups: [')).toMatchObject(auto);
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

it('requires verified MySQL TLS unless explicitly disabled or allowlisted for this endpoint', () => {
  const db = { host: 'db', port: 3306 };
  const strict = { minVersion: 'TLSv1.2', rejectUnauthorized: true, verifyIdentity: true };
  expect(resolveSqlSsl(db)).toEqual(strict);
  expect(resolveSqlSsl({ ...db, allowedInsecureHosts: ['db:3307', 'db.example'] })).toEqual(strict);
  for (const host of ['db', 'db:3306']) {
    const options = { ...db, allowedInsecureHosts: [host] };
    expect(resolveSqlSsl(options)).toEqual({ minVersion: 'TLSv1.2', rejectUnauthorized: false, verifyIdentity: false });
    expect(resolveSqlSsl({ ...options, ca: 'cert' })).toEqual({ ...strict, ca: 'cert' });
    expect(resolveSqlSsl({ ...options, requireTls: false })).toBeUndefined();
  }
  expect(resolveSqlSsl({ ...db, requireTls: false, ca: 'cert' })).toEqual({ ...strict, ca: 'cert' });
});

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
    allowedInsecureHosts: ['private.host'], readUserEnv: 'DB_USER', readPasswordEnv: 'DB_PASSWORD' }] }, env);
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
      JSON.stringify({ serviceId: 'sql', carrier: 'sql', read: true, reason, code: reason }));
    warn.mockClear();
  }
  expect(sqlRunner.mock.calls[0][0].allowedInsecureHosts).toEqual(['private.host']);
});

it.for([
  ['secret_token_123', 'UNKNOWN'], ['SQL_AUTH_FAILED', 'UNKNOWN'], ['ECONNRESET', 'ECONNRESET'],
])('restricts driver diagnostics and never promotes driver code %s to a deny reason', async ([driverCode, code], ctx) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { gateway } = setup(ctx, { fetch: async () => {
    throw Object.assign(Error('transport failed'), { code: driverCode });
  } });
  const result = await gateway.dispatch(owner, 's', http());
  expect(result).toEqual({ tier: 'DENY', outcome: 'denied', reason: 'EXCHANGE_FAILED' });
  expect(warn).toHaveBeenCalledExactlyOnceWith('GATEWAY_EXCHANGE_FAILED',
    JSON.stringify({ serviceId: 'api', carrier: 'http', read: true, reason: 'EXCHANGE_FAILED', code }));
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
  expect(await gateway.dispatch(owner, 's', http())).toMatchObject({ reason: 'EXCHANGE_FAILED' });
  expect(warn).toHaveBeenLastCalledWith('GATEWAY_EXCHANGE_FAILED', expect.stringContaining('ECONNRESET'));
  fetch.mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  expect(await gateway.dispatch(owner, 's', http())).toMatchObject({ reason: 'EXCHANGE_FAILED' });
  expect(warn).toHaveBeenLastCalledWith('GATEWAY_EXCHANGE_FAILED', expect.stringContaining('UPSTREAM_TIMEOUT'));
  expect(JSON.stringify(warn.mock.calls)).not.toContain('private details');
});

it('checks HTTP read paths before sending credentials and on redirects', async ctx => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const registry = resolveKeyring({ services: [{ kind: 'http', id: 'api', origin: root + '/api',
    read: { kind: 'bearer', tokenEnv: 'READ_TOKEN' }, denyPathPrefixes: ['/assets/private'],
    readPathPrefixes: ['/assets'], allowRedirects: true, allowedRedirectOrigins: ['https://redirect.example.org'] }] }, env);
  const { gateway } = setup(ctx, { keyring: registry, fetch });
  expect(listServiceSummaries(registry, owner.audience)[0].readPathPrefixes).toEqual(['/assets']);
  for (const method of ['GET', 'HEAD']) {
    for (const path of ['/tokens', '/assets-other', '/assets%2Fdata', '/assets/%2e%2e/tokens', '/assets/%70rivate']) {
      expect(await gateway.dispatch(owner, 's', http(method, path))).toMatchObject({ outcome: 'denied' });
    }
  }
  expect(fetch).not.toHaveBeenCalled();
  for (const target of [root + '/api/tokens', 'https://redirect.example.org/tokens']) {
    fetch.mockClear().mockResolvedValueOnce(Response.redirect(target));
    expect(await gateway.dispatch(owner, 's', http('GET', '/assets'))).toMatchObject({ outcome: 'denied' });
    expect(fetch).toHaveBeenCalledOnce();
  }
  fetch.mockResolvedValueOnce(Response.json([]));
  expect(await gateway.dispatch(owner, 's', http('GET', '/assets/3/'))).toMatchObject({ status: 200, read: true });
});

it('allows default same-origin read redirects only within the service path and denied-prefix boundaries', async ctx => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const registry = resolveKeyring({ services: [{ kind: 'http', id: 'api', origin: root + '/api',
    read: { kind: 'bearer', tokenEnv: 'READ_TOKEN' }, denyPathPrefixes: ['/admin'],
    allowedRedirectOrigins: ['https://redirect.example.org'] }] }, env);
  const { gateway } = setup(ctx, { keyring: registry, fetch });
  for (const method of ['GET', 'HEAD']) {
    fetch.mockResolvedValueOnce(Response.redirect(root + '/api/assets/', 301)).mockResolvedValueOnce(Response.json([]));
    expect(await gateway.dispatch(owner, 's', http(method, '/assets'))).toMatchObject({ status: 200, read: true });
    const [url, init] = fetch.mock.calls.at(-1)!;
    expect(url).toBe(root + '/api/assets/');
    expect(init?.method).toBe(method);
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + env.READ_TOKEN);
  }
  for (const target of [root + '/api/%61dmin/users', root + '/api2/assets', 'https://redirect.example.org/assets',
    'https://other.example.org/data']) {
    fetch.mockClear().mockResolvedValueOnce(Response.redirect(target));
    const result = await gateway.dispatch(owner, 's', http());
    expect(result).toMatchObject({ outcome: 'denied' });
    if (!target.includes('%61dmin')) expect(result).toMatchObject({ reason: 'REDIRECT_DENIED' });
    expect(fetch).toHaveBeenCalledOnce();
  }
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
    { kind: 'ssh', id: 'ssh', host: 'target', hostKey: 'ssh-ed25519 test', auth: {
      kind: 'http-minted-ephemeral', issuerServiceId: 'issuer', mintPath: '/credential', usernamePath: '/id',
      bodyTemplate: { asset: '${assetId}' } } },
  ] }, env);
  const fetch = vi.fn();
  const { gateway } = setup(ctx, { keyring: registry, fetch });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const reason = 'INVALID_MINT_PARAMETER';
  expect(await gateway.dispatch(owner, 's', ssh('uptime'))).toEqual({ outcome: 'denied', tier: 'DENY', reason });
  expect(fetch).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledExactlyOnceWith('GATEWAY_EXCHANGE_FAILED',
    JSON.stringify({ serviceId: 'ssh', carrier: 'ssh', read: true, reason, code: reason }));
});

async function propose(gateway: GatewayService, meta: GatewayCallMeta = {}, req = http('POST')) {
  const result = await gateway.dispatch(owner, 'session', req, meta);
  if (result.outcome !== 'gated') throw Error(JSON.stringify(result));
  return result.proposal;
}

async function approve(gateway: GatewayService, p: ActionProposal) {
  await gateway.bind(p.id, owner, 'thread', 3);
  const vote = await gateway.authorizeVote(p.id, 'one/1');
  if (!vote.ready) throw Error('MISSING_VOTE');
  return vote.grantId;
}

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

it('applies service limits to downloads and keeps errors textual even in binary mode', async ctx => {
  const bytes = Buffer.from([0, 255, 128, 65]);
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(bytes))
    .mockResolvedValueOnce(new Response(Buffer.concat([bytes, Buffer.from(env.READ_TOKEN)])))
    .mockResolvedValueOnce(new Response('error'.repeat(12), { status: 500 }))
    .mockResolvedValueOnce(new Response(Buffer.alloc(33)));
  const registry = resolveKeyring({ services: [{ kind: 'http', id: 'api', origin: root, maxResponseBytes: 32,
    defaultTimeoutMs: 600000, read: { kind: 'bearer', tokenEnv: 'READ_TOKEN' } }] }, env, { fetch: send });
  const { gateway } = setup(ctx, { keyring: registry, fetch: send });
  const req = http('GET', '/blob', { responseMode: 'base64' });
  expect(await gateway.dispatch(owner, 's', req)).toMatchObject({ status: 200, data: bytes.toString('base64') });
  const svc = registry.get('api');
  if (svc?.kind !== 'http' || req.carrier !== 'http') throw Error('WRONG_SERVICE');
  await expect(executeHttpExchange(svc, req)).rejects.toThrow('UNSAFE_BINARY_RESPONSE');
  expect(await gateway.dispatch(owner, 's', req)).toMatchObject({ status: 500, data: 'error'.repeat(6) + 'er', truncated: true });
  await expect(executeHttpExchange(svc, req)).rejects.toThrow('RESPONSE_LIMIT');
  const other = setup(ctx, { fetch: async () => new Response(Buffer.from(env.DB_PASSWORD)) });
  expect(await other.gateway.dispatch(owner, 's', req)).toMatchObject({ outcome: 'denied' });
});

it('uses the host timeout for SSH and HTTP and rejects values above ten minutes', async ctx => {
  const services = [
    { kind: 'ssh', id: 'ssh', host: 'target', hostKey: 'ssh-ed25519 test', defaultTimeoutMs: 600000,
      auth: { kind: 'static-key', privateKeyEnv: 'SSH_KEY', usernameEnv: 'DB_USER' } },
    { kind: 'http', id: 'api', origin: root, defaultTimeoutMs: 420000 },
  ];
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const { gateway } = setup(ctx, { keyring: resolveKeyring({ services }, env), sshRunner: async input => {
    expect(input.timeoutMs).toBe(600000);
    return { exitCode: 0, output: 'ok' };
  } });
  expect(await gateway.dispatch(owner, 's', ssh('uptime'))).toMatchObject({ data: 'ok' });
  expect(await gateway.dispatch(owner, 's', http())).toMatchObject({ status: 200 });
  expect(timeout).toHaveBeenCalledWith(420000);
  for (const service of [...services, { kind: 'cli', id: 'cli', binary: '/bin/cat' }]) {
    expect(() => resolveKeyring({ services: [{ ...service, defaultTimeoutMs: 600001 }] }, env)).toThrow('INVALID_KEYRING');
  }
});

it('validates frozen bundles and mounts only approved bytes with environment names on the container command', async ctx => {
  const files = [{ path: 'dir/run', content: 'run me', mode: '100755' },
    { path: '.input', content: 'AP8=', encoding: 'base64' }];
  const request = (cmd: string, bundle = files, extra = {}) => action({ ...cli(cmd), bundle, ...extra });
  expect(classify(request('show'))).toMatchObject({ tier: 'DENY', reason: 'BUNDLE_DENIED' });
  const registry = resolveKeyring({ services: [{ id: 'cli', kind: 'cli', binary: '/bin/tool', containerImage: 'test/tool:1',
    dockerBin: '/opt/bin/docker', containerNetwork: 'none', allowBundle: true, defaultTimeoutMs: 600000,
    staticEnv: { REGION: 'east' }, envSecrets: { SERVICE_KEY: 'ENV_SECRET' } }] }, env);
  const paths: string[] = [];
  const runner = vi.fn<CliRunner>(async input => {
    const mount = input.args[input.args.indexOf('--mount') + 1];
    const path = /^type=bind,src=(.+),dst=\/workspace,bind-recursive=disabled,readonly$/.exec(mount)![1];
    paths.push(path);
    expect(input.binary).toBe('/opt/bin/docker');
    expect(input.cwd).toBeUndefined();
    expect(input.timeoutMs).toBe(600000);
    expect(input.env).toEqual({ REGION: 'east', SERVICE_KEY: env.ENV_SECRET });
    expect(input.args).toEqual(['run', '--rm', '-i', '--pull=never', '--cap-drop=ALL', '--security-opt=no-new-privileges:true',
      ...(paths.length === 1 ? ['--read-only'] : []),
      '--network=none', '--mount', mount, '--workdir', '/workspace', '--env', 'REGION', '--env', 'SERVICE_KEY',
      '--entrypoint', '/bin/tool', 'test/tool:1', paths.length === 1 ? 'plan' : 'apply']);
    expect(readFileSync(join(path, 'dir/run'), 'utf8')).toBe('run me');
    expect(statSync(join(path, 'dir/run')).mode & 0o777).toBe(0o500);
    expect(statSync(join(path, '.input')).mode & 0o777).toBe(0o400);
    expect(readFileSync(join(path, '.input'))).toEqual(Buffer.from([0, 255]));
    return { exitCode: 0, stdout: input.env.SERVICE_KEY, stderr: '', truncated: false };
  });
  const { gateway, events } = setup(ctx, { keyring: registry, cliRunner: runner });
  for (const invalid of [[files[0], files[0]], [{ ...files[0], path: '../outside' }], [{ ...files[0], path: '.git/config' }],
    [files[0], { ...files[1], path: 'dir' }], [{ ...files[1], content: 'AP8' }]]) {
    expect(await gateway.dispatch(owner, 's', request('plan', invalid))).toMatchObject({ tier: 'DENY', reason: 'INVALID_BUNDLE' });
  }
  expect(await gateway.dispatch(owner, 's', request('plan', files, { env: { DOCKER_HOST: 'other' } })))
    .toMatchObject({ tier: 'DENY', reason: 'ENV_DENIED' });
  expect(await gateway.dispatch(owner, 's', request('plan'))).toMatchObject({ tier: 'AUTO', data: { stdout: '[redacted]' } });
  expect(await gateway.dispatch(owner, 's', request('plan', files, { readOnly: false }))).toMatchObject({ tier: 'GATED' });
  const p = await propose(gateway, {}, request('apply'));
  const card = JSON.stringify(renderApprovalCard(p, true, signingKey));
  expect(card).toContain('冻结目录 2 个文件');
  expect(card).toContain('dir/run');
  expect(card).toContain('100755');
  expect(card).toContain('2 字节');
  expect(card).not.toContain('run me');
  expect(runner).toHaveBeenCalledOnce();
  files[0].content = 'changed';
  expect((await gateway.commit(p.id, await approve(gateway, p))).status).toBe('confirmed');
  expect(events).toContain('mark');
  expect(paths).toHaveLength(2);
  for (const path of paths) expect(existsSync(path)).toBe(false);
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
  expect(await gateway.dispatch(owner, 's', ssh('uptime'))).toMatchObject({ data: '[redacted]' });
  expect(await gateway.dispatch(owner, 's', cli('show'))).toMatchObject({ data: { stdout: '[redacted]' } });
  expect(await gateway.dispatch(owner, 's', action({ ...cli('show'), env: { SERVICE_KEY: 'override' } })))
    .toMatchObject({ tier: 'DENY' });
});

it('locates carrier mismatches without changing the primary action or probing hidden services', async ctx => {
  const fetch = vi.fn(async () => Response.json({}));
  const { gateway } = setup(ctx, { fetch });
  const read = { carrier: 'http', serviceId: 'git', path: '/state' } as const;
  const mismatch = (path: string) => ({ tier: 'DENY', outcome: 'denied', reason: 'WRONG_SERVICE',
    issues: [{ path, code: 'WRONG_SERVICE', expectedCarrier: 'git', providedCarrier: 'http' }] });
  expect(await gateway.dispatch(owner, 's', http('POST', '/', { serviceId: 'git' }))).toEqual(mismatch('request.carrier'));
  expect(await gateway.dispatch(owner, 's', http('POST', '/', { serviceId: 'missing' })))
    .toMatchObject({ reason: 'UNKNOWN_SERVICE', issues: [{ path: 'request.serviceId' }] });
  for (const key of ['precheck', 'reconcile']) {
    const spec = key === 'precheck' ? read : { ...read, successValues: [true] };
    expect(await gateway.dispatch(owner, 's', merge, { [key]: spec })).toEqual(mismatch('meta.' + key + '.carrier'));
    for (const serviceId of ['sql', 'missing']) {
      expect(await gateway.dispatch({ ...owner, audience: 'internal' }, 's', http('POST'), { [key]: { ...spec, serviceId } }))
        .toEqual({ tier: 'DENY', outcome: 'denied', reason: 'AUDIENCE_DENIED',
          issues: [{ path: 'meta.' + key + '.serviceId', code: 'AUDIENCE_DENIED' }] });
    }
  }
  expect(await gateway.dispatch(owner, 's', http(), { precheck: { ...precheck, serviceId: 'missing' } }))
    .toMatchObject({ reason: 'INVALID_REQUEST', issues: [{ path: 'meta.precheck', code: 'UNSUPPORTED_METADATA' }] });
  expect(await gateway.dispatch(owner, 's', merge, { reconcile: { ...read, serviceId: 'api',
    path: '/admin/secret', successValues: [true] } })).toMatchObject({ reason: 'INVALID_REQUEST',
      issues: [{ path: 'meta.reconcile.path', code: 'PATH_DENIED' }] });
  expect(await gateway.dispatch(owner, 's', merge, { reconcile: { carrier: 'git', serviceId: 'git',
    path: '/projects/7/merge_requests/9', query: { state: '' }, successValues: [true] } }))
    .toMatchObject({ reason: 'INVALID_REQUEST', issues: [{ path: 'meta.reconcile.query', code: 'INVALID_QUERY' }] });
  expect(await gateway.dispatch(owner, 's', { carrier: 'http', serviceId: 'api', method: 'BOGUS', path: '/' } as unknown as GatewayActionRequest))
    .toMatchObject({ reason: 'INVALID_REQUEST', issues: [{ path: 'request.method', code: 'invalid_value' }] });
  expect(await gateway.dispatch(owner, 's', { carrier: 'git', serviceId: 'git', action: 'merge_mr',
    repo: 7, mrIid: -1, expectedSourceSha: 'bad' } as unknown as GatewayActionRequest))
    .toMatchObject({ reason: 'INVALID_REQUEST', issues: expect.arrayContaining([
      expect.objectContaining({ path: 'request.mrIid' }),
      expect.objectContaining({ path: 'request.expectedSourceSha' }),
    ]) });
  expect(await gateway.dispatch(owner, 's', { carrier: 'bogus', serviceId: 'api' } as unknown as GatewayActionRequest))
    .toMatchObject({ reason: 'INVALID_REQUEST', issues: [{ path: 'request', code: 'invalid_union' }] });
  expect(fetch).not.toHaveBeenCalled();
  expect(await gateway.dispatch(owner, 's', merge)).toMatchObject({ tier: 'GATED' });
});

it('rejects incomplete readback conditions and retains whole-value and match-only comparisons', async ctx => {
  const { gateway } = setup(ctx);
  const read = { carrier: 'http', serviceId: 'api', path: '/state' } as const;
  for (const [fields, field] of [
    [{ matchPointer: '/state', successValues: ['ok'] }, 'matchValue'],
    [{ matchValue: null }, 'matchPointer'], [{ statusPointer: '/state' }, 'statusPointer'],
    [{}, 'successValues'], [{ statusPointer: '/bad~2', failureValues: [false] }, 'statusPointer'],
    [{ successValues: [{ a: 1, b: 2 }], failureValues: [{ b: 2, a: 1 }] }, 'failureValues'],
  ] satisfies [Partial<ReconcileSpec>, string][]) {
    const result = await gateway.dispatch(owner, 's', merge, { reconcile: { ...read, ...fields } });
    expect(result).toMatchObject({ reason: 'INVALID_REQUEST',
      issues: expect.arrayContaining([expect.objectContaining({ path: 'meta.reconcile.' + field })]) });
  }
  for (const fields of [{ matchPointer: '/id', matchValue: null }, { successValues: [false] },
    { statusPointer: '/state', failureValues: ['failed'] }])
    expect(gatewayCallMetaSchema.safeParse({ reconcile: { ...read, ...fields } }).success).toBe(true);
  expect(await gateway.dispatch(owner, 's', merge, { precheck: { ...read, jsonPointer: '/~' } }))
    .toMatchObject({ reason: 'INVALID_REQUEST', issues: [{ path: 'meta.precheck.jsonPointer' }] });
});

it('returns only bounded precheck facts for failed reads and stale baselines', async ctx => {
  const secret = env.READ_TOKEN;
  const cases: [() => Response, Partial<PrecheckSpec>, string, string, number?][] = [
    [() => new Response(secret, { status: 302, headers: { location: '/login' } }), {}, 'path', 'REDIRECT_DENIED', 302],
    [() => new Response(secret, { status: 404 }), {}, 'path', 'HTTP_STATUS', 404],
    [() => new Response('<html>' + secret), {}, 'path', 'NON_JSON'],
    [() => new Response(null, { status: 204 }), { expectedValue: null }, 'path', 'NON_JSON'],
    [() => new Response(null, { status: 205 }), { expectedValue: null }, 'path', 'NON_JSON'],
    [() => new Response('x'.repeat((2 << 20) + 1)), {}, 'path', 'TRUNCATED'],
    [() => Response.json({ secret }), {}, 'jsonPointer', 'POINTER_MISSING'],
    [() => Response.json({ revision: secret }), { expectedValue: 2 }, 'expectedValue', 'VALUE_MISMATCH'],
    [() => Response.json({ revision: 1 }), { expectedEtag: '"old"' }, 'expectedEtag', 'ETAG_MISMATCH'],
    [() => Response.json({ revision: 1 }, { headers: { etag: '"' + secret + '"' } }), {}, 'path', 'INVALID_ETAG'],
    [() => Response.json({ revision: 1 }, { headers: { etag: '*' } }), {}, 'path', 'INVALID_ETAG'],
    [() => { throw Error(secret); }, {}, '', 'LOOKUP_FAILED'],
  ];
  for (const [response, extra, field, code, status] of cases) {
    const fetch = vi.fn(async () => response());
    const { gateway } = setup(ctx, { fetch });
    expect(await gateway.dispatch(owner, 's', http('POST'), { precheck: { ...precheck, ...extra } }))
      .toEqual({ tier: 'DENY', outcome: 'denied', reason: 'PRECHECK_FAILED',
        issues: [{ path: field ? 'meta.precheck.' + field : 'meta.precheck', code, ...(status && { status }) }] });
    expect(fetch).toHaveBeenCalledTimes(1);
  }
  const nullGateway = setup(ctx, { fetch: async () => new Response('null', { status: 200, headers: { 'content-type': 'application/json' } }) }).gateway;
  expect(await nullGateway.dispatch(owner, 's', http('POST'),
    { precheck: { carrier: 'http', serviceId: 'api', path: '/version', expectedValue: null } }))
    .toMatchObject({ outcome: 'gated', tier: 'GATED' });
  for (const status of [204, 205]) {
    const gitGateway = setup(ctx, { fetch: async () => new Response(null, { status }) }).gateway;
    expect(await gitGateway.dispatch(owner, 's', http('POST'),
      { precheck: { carrier: 'git', serviceId: 'git', path: '/projects/7', expectedValue: null } }))
      .toEqual({ tier: 'DENY', outcome: 'denied', reason: 'PRECHECK_FAILED',
        issues: [{ path: 'meta.precheck.path', code: 'NON_JSON' }] });
  }
});

it('counts distinct humans, binds each source once, and aborts a changed baseline before sending', async ctx => {
  let reads = 0, writes = 0;
  const { gateway, events, grants } = setup(ctx, { fetch: async (_, init) => {
    if (init?.method !== 'GET') writes++;
    return Response.json({ revision: ++reads });
  } });
  const p = await propose(gateway, { precheck, environment: 'prod' });
  expect(Object.isFrozen(p.frozenRequest)).toBe(true);
  await gateway.bind(p.id, owner, 'thread', 3);
  expect(await gateway.authorizeVote(p.id, 'one/1')).toEqual({ ready: false, approvedCount: 1, requiredCount: 2 });
  await expect(gateway.authorizeVote(p.id, 'one/2')).rejects.toThrow('DUPLICATE_APPROVER');
  expect(grants.size).toBe(0);
  const vote = await gateway.authorizeVote(p.id, 'two/2');
  if (!vote.ready) throw Error('MISSING_VOTE');
  expect(grants.get(vote.grantId)).toMatchObject({ singleUse: true, grantedBudget: 1 });
  await expect(gateway.commit(p.id, 'other')).rejects.toThrow('INVALID_GRANT');
  expect(await gateway.commit(p.id, vote.grantId)).toMatchObject({ status: 'stale' });
  expect(writes).toBe(0);
  expect(events).toEqual(['prepare', 'abort']);
  const another = await propose(gateway);
  await gateway.bind(another.id, owner, 'other', 4);
  await expect(gateway.authorizeVote(another.id, 'one/1')).rejects.toThrow();
});

it('blocks a new ancestor hold between approval and commit', async ctx => {
  const fetch = vi.fn(async () => Response.json({}));
  let held = false;
  const { gateway } = setup(ctx, { fetch, killSwitch: { assertNotHeld(scope) {
    if (held && scope === 'app') throw Error('PROTECTION_HELD');
    return 0;
  } } });
  const p = await propose(gateway);
  const grant = await approve(gateway, p);
  held = true;
  expect((await gateway.commit(p.id, grant)).status).toBe('stale');
  expect(fetch).not.toHaveBeenCalled();
  expect(await gateway.dispatch(owner, 's', http('POST'), { targetScope: 'other' })).toMatchObject({ tier: 'DENY' });
});

it('never repeats an ambiguous send, even across restart, and requires affirmative read-back evidence', async ctx => {
  let writes = 0, state = 'running';
  const { gateway, options, events } = setup(ctx, { fetch: async (_, init) => {
    if (init?.method === 'GET') return Response.json({ state, id: 17 });
    writes++;
    events.push('send');
    throw Error('transport ' + env.WRITE_TOKEN);
  } });
  const p = await propose(gateway, { reconcile: { carrier: 'http', serviceId: 'api', path: '/jobs/17',
    matchPointer: '/id', matchValue: 17, statusPointer: '/state', successValues: ['ok'], failureValues: ['failed'] } });
  const grant = await approve(gateway, p);
  const first = await gateway.commit(p.id, grant);
  expect(first.status).toBe('unknown');
  expect(gateway.sessionReadMark('session')).toBeUndefined();
  expect(events).toEqual(['prepare', 'mark', 'send']);
  const restarted = new RatchetGateway(options);
  expect(await restarted.commit(p.id, grant)).toEqual(first);
  expect(await restarted.reconcile(p.effectId)).toEqual(first);
  state = 'ok';
  const confirmed = await restarted.reconcile(p.effectId);
  expect(confirmed).toMatchObject({ status: 'confirmed', appliedCount: 1, ledgerSeq: 1 });
  expect(restarted.sessionReadMark('session')).toMatchObject({
    lastConfirmedProposalId: p.id, lastConfirmedMutationAt: confirmed.executedAt,
  });
  expect(gateway.sessionReadMark('session')).toBeUndefined();
  expect(await gateway.receipt(p.id)).toEqual(confirmed);
  expect(gateway.sessionReadMark('session')).toEqual(restarted.sessionReadMark('session'));
  expect(await gateway.commit(p.id, grant)).toEqual(confirmed);
  expect(gateway.sessionReadMark('session')).toEqual(restarted.sessionReadMark('session'));
  expect(writes).toBe(1);
  expect(events).toEqual(['prepare', 'mark', 'send', 'settle']);
});

it('defers eligible policy execution only when explicitly requested', async ctx => {
  const budget = vi.fn(() => true);
  const { gateway, events } = setup(ctx, { deferAutoApprove: true, currentHub: () => snapshot([httpRule]), onAutoApproveBudget: budget,
    fetch: async (_, init) => {
      expect(init?.method).toBe('GET');
      return Response.json({ revision: 2 }, { headers: { etag: '"v2"' } });
    } });
  const result = await gateway.dispatch(owner, 's', http('POST'), { precheck });
  expect(result).toMatchObject({ outcome: 'gated', proposal: { autoApproveEligible: true, autoApproveRuleId: 'limited' } });
  expect(result).not.toHaveProperty('receipt');
  expect(result).not.toHaveProperty('autoApproved');
  expect(budget).not.toHaveBeenCalled();
  expect(events).toEqual([]);
});

it('executes the HTTP rule during dispatch by default, enforcing precheck, budget, write identity, CAS and fence', async ctx => {
  let writes = 0;
  const budget = vi.fn(() => true);
  const { gateway, events } = setup(ctx, {
    currentHub: () => snapshot([httpRule]), onAutoApproveBudget: budget,
    fetch: async (_, init) => {
      if (init?.method === 'GET') return Response.json({ revision: 2 }, { headers: { etag: '"v2"' } });
      const headers = new Headers(init?.headers);
      writes++;
      events.push('send');
      expect(headers.get('x-write')).toBe(env.WRITE_TOKEN);
      expect(headers.get('authorization')).toBeNull();
      expect(headers.get('if-match')).toBe('"v2"');
      expect(headers.get('x-detent-fencing-epoch')).toBe('1');
      expect(headers.has('idempotency-key')).toBe(true);
      const form = await new Response(init?.body, { headers }).formData();
      expect(form.get('key')).toBe('value');
      expect(await (form.get('data') as File).text()).toBe('hi');
      return Response.json({ result: env.WRITE_TOKEN });
    } });
  const result = await gateway.dispatch(owner, 's', http('POST', '/objects', { multipart: [
    { name: 'key', value: 'value' }, { name: 'data', filename: 'a.txt', base64: 'aGk=' },
  ] }), { precheck });
  expect(result).toMatchObject({ outcome: 'gated', tier: 'GATED', autoApproved: true,
    proposal: { autoApproveRuleId: 'limited' }, receipt: { status: 'confirmed', output: { result: '[redacted]' } } });
  expect(events).toEqual(['prepare', 'mark', 'send', 'settle']);
  budget.mockReturnValue(false);
  const pending = await gateway.dispatch(owner, 's', http('POST'), { precheck });
  expect(pending).toMatchObject({ outcome: 'gated' });
  expect(pending).not.toHaveProperty('receipt');
  expect(budget).toHaveBeenCalledTimes(2);
  expect(writes).toBe(1);
});

it('executes a non-forced work branch push and never sends a protected force push', async ctx => {
  const writes: unknown[] = [];
  const { gateway } = setup(ctx, { fetch: async (url, init) => {
    const token = new Headers(init?.headers).get('private-token');
    if (init?.method === 'POST') {
      expect(token).toBe(env.WRITE_TOKEN);
      expect(String(url)).toBe(root + '/api/v4/projects/7/repository/commits');
      writes.push(JSON.parse(String(init.body)));
      return Response.json({ id: sha });
    }
    expect(token).toBe(env.READ_TOKEN);
    return init?.method === 'HEAD' ? new Response(null, { status: 404 }) : Response.json({ commit: { id: sha } });
  } });
  expect(await gateway.dispatch(owner, 's', push('detent/task'))).toMatchObject({ outcome: 'executed' });
  expect(writes).toMatchObject([{ branch: 'detent/task', force: false, actions: [{ action: 'create', file_path: '.gitlab-ci.yml' }] }]);
  expect(await gateway.dispatch(owner, 's', push('main', true))).toMatchObject({ tier: 'DENY' });
  expect(await gateway.dispatch(owner, 's', merge)).toMatchObject({ tier: 'GATED' });
  expect(writes).toHaveLength(1);
});

it('resolves a GitLab slug with the read identity and checks the delegated merge against the numeric project', async ctx => {
  const rule = { ...mergeRule, requireGreenPipeline: false, requiredJobs: undefined, allowedPaths: undefined };
  const lookups: string[] = [];
  let target = 7, writes = 0;
  const { gateway } = setup(ctx, { currentHub: () => snapshot([rule]),
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (init?.method === 'PUT') {
        writes++;
        return Response.json({ state: 'merged' });
      }
      if (path.endsWith('/projects/group%2Fapp')) {
        lookups.push(new Headers(init?.headers).get('private-token') ?? '');
        return Response.json({ id: 7, path_with_namespace: 'group/app' });
      }
      if (!path.endsWith('/merge_requests/5')) throw Error('UNEXPECTED_PATH');
      return Response.json({ sha, state: 'opened', has_conflicts: false, source_branch: 'dev', target_branch: 'main',
        source_project_id: target, target_project_id: target });
    } });
  const request = git({ ...merge, repo: 'group/app' });
  const result = await gateway.dispatch(owner, 'session', request);
  expect(result).toMatchObject({ outcome: 'gated', autoApproved: true, receipt: { status: 'confirmed' },
    proposal: { project: 'app', eligibleApprovers: ['one', 'two'], autoApproveRuleId: 'merge', autoApproveEligible: true } });
  if (result.outcome !== 'gated' || !result.receipt) throw Error('MISSING_RECEIPT');
  expect(gateway.sessionReadMark('session')).toEqual({ sessionId: 'session', readCount: 0, lastReadAt: '',
    maxTaintLevel: 'public', pendingProposalIds: [], lastConfirmedProposalId: result.proposal.id,
    lastConfirmedMutationAt: result.receipt.executedAt });
  target = 8;
  expect((await propose(gateway, {}, request)).autoApproveEligible).toBe(false);
  expect(lookups).toEqual([env.READ_TOKEN]);
  expect(writes).toBe(1);
});

it('verifies hub identity even when a project already lists the requested slug', async ctx => {
  const hub = snapshot();
  hub.governance.projects.app.repos = ['group/hub'];
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ id: 7, path_with_namespace: 'group/hub' }));
  const { gateway } = setup(ctx, { hubRepoIds: [7], currentHub: () => hub, fetch });
  const invalid = git({ ...push('detent/work'), repo: 'group/hub', changes: [{ path: 'governance.yaml', content: 'version: 2' }] });
  expect(await gateway.dispatch(owner, 's', invalid)).toMatchObject({ tier: 'DENY', reason: 'INVALID_HUB_GOVERNANCE' });
  expect(await propose(gateway, {}, git({ ...merge, repo: 'group/hub' }))).toMatchObject({
    project: 'app', eligibleApprovers: ['root'], autoApproveEligible: false,
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(String(fetch.mock.calls[0][0])).toMatch(/\/projects\/group%2Fhub$/);
});

it('blocks cross-format Git writes without positive identity evidence while preserving reads', async ctx => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(Error('NETWORK_UNAVAILABLE'))
    .mockResolvedValueOnce(Response.json({}, { status: 403 }))
    .mockResolvedValueOnce(Response.json({ ok: true }))
    .mockResolvedValueOnce(Response.json({ id: 8, path_with_namespace: 'group/other' }))
    .mockResolvedValueOnce(Response.json({}, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ title: 'readable' }));
  const { gateway } = setup(ctx, { hubRepoIds: [7], fetch });
  const repo = 'group/app';
  const edit = git({ action: 'open_mr', repo, sourceBranch: 'dev', targetBranch: 'main', title: 'edit' });
  for (const request of [edit, git({ ...merge, repo }), edit, edit]) {
    expect(await gateway.dispatch(owner, 's', request)).toMatchObject({ tier: 'DENY', reason: 'REPO_IDENTITY_UNVERIFIED' });
  }
  expect(gateway.sessionReadMark('s')).toBeUndefined();
  expect(await gateway.dispatch(owner, 's', git({ action: 'api_get', repo, path: '/issues/1' })))
    .toMatchObject({ tier: 'AUTO', read: true, data: { title: 'readable' } });
  expect(fetch).toHaveBeenCalledTimes(6);
  for (const [, init] of fetch.mock.calls) expect(init?.method).toBe('GET');
});

it('requires fresh identity evidence at approval after the project alias expires', async ctx => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  ctx.onTestFinished(() => clock.mockRestore());
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ id: 7, path_with_namespace: 'group/app' }))
    .mockResolvedValueOnce(Response.json({}, { status: 403 }));
  const { gateway } = setup(ctx, { hubRepoIds: ['group/hub'], fetch });
  const proposal = await propose(gateway, {}, merge);
  expect(proposal.eligibleApprovers).toEqual(['one', 'two']);
  await gateway.bind(proposal.id, owner, 'thread', 3);
  clock.mockReturnValue(now + 300_001);
  await expect(gateway.authorizeVote(proposal.id, 'one/1')).rejects.toThrow('REPO_IDENTITY_UNVERIFIED');
  expect(await gateway.voted(proposal.id)).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('scopes cached hub aliases to the permission domain and refreshes them after five minutes', async ctx => {
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  ctx.onTestFinished(() => clock.mockRestore());
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ id: 7, path_with_namespace: 'group/hub' }));
  const { gateway } = setup(ctx, { fetch, hubRepoIds: [7], currentHub: () => snapshot([mergeRule]) });
  const request = git({ ...merge, repo: 'group/hub' });
  const check = async (actor = owner) => {
    expect(await gateway.dispatch(actor, 'session', request)).toMatchObject({ outcome: 'gated',
      proposal: { project: 'app', eligibleApprovers: ['root'], autoApproveEligible: false } });
  };
  await check();
  await check();
  expect(fetch).toHaveBeenCalledTimes(1);
  await check({ ...owner, permissionDomain: 'other' });
  expect(fetch).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(now + 300_001);
  await check();
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('requires root votes for hub merges and re-proves delegated merges against live jobs and both diff paths', async ctx => {
  let oldPath = 'private/config', writes = 0;
  const hubRepoIds = new Set([7]);
  const { gateway, options } = setup(ctx, { hubRepoIds, currentHub: () => snapshot([mergeRule]),
    onAutoApproveBudget: () => true, fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (init?.method === 'PUT') {
        expect(JSON.parse(String(init.body)).sha).toBe(sha);
        writes++;
        return Response.json({ state: 'merged' });
      }
      expect(new Headers(init?.headers).get('private-token')).toBe(env.READ_TOKEN);
      if (path.endsWith('/jobs')) return Response.json([{ name: 'build', status: 'success' }]);
      if (path.endsWith('/diffs')) return Response.json([{ new_path: 'src/file', old_path: oldPath }]);
      if (path.endsWith('/pipelines/11')) return Response.json({ id: 11, status: 'success', sha });
      return Response.json({ sha, state: 'opened', has_conflicts: false, source_branch: 'dev', target_branch: 'main',
        source_project_id: 7, target_project_id: 7, head_pipeline: { id: 11 } });
    } });
  const p = await propose(gateway, {}, merge);
  expect(p).toMatchObject({ eligibleApprovers: ['root'], autoApproveEligible: false });
  await expect(gateway.authorizeByPolicy(p.id, 'merge')).rejects.toThrow('POLICY_NOT_DELEGATED');
  await gateway.bind(p.id, owner, 'x', 5);
  await expect(gateway.authorizeVote(p.id, 'one/4')).rejects.toThrow('INELIGIBLE');
  hubRepoIds.clear();
  expect((await propose(gateway, {}, merge)).autoApproveEligible).toBe(false);
  oldPath = 'src/old';
  const deferred = await new RatchetGateway({ ...options, deferAutoApprove: true }).dispatch(owner, 'session', merge);
  expect(deferred).toMatchObject({ outcome: 'gated', proposal: { autoApproveEligible: true, autoApproveRuleId: 'merge' } });
  expect(deferred).not.toHaveProperty('autoApproved');
  expect(deferred).not.toHaveProperty('receipt');
  expect(writes).toBe(0);
  expect(await gateway.dispatch(owner, 'session', merge)).toMatchObject({ outcome: 'gated', tier: 'GATED',
    proposal: { autoApproveRuleId: 'merge' }, autoApproved: true, receipt: { status: 'confirmed' } });
  expect(writes).toBe(1);
});

it('keeps the built-in plan service separate from configured destinations', async ctx => {
  expect(() => resolveKeyring({ services: [{ kind: 'http', id: 'plan', origin: root,
    write: { kind: 'bearer', tokenEnv: 'WRITE_TOKEN' } }] }, env)).toThrow('RESERVED_SERVICE_ID');
  const { gateway } = setup(ctx, { keyring: new Map() });
  const req = { carrier: 'plan', serviceId: 'plan', plan: '# Prepare' } as const;
  for (const change of [{ plan: '  ' }, { plan: 'a'.repeat(65537) }, { serviceId: 'api' }, { extra: true }])
    expect(gatewayActionRequestSchema.safeParse({ ...req, ...change }).success).toBe(false);
  expect(isRead(req)).toBe(false);
  expect(isStrictRead(req)).toBe(false);
  expect(await gateway.listServices(owner)).toEqual([]);
  expect(await gateway.dispatch(owner, 'session', req, { precheck })).toMatchObject({ tier: 'DENY' });
  expect(await gateway.dispatch(owner, 'session', req, { reconcile: precheck })).toMatchObject({ tier: 'DENY' });
});

it('resolves a raw HTTP service called plan by carrier and pins its real configuration', async ctx => {
  const registry = new Map(keyring);
  const api = keyring.get('api')!;
  if (api.kind !== 'http') throw Error('EXPECTED_HTTP');
  registry.set('plan', { ...api, id: 'plan' });
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ ok: true }));
  const { gateway } = setup(ctx, { keyring: registry, fetch });
  expect(await gateway.dispatch(owner, 's', http('GET', '/read', { serviceId: 'plan' })))
    .toMatchObject({ outcome: 'executed', data: { ok: true } });
  const p = await propose(gateway, {}, http('POST', '/write', { serviceId: 'plan' }));
  const grant = await approve(gateway, p);
  registry.set('plan', { ...api, id: 'plan', origin: 'https://changed.example.org' });
  expect(await gateway.commit(p.id, grant)).toMatchObject({ status: 'stale' });
  expect(fetch).toHaveBeenCalledOnce();
});

it('reconciles an interrupted plan only from its sealed human approval and exact durable grant', async ctx => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const { gateway, options, ledger, events, grants } = setup(ctx, { fetch, keyring: new Map() });
  const p = await propose(gateway, {}, action({ carrier: 'plan', serviceId: 'plan', plan: '# Inspect' }));
  const grantId = await approve(gateway, p);
  const mark = ledger.markMayHaveApplied;
  vi.spyOn(ledger, 'markMayHaveApplied').mockImplementationOnce(async (...args) => {
    await mark(...args);
    throw Error('INTERRUPTED');
  });
  expect(await gateway.commit(p.id, grantId)).toMatchObject({ status: 'unknown' });
  const restarted = new RatchetGateway(options);
  const grant = grants.get(grantId)!;
  grants.set(grantId, { ...grant, approverId: 'unrelated' });
  expect(await restarted.reconcile(p.effectId)).toMatchObject({ status: 'unknown' });
  expect(events).toEqual(['prepare', 'mark']);
  grants.set(grantId, grant);
  const receipt = await restarted.reconcile(p.effectId);
  expect(receipt).toMatchObject({ status: 'confirmed', output: { approved: true } });
  expect(await restarted.reconcile(p.effectId)).toEqual(receipt);
  expect(await restarted.commit(p.id, grantId)).toEqual(receipt);
  expect(events).toEqual(['prepare', 'mark', 'settle']);
  expect(fetch).not.toHaveBeenCalled();
});

it('seals the complete plan for human review and settles once without a remote mutation or readback obligation', async ctx => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const { gateway, events } = setup(ctx, { fetch, keyring: new Map() });
  const plan = '# Prepare release\n\n1. Inspect.\n2. Publish.\n' + signingKey + ' glpat-sensitive';
  const p = await propose(gateway, {}, action({ carrier: 'plan', serviceId: 'plan', plan: '  ' + plan + '  ' }));
  expect(p).toMatchObject({ id: expect.stringMatching(/^D-[A-F0-9]{8}$/), carrier: 'plan', serviceId: 'plan',
    level: owner.audience, frozenRequest: { plan }, summary: 'Prepare release', eligibleApprovers: ['one', 'two'],
    autoApproveEligible: false, unknowns: expect.stringContaining('后续具体变更') });
  expect(gateway.sessionReadMark('session')?.pendingProposalIds).toEqual([p.id]);
  const card = JSON.stringify(renderApprovalCard(p, true, signingKey));
  for (const part of ['实施计划评审', '待审方案全文', '2. Publish.', '同意 ' + p.id]) expect(card).toContain(part);
  for (const secret of [signingKey, 'glpat-sensitive']) expect(card).not.toContain(secret);
  await expect(gateway.authorizeAutoReview(p.id, 'jev:one')).rejects.toThrow('POLICY_NOT_DELEGATED');
  const grant = await approve(gateway, p);
  expect(await gateway.votes(p.id)).toMatchObject([{ approver: 'one' }]);
  const receipt = await gateway.commit(p.id, grant);
  expect(receipt).toMatchObject({ status: 'confirmed', summary: '方案已获批准。', output: { approved: true } });
  expect(await gateway.commit(p.id, grant)).toEqual(receipt);
  expect(events).toEqual(['prepare', 'mark', 'settle']);
  expect(fetch).not.toHaveBeenCalled();
  expect(JSON.stringify(renderReceiptCard(p, receipt, signingKey))).toContain('方案已获批准，开始按方案推进执行。');
  expect(gateway.sessionReadMark('session')?.pendingProposalIds ?? []).toEqual([]);
  expect(gateway.sessionReadMark('session')?.lastConfirmedMutationAt).toBeUndefined();
});

it('renders mechanical cards that omit body secrets, raw responses and unregistered approval instructions', async ctx => {
  const { gateway } = setup(ctx, { fetch: async () => Response.json({ error: 'never-print', secret: 'sensitive' }, { status: 403 }) });
  const p = await propose(gateway, { summary: 'Token=hide-this' }, http('PATCH', '/config', { body: { password: 'private-value' } }));
  const preview = renderApprovalCard(p, false, signingKey);
  expect(JSON.stringify(preview)).not.toContain('同意 ' + p.id);
  const grant = await approve(gateway, p);
  const card = renderApprovalCard(p, true, signingKey);
  expect(JSON.stringify(card)).toContain('同意 ' + p.id);
  const receipt = await gateway.commit(p.id, grant);
  expect(receipt.status).toBe('failed');
  expect(receipt.output).toEqual({ error: 'never-print', secret: '[redacted]' });
  const report = renderReceiptCard(p, receipt, signingKey);
  for (const parts of [preview, card, report]) {
    expect(parts.some(part => part.kind === 'audit-signature')).toBe(true);
    for (const secret of ['hide-this', 'private-value', 'never-print', 'sensitive', signingKey])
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

it('only records definite AUTO mutations and keeps ambiguous outcomes fenced', async ctx => {
  let status = 201;
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(null, { status }));
  const { gateway } = setup(ctx, { fetch });
  const edit = () => git({ action: 'open_mr', sourceBranch: 'dev', targetBranch: 'main', title: 'edit ' + status });
  const result = await gateway.dispatch(owner, 's', edit());
  if (result.outcome !== 'executed') throw Error('MISSING_EDIT');
  expect(gateway.sessionReadMark('s')?.lastConfirmedMutationAt).toBe(result.observedAt);
  for (status of [202, 207]) {
    const session = 'ambiguous-' + status;
    expect(await gateway.dispatch(owner, session, edit())).toMatchObject({ outcome: 'executed', read: false, status });
    expect(gateway.sessionReadMark(session)).toBeUndefined();
    expect(await gateway.dispatch(owner, session, edit())).toMatchObject({ outcome: 'denied' });
  }
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('reports outstanding proposals and confirmed mutations independently of reads through the session socket', async ctx => {
  const { gateway } = setup(ctx);
  const canceled = new Set<string>();
  const server = createGatewaySocketHandler(gateway, signingKey, undefined, {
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
  if (edit.outcome !== 'executed') throw Error('MISSING_EDIT');
  const latest = await mark();
  expect(latest).toMatchObject({ readCount: 1, lastConfirmedMutationAt: edit.observedAt });
  expect(latest).not.toHaveProperty('lastConfirmedProposalId');
  expect(latest.pendingProposalIds).toEqual([]);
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
    expect(await request('plan-mode', token, { active: true })).toEqual({ status: 501, data: { error: 'PLAN_MODE_UNSUPPORTED' } });
    expect((await request('plan-mode', token, { active: false })).status).toBe(403);
    const schema = await request('schema', token);
    expect(schema.status).toBe(200);
    expect(schema.data).toHaveProperty('request');
    expect(schema.data).toHaveProperty('meta');
    expect(schema.data).toHaveProperty('watch');
    expect(schema.data).toHaveProperty('governance');
    const bad = await request('dispatch', token, { owner: copy, sessionId: 'other', request: http(), extraSecret: 'do-not-echo' });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toBe('INVALID_REQUEST');
    expect(Array.isArray(bad.data.issues) && bad.data.issues.length > 0).toBe(true);
    expect(JSON.stringify(bad.data)).not.toContain('do-not-echo');
    const invalid = await request('dispatch', token, { request: merge, meta: { reconcile: {
      carrier: 'http', serviceId: 'git', path: '/state', matchPointer: '/state', successValues: ['merged'] } } });
    expect(invalid).toMatchObject({ status: 400, data: { error: 'INVALID_REQUEST',
      issues: [{ path: 'meta.reconcile.matchValue', code: 'custom', message: 'matchPointer requires matchValue' }] } });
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
  const shared = createGatewaySocketHandler(gateway, signingKey, undefined, { cancel, list }, true);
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
      signingKey, undefined, undefined, true);
    expect((await deliver(isolated.handle, path, auth({ ...peer, channel }, 'session', isolated))).status).toBe(404);
  }
  const sessionless = createGatewaySocketHandler({
    proposal: () => ({ ...p, sessionId: undefined }), receipt: () => undefined,
  } as unknown as GatewayService, signingKey, undefined, undefined, true);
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

it('rejects a mismatched verifier challenge and changed hub policy', async ctx => {
  const { gateway, options } = setup(ctx);
  const p = await propose(gateway);
  await gateway.bind(p.id, owner, 'thread', 1);
  const verifier = authorityFromVerifier({ verify: async () => ({ approved: true, approverId: 'one', challengeDigest: 'wrong' }) });
  await expect(verifier(p, (await gateway.thread(p.id))!, 'one/1')).rejects.toThrow('UNVERIFIED_APPROVAL');
  const changed = new RatchetGateway({ ...options, currentHub: () => ({ ...snapshot(), revision: 'changed' }) });
  await expect(changed.authorizeVote(p.id, 'one/1')).rejects.toThrow('POLICY_CHANGED');
});

it('runs a real pinned executable with only its configured environment and bounds after redaction', async ctx => {
  const registry = resolveKeyring({ services: [{ id: 'cli', kind: 'cli', binary: '/usr/bin/printenv',
    envSecrets: { SERVICE_KEY: 'ENV_SECRET' }, allowedSubcommands: ['SERVICE_KEY'], readSubcommands: ['SERVICE_KEY'],
    maxOutputBytes: 10 }] }, env);
  const { gateway } = setup(ctx, { keyring: registry });
  expect(await gateway.dispatch(owner, 's', cli('SERVICE_KEY'))).toMatchObject({
    outcome: 'executed', status: 200, truncated: true, data: { stdout: '[redacted]', exitCode: 0 },
  });
});

it('uses the configured issuer, consumes a temporary SSH identity, and redacts both output fields', async ctx => {
  const registry = resolveKeyring({ services: [
    { kind: 'http', id: 'issuer', origin: root, read: { kind: 'bearer', tokenEnv: 'READ_TOKEN' }, readPathPrefixes: [] },
    { kind: 'ssh', id: 'ssh', host: 'target', hostKey: 'ssh-ed25519 test', auth: {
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
  expect(result).toMatchObject({ outcome: 'executed', data: '[redacted]/[redacted]' });
});

it('never uses error payloads as branch evidence for the pipeline replay key', async ctx => {
  let reads = 0, sends = 0;
  const { gateway } = setup(ctx, { fetch: async (_, init) => {
    if (init?.method === 'GET') return Response.json({ commit: { id: String(++reads).repeat(40) } }, { status: 503 });
    sends++;
    return Response.json({ id: 10 });
  } });
  const trigger = git({ action: 'trigger_pipeline', ref: 'detent/task' });
  expect(await gateway.dispatch(owner, 's', trigger)).toMatchObject({ outcome: 'executed' });
  expect(await gateway.dispatch(owner, 's', trigger)).toMatchObject({ outcome: 'denied' });
  expect(sends).toBe(1);
});

it('stops AUTO writes when the clearinghouse is unavailable without blocking AUTO reads', async ctx => {
  const send = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'POST') return Response.json({ id: 99 });
    return Response.json({ commit: { id: sha } });
  });
  const { gateway, ledger } = setup(ctx, { fetch: send });
  ledger.assertAvailable = () => { throw Error('LEDGER_UNAVAILABLE'); };
  expect(await gateway.dispatch(owner, 's', http())).toMatchObject({ outcome: 'executed', status: 200 });
  const trigger: GatewayActionRequest = { carrier: 'git', serviceId: 'git', action: 'trigger_pipeline', repo: 7, ref: 'detent/task' };
  expect(await gateway.dispatch(owner, 's', trigger)).toMatchObject({ tier: 'DENY', outcome: 'denied', reason: 'EXCHANGE_FAILED' });
  expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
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

it('keeps ETag-only prechecks valid across volatile body timestamps while blocking ETag drift', async ctx => {
  let etag = '"rev-1"', tick = 0;
  const { gateway } = setup(ctx, { fetch: async (_, init) => {
    if (init?.method === 'POST') return Response.json({ ok: true });
    return new Response(JSON.stringify({ version: '1.0.0', updatedAt: 't-' + ++tick }), { headers: { etag } });
  } });
  const precheck = { carrier: 'http' as const, serviceId: 'api', path: '/items', expectedEtag: '"rev-1"' };
  const p1 = await propose(gateway, { precheck }, http('POST', '/items'));
  expect((await gateway.commit(p1.id, await approve(gateway, p1))).status).toBe('confirmed');
  const p2 = await propose(gateway, { precheck }, http('POST', '/items'));
  await gateway.bind(p2.id, owner, 'thread', 3);
  const v2 = await gateway.authorizeVote(p2.id, 'one/2');
  if (!v2.ready) throw Error('MISSING_VOTE');
  etag = '"rev-2"';
  expect((await gateway.commit(p2.id, v2.grantId)).status).toBe('stale');
});

it('keeps archive bytes intact on bootstrap and blocks embedded credentials before encoding', async ctx => {
  const bytes = Buffer.from([31, 139, 8, 0, 255, 128]);
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(bytes))
    .mockResolvedValueOnce(new Response(Buffer.concat([bytes, Buffer.from(env.READ_TOKEN)])))
    .mockResolvedValueOnce(new Response(env.DB_PASSWORD))
    .mockResolvedValueOnce(new Response('plain ' + env.READ_TOKEN))
    .mockResolvedValueOnce(new Response('plain'));
  const { gateway } = setup(ctx, { currentHub: () => undefined, fetch: async (url, init) =>
    new URL(String(url)).pathname.endsWith('/projects/7')
      ? Response.json({ id: 7, path_with_namespace: 'group/app' }) : send(url, init) });
  const request = (responseMode: string) => git({ action: 'api_get', path: '/repository/archive.tar.gz', responseMode });
  const binary = request('base64');
  expect(await gateway.dispatch(owner, 'archive', binary)).toMatchObject({ read: true, data: bytes.toString('base64') });
  const service = keyring.get('git');
  if (service?.kind !== 'git' || binary.carrier !== 'git') throw Error('WRONG_SERVICE');
  await expect(executeGitAction(service, binary, { fetch: send })).rejects.toThrow('SECRET_LEAK_BLOCKED');
  expect(await gateway.dispatch(owner, 'archive', binary)).toMatchObject({ outcome: 'denied' });
  expect(await gateway.dispatch(owner, 'archive', request('text'))).toMatchObject({ data: 'plain [redacted]' });
  expect(await gateway.dispatch(owner, 'archive', request('json'))).toMatchObject({ outcome: 'denied' });
});

it('enforces command classifications against the resolved write identity and emergency holds', async ctx => {
  const restricted = new Map([...keyring].map(([id, service]) => [id, { ...service, canWrite: false }]));
  const { gateway } = setup(ctx, { keyring: restricted });
  for (const req of [ssh('uptime', { stdin: '' }), ssh('uptime', { readOnly: false }),
    action({ carrier: 'cli', serviceId: 'cli', args: ['show'], env: { MODE: 'x' } })]) expect(isRead(req)).toBe(false);
  for (const req of [ssh('restart'), cli('set'), ...['-rf', '-ffoo', '-ofoo', '-cfoo', '-fval'].map(f => cli('show', f))]) {
    expect(classify(req)).toMatchObject({ tier: 'GATED', read: false });
    expect(await gateway.dispatch(owner, 's', req)).toMatchObject({ reason: 'MISSING_WRITE_IDENTITY' });
  }
  for (const req of [ssh('uptime'), cli('show')]) expect(classify(req)).toMatchObject({ tier: 'AUTO', read: true });
  const send = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
  const held = setup(ctx, { fetch: send, killSwitch: { assertNotHeld() { throw Error('PROTECTION_HELD'); } } }).gateway;
  for (const req of [push('detent/work'), ssh('restart'), cli('set')])
    expect(await held.dispatch(owner, 's', req)).toMatchObject({ reason: 'PROTECTION_HELD' });
  expect(send).not.toHaveBeenCalled();
  expect(await held.dispatch(owner, 's', http())).toMatchObject({ read: true, status: 200 });
});

it('allows metadata but reserves signing and authentication headers', () => {
  const check = (name: string) => classify(http('GET', '/', { headers: { [name]: 'x' } }));
  for (const key of ['x-amz-meta-tag', 'x-amz-acl']) expect(check(key).read).toBe(true);
  for (const key of ['security-token', 'date', 'content-sha256', 'credential', 'signature', 'algorithm', 'signedheaders', 'expires'])
    expect(check('X-Amz-' + key).reason).toBe('HEADER_DENIED');
});

it('retries unkeyed AUTO writes only after pre-send failure or definite refusal', async ctx => {
  const send = vi.fn<typeof fetch>().mockRejectedValueOnce(Error('lookup unavailable'))
    .mockImplementation(async (_, init) => {
      if (init?.method === 'GET') return Response.json({ commit: { id: sha } });
      return new Response(null, { status: init?.method === 'HEAD' ? 404 : 201 });
    });
  const { gateway } = setup(ctx, { fetch: send });
  const run = () => gateway.dispatch(owner, 's', push('detent/work'));
  expect(await run()).toMatchObject({ reason: 'EXCHANGE_FAILED' });
  expect(await run()).toMatchObject({ status: 201 });
  const edit = git({ action: 'open_mr', sourceBranch: 'dev', targetBranch: 'main', title: 'change' });
  const open = (session: string, meta?: GatewayCallMeta) => gateway.dispatch(owner, session, edit, meta);
  send.mockResolvedValueOnce(new Response(null, { status: 422 }));
  expect(await open('retry')).toMatchObject({ status: 422 });
  expect(await open('retry')).toMatchObject({ status: 201 });
  expect(await open('retry')).toMatchObject({ outcome: 'denied' });
  send.mockResolvedValueOnce(new Response(null, { status: 422 }));
  const key = { idempotencyKey: 'stable' };
  expect(await open('key', key)).toMatchObject({ status: 422 });
  expect(await open('key', key)).toMatchObject({ outcome: 'denied' });
  send.mockRejectedValueOnce(Error('connection failed', { cause: { code: 'ECONNREFUSED', syscall: 'connect' } }));
  expect(await open('offline')).toMatchObject({ reason: 'EXCHANGE_FAILED' });
  expect(await open('offline')).toMatchObject({ status: 201 });
  send.mockRejectedValueOnce(Error('lost response'));
  expect(await open('lost')).toMatchObject({ reason: 'SEND_UNCERTAIN' });
  expect(await open('lost')).toMatchObject({ outcome: 'denied' });
  send.mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect(await open('ambiguous')).toMatchObject({ status: 503 });
  expect(await open('ambiguous')).toMatchObject({ outcome: 'denied' });
});

it('distinguishes fresh redeployments while preserving one attempt per proposal and explicit deduplication', async ctx => {
  const send = vi.fn<typeof fetch>(async () => Response.json({ revision: 'v1' }));
  const { gateway, attempts } = setup(ctx, { fetch: send });
  const deploy = async (version: string, note: number) => {
    const p = await propose(gateway, {}, http('POST', '/deploy', { body: { version } }));
    await gateway.bind(p.id, owner, 'thread', 3);
    const vote = await gateway.authorizeVote(p.id, 'one/' + note);
    if (!vote.ready) throw Error('MISSING_VOTE');
    const first = await gateway.commit(p.id, vote.grantId);
    expect(first.status).toBe('confirmed');
    expect(await gateway.commit(p.id, vote.grantId)).toEqual(first);
    return p;
  };
  const first = await deploy('v2', 1);
  await deploy('v1', 2);
  const next = await deploy('v2', 3);
  expect(first.requestDigest).toBe(next.requestDigest);
  expect(first.effectId).not.toBe(next.effectId);
  expect(attempts.size).toBe(3);
  expect(send).toHaveBeenCalledTimes(3);
  for (const meta of [{ idempotencyKey: 'release' }, { precheck }])
    expect((await propose(gateway, meta)).effectId).toBe((await propose(gateway, meta)).effectId);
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
  await expect(restarted.authorizeByPolicy(p.id, 'limited')).rejects.toThrow('ALREADY_REJECTED');
  expect(await gateway.voted(p.id)).toBe(false);
  const another = await propose(gateway);
  await gateway.bind(another.id, owner, 'thread', 4);
  await gateway.authorizeVote(another.id, 'one/3');
  await expect(gateway.rejectVote(another.id, 'two')).rejects.toThrow('ALREADY_AUTHORIZED');
});

it('rejects unknown webhook event keys such as notes_events at schema validation time', () => {
  expect(gatewayActionRequestSchema.safeParse({
    carrier: 'git', serviceId: 'gitlab', action: 'configure_webhook', repo: 1,
    url: 'https://example.org/hook', events: { notes_events: true },
  }).success).toBe(false);
  expect(gatewayActionRequestSchema.safeParse({
    carrier: 'git', serviceId: 'gitlab', action: 'configure_webhook', repo: 1,
    url: 'https://example.org/hook', events: { note_events: true, pipeline_events: true },
  }).success).toBe(true);
});

it.for(['````', '   ~~~~'])('keeps XML literal across a long %s plan fence', async (fence, ctx) => {
  const { gateway } = setup(ctx);
  const header = fence + 'json';
  const plan = ['# Review', header, '审'.repeat(10_650), '<secret-tag>', '<item>show me</item>',
    '</secret-tag>', signingKey, fence, 'after the example'].join('\n');
  const proposal = await propose(gateway, {}, action({ carrier: 'plan', serviceId: 'plan', plan }));
  const parts = renderApprovalCard(proposal, true, signingKey);
  const code = parts.filter(part => part.kind === 'prose' && part.value.includes('```json'));
  expect(code).toHaveLength(2);
  for (const part of code) {
    expect(Buffer.byteLength(part.value)).toBeLessThanOrEqual(32_000);
    expect(part.value.endsWith('```')).toBe(true);
  }
  const text = parts.map(part => part.value).join('');
  expect(text).toContain('<secret-tag>');
  expect(text).toContain('<item>show me</item>');
  expect(text).toContain('</secret-tag>');
  expect(text).toContain('after the example');
  expect(text).not.toContain(signingKey);
});

it('preserves four spaces of Python indentation after splitting an indented plan fence', async ctx => {
  const { gateway } = setup(ctx);
  const plan = ['# Review', '   ~~~python', '   # ' + 'x'.repeat(31_980), '   if ready:', '       deploy()', '   ~~~'].join('\n');
  const p = await propose(gateway, {}, action({ carrier: 'plan', serviceId: 'plan', plan }));
  const text = renderApprovalCard(p, true, signingKey).map(part => part.value).join('\n');
  expect(text).toContain('\n    deploy()\n');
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

it('masks credentials before splitting complete multibyte plan details', async ctx => {
  const { gateway } = setup(ctx, { keyring: new Map() });
  const request = { carrier: 'plan', serviceId: 'plan', plan: '# Review' } as const;
  const p = await propose(gateway, {}, action(request));
  const prefix = '# Release\nBasic opaque-value\n--password "two words"\n--token=hidden\n';
  const tail = '\n最后一行必须完整';
  const long = prefix + '审'.repeat(30_000) + tail;
  expect(() => gatewayActionRequestSchema.parse({ ...request, plan: long })).toThrow('Plan exceeds 65536 UTF-8 bytes.');
  const expanded = prefix + 'sk-x '.repeat(120) + '审'.repeat(21_600) + tail;
  expect(gatewayActionRequestSchema.parse({ ...request, plan: expanded })).toMatchObject({ plan: expanded });
  for (const plan of [long, expanded]) {
    const parts = renderApprovalCard({ ...p, frozenRequest: { ...request, plan } }, true, signingKey);
    const text = parts.map(part => part.value).join('');
    expect(text).not.toMatch(/opaque-value|two words|hidden|sk-x|\ufffd/);
    expect(text).toContain(tail.trim());
    expect(text).toContain('审'.repeat(plan === long ? 30_000 : 21_600));
  }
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

it('surfaces invalid read responses without exposing write failures', async ctx => {
  const { gateway } = setup(ctx, { fetch: async () => new Response('not-json') });
  expect(await gateway.dispatch(owner, 's', http('GET', '/read', { responseMode: 'json' })))
    .toMatchObject({ outcome: 'denied', reason: 'INVALID_RESPONSE' });
  const invalid = setup(ctx, { fetch: async () => { throw Error('INVALID_RESPONSE'); } });
  expect(await invalid.gateway.dispatch(owner, 's', push('detent/feature')))
    .toMatchObject({ outcome: 'denied', reason: 'EXCHANGE_FAILED' });
});

it('reports a stale work branch before sending any automatic push', async ctx => {
  const fetch = vi.fn(async () => Response.json({ commit: { id: 'b'.repeat(40) } }));
  const { gateway } = setup(ctx, { fetch });
  expect(await gateway.dispatch(owner, 's', push('detent/feature')))
    .toMatchObject({ outcome: 'denied', reason: 'STALE' });
  expect(fetch).toHaveBeenCalledOnce();
});
