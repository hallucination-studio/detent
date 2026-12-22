import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { request as socketRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import { expect, it, vi, type TestContext } from 'vitest';
import type { Attempt, Grant, Receipt } from '../../clearinghouse/src/index.ts';
import { renderApprovalCard, renderReceiptCard } from '../cards.ts';
import { gatewayActionRequestSchema, hubGovernanceSchema, type ActionProposal, type GatewayActionRequest,
  type GatewayCallMeta, type GatewayService, type HubSnapshot, type Partition } from '../contracts.ts';
import { authorityFromVerifier } from '../gateway/authority.ts';
import { classifyRequest } from '../gateway/classifier.ts';
import { RatchetGateway, type GatewayOptions } from '../gateway/engine.ts';
import { createGatewaySocketHandler, startGatewaySocketServer } from '../gateway/socket-server.ts';
import { resolveKeyring } from '../keyring/index.ts';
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

function classify(r: GatewayActionRequest, meta?: GatewayCallMeta, hub = snapshot(), hubRepoIds: number[] = []) {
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

it('restricts SQL syntax, SSH command boundaries, hosts and CLI flags', () => {
  for (const stmt of ["SELECT 'a;b'", 'SHOW TABLES', 'DESCRIBE x', 'EXPLAIN SELECT * FROM reports.t'])
    expect(classify(sql(stmt)).tier).toBe('AUTO');
  for (const stmt of ['SELECT 1; SELECT 2', 'UPDATE t SET i=1', 'SELECT * FROM private.t', 'SELECT 1 FOR UPDATE',
    'SELECT 1 INTO OUTFILE x', 'SELECT /*!50000 1 */']) expect(classify(sql(stmt)).reason).toBe('SQL_READ_ONLY');
  for (const cmd of ['uptime', 'df -h', 'systemctl status unit']) expect(classify(ssh(cmd)).tier).toBe('AUTO');
  for (const cmd of ['uptimex', 'df;x', 'df && x', 'df || x', 'df | x', 'df >x', 'df >>x', 'df `x`', 'df $(x)', 'df\nx', 'df\rx'])
    expect(classify(ssh(cmd, { readOnly: true })).tier).toBe('GATED');
  expect(classify(ssh('uptime', { targetHost: 'other' })).tier).toBe('DENY');
  expect(classify(cli('show', 'config')).tier).toBe('AUTO');
  for (const args of [['set'], ['show', '--exec'], ['show', '>out']]) expect(classify(cli(...args)).tier).toBe('GATED');
  expect(classify(cli('remove')).tier).toBe('DENY');
  expect(classify(cli('show', '\0')).tier).toBe('DENY');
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

// Fault injection only. MySQL transactions and concurrency are covered by the integration suite.
function ledgerFixture() {
  const grants = new Map<string, Grant>();
  const attempts = new Map<string, Attempt>();
  const receipts = new Map<string, Receipt>();
  const events: string[] = [];
  let epoch = 0;
  const ledger: GatewayOptions['ledger'] = {
    assertAvailable() {},
    async issueGrant(g) { grants.set(g.grantId, g); },
    async getGrant(id) { return { ...grants.get(id)!, revoked: false }; },
    async getAttempt(id) { return attempts.get(id); },
    async activeAttempt(id) { return [...attempts.values()].find(a => a.effectId === id); },
    async reserveAndAcquireEpoch(binding, initial) {
      if (!initial || attempts.has(initial.attemptId)) throw Error('DUPLICATE_EFFECT');
      events.push('prepare');
      attempts.set(initial.attemptId, { ...binding, ...initial, fencingEpoch: ++epoch,
        state: 'PREPARED', totalCount: 1, appliedCount: 0 });
      return epoch;
    },
    async markMayHaveApplied(id, fence) {
      const a = attempts.get(id)!;
      expect(a.fencingEpoch).toBe(fence);
      expect(a.state).toBe('PREPARED');
      a.state = 'MAY_HAVE_APPLIED';
      events.push('mark');
    },
    async markAborted(id) { attempts.get(id)!.state = 'ABORTED'; events.push('abort'); },
    async settleAttempt(s) {
      const attempt = attempts.get(s.attemptId)!;
      const grant = grants.get(attempt.grantId)!;
      const receipt = { ...attempt, ...s, changeDigest: grant.changeDigest, authorizedTargetsDigest: grant.authorizedTargetsDigest,
        seq: receipts.size + 1, signature: 'signed' };
      receipts.set(s.attemptId, receipt);
      attempt.state = s.outcome;
      events.push('settle');
      return receipt;
    },
    async latestReceipt(id) { return receipts.get(id); },
  };
  return { ledger, attempts, events, grants };
}

function setup(ctx: TestContext, overrides: Partial<GatewayOptions> = {}) {
  const dir = mkdtempSync('/tmp/detent-test-');
  ctx.onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const state = ledgerFixture();
  const options: GatewayOptions = { signingKey, keyring, seals: new Seals(dir, signingKey), ledger: state.ledger,
    killSwitch: { assertNotHeld: () => 0 }, currentHub: () => snapshot(), fetch: async () => Response.json({ ok: true }),
    authority: authorityFromVerifier({ async verify(challenge) {
      return { approved: true, challengeDigest: challenge.challengeDigest, approverId: challenge.source.split('/')[0] };
    } }), ...overrides };
  return { ...state, options, gateway: new RatchetGateway(options), dir };
}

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
  expect(result).toMatchObject({ outcome: 'executed', tier: 'AUTO', data: { text: '[redacted][redacted]', nested: {} } });
  expect(calls[0][0]).toBe(root + '/new/path?q=a+b');
  expect(calls[0][1].get('authorization')).toBe('Bearer ' + env.READ_TOKEN);
  expect(calls[0][1].has('x-write')).toBe(false);
  expect(calls[1][1].has('authorization')).toBe(false);
  expect(gateway.sessionReadMark('s')).toMatchObject({ sessionId: 's', maxTaintLevel: 'confidential', readCount: 2 });
  expect(onTaint.mock.calls).toEqual([['s', 'confidential'], ['s', 'confidential']]);
  expect(gateway.sessionReadMark('other')).toBeUndefined();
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
  expect(events).toEqual(['prepare', 'mark', 'send']);
  const restarted = new RatchetGateway(options);
  expect(await restarted.commit(p.id, grant)).toEqual(first);
  expect(await restarted.reconcile(p.effectId)).toEqual(first);
  state = 'ok';
  const confirmed = await restarted.reconcile(p.effectId);
  expect(confirmed).toMatchObject({ status: 'confirmed', appliedCount: 1, ledgerSeq: 1 });
  expect(await gateway.commit(p.id, grant)).toEqual(confirmed);
  expect(writes).toBe(1);
  expect(events).toEqual(['prepare', 'mark', 'send', 'settle']);
});

it('uses the HTTP rule only after precheck and budget, with the write identity, CAS and fence', async ctx => {
  let writes = 0;
  const budget = vi.fn(() => true);
  const { gateway, events } = setup(ctx, { currentHub: () => snapshot([httpRule]), onAutoApproveBudget: budget,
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
  expect(result).toMatchObject({ autoApproved: true, receipt: { status: 'confirmed', output: { result: '[redacted]' } } });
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

it('requires root votes for hub merges and re-proves delegated merges against live jobs and both diff paths', async ctx => {
  let oldPath = 'private/config', writes = 0;
  const hubRepoIds = new Set([7]);
  const { gateway } = setup(ctx, { hubRepoIds, currentHub: () => snapshot([mergeRule]),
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
  expect(await gateway.dispatch(owner, 'session', merge)).toMatchObject({ autoApproved: true, receipt: { status: 'confirmed' } });
  expect(writes).toBe(1);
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
    expect(schema.data).toHaveProperty('watch');
    expect(schema.data).toHaveProperty('governance');
    const bad = await request('dispatch', token, { owner: copy, sessionId: 'other', request: http(), extraSecret: 'do-not-echo' });
    expect(bad.status).toBe(400);
    expect(bad.data.error).toBe('INVALID_REQUEST');
    expect(Array.isArray(bad.data.issues) && bad.data.issues.length > 0).toBe(true);
    expect(JSON.stringify(bad.data)).not.toContain('do-not-echo');
    expect((await request('dispatch', token, { request: http() })).status).toBe(200);
    expect((await request('read-mark', token)).data).toMatchObject({ sessionId: 'bound', readCount: 1 });
    expect((await request('read-mark', other)).data).toBeNull();
    const { proposal } = (await request('dispatch', token, { request: http('POST') })).data;
    expect(proposal.owner).toEqual(owner);
    await gateway.commit(proposal.id, await approve(gateway, proposal));
    expect((await request('receipt/' + proposal.id, token)).data.status).toBe('confirmed');
    expect((await request('receipt/' + proposal.id, other)).status).toBe(404);
    server.revokeSessionToken(token);
    expect((await request('services', token)).status).toBe(401);
  } finally { server.clear(); }
});

it('round-trips trusted RPC including optional values and verified approval methods', async ctx => {
  const { gateway } = setup(ctx);
  const handle = createGatewayRpcHandler(gateway, signingKey);
  const server = { url: 'http://127.0.0.1' };
  const transport: typeof fetch = async (url, init) => deliver(handle, new URL(String(url)).pathname,
    new Headers(init?.headers).get('authorization') ?? '', String(init?.body));
  vi.stubGlobal('fetch', transport);
  try {
    const client = createGatewayClient(server.url, signingKey);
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
    { kind: 'http', id: 'issuer', origin: root, read: { kind: 'bearer', tokenEnv: 'READ_TOKEN' } },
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

it('stops AUTO writes when the clearinghouse is unavailable without blocking AUTO reads', async ctx => {
  const send = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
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
