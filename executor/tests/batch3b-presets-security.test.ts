import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { loadConnections } from '../../channels/config.ts';
import { assemble, encodeOverviewCommentJson, outbound, OVERVIEW_MARKER, renderOverviewSnapshot, signedReply,
  verifyOverviewSnapshot, verifyReply, type OverviewManifest, type OverviewUnit, type VerificationKey } from '../../gitlab/src/outbound.ts';
import { runPreflight } from '../../scripts/preflight.ts';
import { runIsolatedModule } from '../adapters/isolate.ts';
import { callAdapter } from '../adapters/runner.ts';
import { validateFieldMap } from '../adapters/schema.ts';
import { ExchangeSession } from '../exchange/session.ts';
import { AdapterObserver, connectionEnvelope, EphemeralSecretStore, loadHubRepository, synthesizeHubRegistrations } from '../index.ts';
import { scratch } from './delivery-fixture.ts';
import { repository } from './hub-fixture.ts';

const root = join(import.meta.dirname, '../../examples/hub-presets/adapters');
const source = (file: string) => readFileSync(join(root, file), 'utf8');

it('distinguishes a short JumpServer result from a possibly truncated bare page before filtering', async () => {
  const js = source('jumpserver/adapter.mjs');
  const resource = { allowedAssets: ['asset'], blockedAssets: [] };
  const assets = (n: number) => [{ id: 'asset' }, ...Array(n - 1).fill({ id: 'other' })];
  for (const n of [1, 99, 100]) {
    expect(await runIsolatedModule(js, 'filterAssets', { resource, data: assets(n) }))
      .toEqual({ assets: [{ id: 'asset' }], incomplete: n === 100 });
  }
  const meta = { effectId: 'task' };
  const match = { jms_external_key: meta.effectId, task_id: 'task-1' };
  const reconcile = (search: unknown) => runIsolatedModule(js, 'reconcileTemplateJob', { reads: { search }, meta });
  expect(await reconcile([match])).toEqual({ state: 'accepted', taskId: 'task-1' });
  expect(await reconcile([match, ...Array(49).fill({})])).toEqual({ state: 'unknown' });
  expect(await reconcile({ results: [match], count: 2 })).toEqual({ state: 'unknown' });
});

it('uses the current CLI observation ahead of the response and never invents output', async () => {
  const js = source('pinned-cli/service-deploy.mjs');
  const call = (ctx: object) => runIsolatedModule(js, 'reconcile', ctx);
  for (const [state, statuses] of Object.entries({
    applied: ['READY', 'applied', 'Succeeded'], rejected: ['failed', 'ERROR', 'rejected'],
    pending: ['pending', 'Running', 'in_progress'],
  })) {
    for (const status of statuses) {
      const current = { status, revision: 'r2' };
      expect(await call({ reads: { current }, response: { status: 'ready', revision: 'r1' } }))
        .toEqual({ state, output: current });
    }
  }
  for (const response of [undefined, null, {}, { revision: 'r1' }, { status: 'other', revision: 'r1' }, { status: 42 }])
    expect(await call({ response })).toEqual({ state: 'unknown' });
  expect(await call({ response: { status: 'failed', revision: ' ' } })).toEqual({ state: 'rejected' });
  expect(await call({ reads: { current: null }, response: { status: 'pending' } })).toEqual({ state: 'pending' });
});

const headSha = 'a'.repeat(40), baseSha = 'b'.repeat(40), mergedSha = 'c'.repeat(40);
const resource = { owner: 'acme', repo: 'shop', targetBranch: 'main', allowedBranchPrefixes: ['detent/'],
  allowedPaths: ['src/**'], requiredChecks: ['test'] };
const head = 'detent/fix', repo = { full_name: 'acme/shop' };
const pr = { number: 7, title: 'Fix', state: 'open', draft: false, mergeable: true, changed_files: 1,
  head: { ref: head, sha: headSha, repo }, base: { ref: 'main', sha: baseSha, repo } };
const run = { id: 12, head_sha: headSha, head_branch: head, status: 'completed', conclusion: 'success' };
const diff = { base_commit: { sha: baseSha }, files: [{ filename: 'src/shop.ts' }] };
const job = { name: 'test', head_sha: headSha, status: 'completed', conclusion: 'success' };
const proof = { effectId: 'd'.repeat(64), requestDigest: 'e'.repeat(64) };
const trailers = 'detent-effect: ' + proof.effectId + '\ndetent-request: ' + proof.requestDigest;

function github() {
  const env = { GITHUB_READ_TOKEN: randomUUID(), GITHUB_WRITE_TOKEN: randomUUID(),
    DETENT_CONNECTIONS_FILE: join(root, 'github/connections.example.json') };
  const connections = loadConnections(env);
  const c = connections.get('github')!;
  expect(connectionEnvelope.parse(c.envelope)).toMatchObject({ carrier: 'http', origin: 'https://api.github.com',
    read: { kind: 'bearer', tokenEnv: 'GITHUB_READ_TOKEN' }, write: { kind: 'bearer', tokenEnv: 'GITHUB_WRITE_TOKEN' } });
  const dir = repository();
  const files = readdirSync(join(root, 'github')).filter(name => name.endsWith('.mjs'));
  const allowedOperations = ['github.repo', 'github.pull-request', 'github.workflow-run', 'github.open-pr', 'github.merge-pr'];
  const project = { id: 'shop', owners: { project: [1] },
    resources: { app: { binding: 'github', type: 'repository', identity: resource, allowedOperations } } };
  const sha = dir.commit({ 'projects/shop.json': JSON.stringify(project),
    ...Object.fromEntries(files.map(name => ['adapters/github/' + name, source('github/' + name)])) });
  const hub = loadHubRepository(dir.repo, sha, { connections }, env);
  const host = { connections, secrets: new EphemeralSecretStore(), strictConnections: true,
    signingKey: randomUUID(), stateDir: scratch(), domain: 'ops' };
  const { registrations, readAdapters } = synthesizeHubRegistrations(hub, host);
  expect(registrations).toHaveLength(2);
  expect(readAdapters).toHaveLength(3);
  const adapter = (id: string) => hub.hubAdapters.find(a => a.meta.id === 'github.' + id)!;
  const routes: Record<string, unknown> = {
    'GET ': repo, 'GET /pulls/7': pr, 'GET /actions/runs/12': run, 'GET /pulls': [],
    'GET /branches/detent/fix': { name: head, commit: { sha: headSha } },
    'GET /branches/main': { name: 'main', commit: { sha: baseSha } },
    ['GET /compare/' + baseSha + '...' + headSha]: diff,
    ['GET /commits/' + headSha + '/check-runs']: { total_count: 1, check_runs: [job] },
    'POST /pulls': pr, 'PUT /pulls/7/merge': { merged: true, sha: mergedSha },
  };
  const writes: unknown[] = [];
  c.fetch = async (url, init) => {
    const request = new Request(url, init);
    const target = new URL(request.url);
    const read = request.method === 'GET';
    expect(request.headers.get('Authorization')).toBe('Bearer ' + (read ? env.GITHUB_READ_TOKEN : env.GITHUB_WRITE_TOKEN));
    expect(request.headers.get('Accept')).toBe('application/vnd.github+json');
    expect(request.headers.get('X-GitHub-Api-Version')).toBe('2022-11-28');
    expect(target.origin).toBe('https://api.github.com');
    const endpoint = request.method + ' ' + decodeURIComponent(target.pathname).replace(/^\/repos\/acme\/shop(?=\/|$)/, '');
    if (!read) writes.push(await request.json());
    return Object.hasOwn(routes, endpoint) ? Response.json(routes[endpoint]) : new Response(null, { status: 404 });
  };
  function session(id: string, params: object, state = {}) {
    const mod = adapter(id);
    return new ExchangeSession(host, mod, resource, validateFieldMap(mod.meta.input, params), { state, meta: proof });
  }
  return { host, adapter, routes, session, writes };
}

it('loads GitHub read adapters in a committed hub and evaluates Actions through the isolated watch hook', async () => {
  const { host, session, adapter, routes, writes } = github();
  expect(await session('repo', {}).read()).toEqual(repo);
  expect(await session('pull-request', { prNumber: 7 }).read()).toEqual(pr);
  const mod = adapter('workflow-run');
  const observer = new AdapterObserver(host);
  for (const [status, conclusion, state] of [['completed', 'success', 'applied'], ['completed', 'failure', 'rejected'],
    ['in_progress', null, 'pending'], ['completed', null, 'unknown']] as const) {
    const response = { ...run, status, conclusion };
    routes['GET /actions/runs/12'] = response;
    expect(await callAdapter(mod, 'interpret', { response })).toEqual({ state });
    expect(await observer.evaluateWatch(mod, resource, { runId: 12 }, 'confidential'))
      .toMatchObject({ terminal: status === 'completed' && conclusion !== null,
        state: state === 'pending' ? 'accepted' : state });
  }
  await expect(callAdapter(mod, 'reads', { resource: { ...resource, owner: '../other' } }, true)).rejects.toThrow();
  expect(writes).toEqual([]);
});

it('opens a scoped PR once and reconciles only a unique matching pair of trailers', async () => {
  const { session, routes, writes } = github();
  const input = { head, title: pr.title, expectedHeadSha: headSha };
  const open = session('open-pr', input);
  await open.read();
  const { state } = await callAdapter(open.adapter, 'plan', open.ctx) as { state: Record<string, unknown> };
  expect(state).toMatchObject({ headSha, baseSha });
  open.ctx.state = state;
  await open.run('shop', async () => undefined);
  expect(writes).toEqual([{ title: pr.title, head, base: 'main', body: trailers }]);
  const found = { ...pr, body: trailers };
  for (const opened of [[found], [found, found], [{ ...found, body: trailers + 'x' }], []]) {
    routes['GET /pulls'] = opened;
    const lookup = session('open-pr', input, state);
    await lookup.read('reconcileReads');
    expect(await callAdapter(lookup.adapter, 'reconcile', lookup.ctx)).toEqual(opened[0] === found && opened.length === 1
      ? { state: 'applied', output: { prNumber: 7, headSha } } : { state: 'unknown' });
  }
  expect(writes).toHaveLength(1);
});

it('gates merge on both revisions, scoped changes, complete green checks and the selected run', async () => {
  const { session, routes, writes } = github();
  const input = { prNumber: 7, expectedHeadSha: headSha, expectedBaseSha: baseSha, runId: run.id };
  const merge = session('merge-pr', input);
  await merge.read();
  const plan = (reads: object) => callAdapter(merge.adapter, 'plan', { ...merge.ctx, reads: { ...merge.ctx.reads, ...reads } });
  for (const override of [
    { checks: { total_count: 1, check_runs: [{ ...job, conclusion: 'failure' }] } },
    { checks: { total_count: 2, check_runs: [job] } },
    { checks: { total_count: 1, check_runs: [{ ...job, head_sha: baseSha }] } },
    { run: { ...run, conclusion: 'failure' } }, { pr: { ...pr, mergeable: null } },
    { pr: { ...pr, head: { ...pr.head, sha: baseSha } } },
    { base: { name: 'main', commit: { sha: headSha } } },
    { diff: { ...diff, files: [{ filename: 'src/shop.ts', previous_filename: 'private/a' }] } },
  ]) expect(await plan(override)).toMatchObject({ check: false });
  expect(writes).toHaveLength(0);
  const { state } = await plan({}) as { state: Record<string, unknown> };
  expect(state).toMatchObject({ headSha, baseSha });
  merge.ctx.state = state;
  await merge.run('shop', async () => undefined);
  expect(writes).toEqual([{ sha: headSha, merge_method: 'merge', commit_message: trailers }]);
  routes['GET /pulls/7'] = { ...pr, merged: true, merge_commit_sha: mergedSha };
  for (const parent of [baseSha, mergedSha]) {
    routes['GET /commits/' + mergedSha] = { sha: mergedSha, parents: [{ sha: parent }, { sha: headSha }],
      commit: { message: 'Merge\n\n' + trailers } };
    const lookup = session('merge-pr', input, state);
    await lookup.read('reconcileReads');
    expect(await callAdapter(lookup.adapter, 'reconcile', lookup.ctx)).toEqual(parent === baseSha
      ? { state: 'applied', output: { mergeCommitSha: mergedSha, headSha, baseSha } } : { state: 'unknown' });
  }
  expect(writes).toHaveLength(1);
});

const activeKey = randomUUID(), old = randomUUID();
const ring: VerificationKey = { activeKey, activeKeyId: 'current', verifyKeys: { old } };
const time = '2026-12-22T01:02:03.000Z';
const digest = 'f'.repeat(64);
const fields = { v: 1, conversationRef: digest, turnRef: digest, phase: 'sealed', status: 'done', time } as const;

it('rotates reply keys without changing legacy bytes or accepting unknown IDs or short keys', () => {
  const legacy = assemble(signedReply('ok', fields, activeKey));
  expect(legacy).not.toContain('keyId');
  expect(verifyReply(legacy, ring)).toEqual(fields);
  for (const [keyId, key] of [['current', activeKey], ['old', old]]) {
    const meta = { ...fields, keyId };
    const reply = assemble(signedReply('ok', meta, key));
    expect(verifyReply(reply, key)).toEqual(meta);
    expect(verifyReply(reply, ring)).toEqual(meta);
    expect(verifyReply(reply, { activeKey, activeKeyId: 'different', verifyKeys: {} })).toBeUndefined();
    expect(verifyReply(reply.replace('"keyId":', '"keyId":"bad","keyId":'), ring)).toBeUndefined();
  }
  const unknown = assemble(signedReply('ok', { ...fields, keyId: 'missing' }, activeKey));
  expect(verifyReply(unknown, ring)).toBeUndefined();
  expect(verifyReply(unknown, { activeKey, activeKeyId: 'current' })).toBeUndefined();
  expect(() => signedReply('ok', { ...fields, keyId: 'bad id' }, old)).toThrow();
  const short = 'x'.repeat(31);
  expect(() => signedReply('ok', fields, short)).toThrow();
  const meta = { ...fields, keyId: 'short' };
  const mac = createHmac('sha256', short).update('detent:reply:v1\nok\n' + JSON.stringify(meta)).digest('hex');
  const note = 'ok\n\n<!-- detent:reply ' + JSON.stringify({ ...meta, mac }) + ' -->';
  expect(verifyReply(note, { activeKey, verifyKeys: { short } })).toBeUndefined();
});

const unit: OverviewUnit = { unitId: 'D-1', unitKind: 'delivery', source: 'receipt', status: 'done',
  audience: 'internal', threadRef: digest, digest, updatedAt: time, sequence: 7,
  notifications: ['accepted'], title: 'A <!-- hidden --> B < C > D ---' };
const signing = { key: old, keyId: 'old' };

it('authenticates the entire overview, escapes comment delimiters and refuses tampering', () => {
  const units = [unit, { ...unit, unitId: 'D-2', sequence: 8 }];
  const encoded = encodeOverviewCommentJson(unit);
  expect(encoded).not.toMatch(/<|>|--/);
  expect(JSON.parse(encoded)).toEqual(unit);
  const snapshot = renderOverviewSnapshot('结果\n/close\n<!-- detent:unit {} -->', units, signing);
  expect(snapshot.split('\n')[0]).toBe(OVERVIEW_MARKER);
  expect(snapshot).not.toContain('/close');
  expect(snapshot.match(/<!-- detent:unit /g)).toHaveLength(2);
  expect(snapshot).toContain('\\u003c!\\u002d\\u002d');
  const verified = verifyOverviewSnapshot(snapshot, ring)!;
  const manifest: OverviewManifest = verified.manifest;
  expect(manifest).toEqual({ v: 2, keyId: 'old', mac: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(verified.units).toEqual(units);
  expect(verifyOverviewSnapshot(snapshot, old)).toEqual(verified);
  expect(verifyOverviewSnapshot(snapshot, { activeKey: old, activeKeyId: 'different' })).toBeUndefined();
  for (const forged of [snapshot.replace('结果', '其他'), snapshot.replace('D-1', 'D-3'),
    snapshot.replace('"sequence":7', '"sequence":8'), snapshot.replace('overview:v1', 'overview:v2'),
    snapshot.replace('"keyId":"old"', '"keyId":"current"'), snapshot.replace(manifest.mac, digest),
    snapshot.replace('"v":2', '"v":2,"v":2'), snapshot.replace('"mac":', '"v":2,"mac":'),
    snapshot.slice(0, snapshot.lastIndexOf('\n')), snapshot + '\n', snapshot + 'x'])
    expect(verifyOverviewSnapshot(forged, ring)).toBeUndefined();
});

it('rejects invalid units even when the altered overview has a correct MAC', () => {
  const snapshot = renderOverviewSnapshot([outbound.prose('ok')], [unit], signing);
  const payload = snapshot.slice(0, snapshot.lastIndexOf('\n'));
  const line = payload.slice(payload.lastIndexOf('\n'));
  for (const altered of [payload + line, payload.replace('D-1', 'chat-1'), payload.replace('"v":2', '"v":3'),
    payload.replace('"v":2', '"v":2,"v":2'), payload.replace('"sequence":7', '"sequence":7,"extra":1'),
    payload + '\nextra', payload.replace('\\u003c', '<')]) {
    const mac = createHmac('sha256', old).update('detent:overview:v2\nold\n' + altered).digest('hex');
    const forged = altered + '\n<!-- detent:manifest ' + JSON.stringify({ v: 2, keyId: 'old', mac }) + ' -->';
    expect(verifyOverviewSnapshot(forged, ring)).toBeUndefined();
  }
});

it('refuses sensitive or incomplete projections and counts UTF-8 bytes including all comments', () => {
  for (const units of [[], [unit, unit], [{ ...unit, unitId: 'chat-42' }], [{ ...unit, unitKind: 'conversation' }],
    [{ ...unit, digest: undefined }], [{ ...unit, rawReceipt: 'private' }]])
    expect(() => renderOverviewSnapshot('ok', units as OverviewUnit[], signing)).toThrow();
  expect(() => renderOverviewSnapshot('ok', [unit], { ...signing, key: 'short' })).toThrow();
  expect(() => renderOverviewSnapshot('ok', [unit], { ...signing, keyId: 'bad id' })).toThrow();
  expect(() => renderOverviewSnapshot('secret', [unit], { ...signing, secrets: ['secret'] })).toThrow();
  expect(() => renderOverviewSnapshot('ok', [unit], { ...signing, secrets: ['hidden'] })).toThrow();
  const available = 128 * 1024 - Buffer.byteLength(renderOverviewSnapshot('', [unit], signing));
  const body = '测'.repeat(Math.floor(available / 3)) + 'a'.repeat(available % 3);
  const exact = renderOverviewSnapshot(body, [unit], signing);
  expect(Buffer.byteLength(exact)).toBe(128 * 1024);
  expect(verifyOverviewSnapshot(exact, ring)?.units).toEqual([unit]);
  expect(() => renderOverviewSnapshot(body + 'a', [unit], signing)).toThrow();
  expect(verifyOverviewSnapshot(exact + 'a', ring)).toBeUndefined();
});

it('encodes GitLab namespace paths once and leaves numeric IDs alone', async () => {
  const request = vi.fn<typeof fetch>(async () => Response.json({}));
  const gitlab = { baseUrl: 'https://git.example', tokenEnv: 'READ', projectIds: [5, ' org/team/shop '] };
  const opts = { fetch: request, env: { READ: randomUUID() } };
  expect((await runPreflight({ gitlab }, opts)).ok).toBe(true);
  expect(request.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    '/api/v4/user', '/api/v4/projects/5', '/api/v4/projects/org%2Fteam%2Fshop',
  ]);
  for (const id of ['/shop', 'org/', 'a/../shop', 'shop?', 'a#b', '\ud800']) {
    const report = await runPreflight({ gitlab: { ...gitlab, projectIds: [id] } }, opts);
    expect(report.checks[0].code).toBe('INVALID_CONFIG');
  }
  expect(request).toHaveBeenCalledTimes(3);
});

it('checks model credentials without sending prompts and never echoes keys or server bodies', async () => {
  const key = randomUUID();
  const model = { baseUrl: 'https://model.example/v1/', apiKeyEnv: 'MODEL' };
  const request = vi.fn<typeof fetch>(async () => new Response(key, { status: 403 }));
  const opts = { env: { MODEL: key }, fetch: request };
  expect((await runPreflight({ model }, opts)).checks[0].code).toBe('KEY_PRESENT');
  expect((await runPreflight({ model }, { env: {}, fetch: request })).checks[0].code).toBe('MISSING_ENV');
  expect(request).not.toHaveBeenCalled();
  for (const provider of ['anthropic', 'openai-compatible', 'deepseek-official'] as const) {
    const report = await runPreflight({ model: { ...model, provider, probeModels: true } }, opts);
    const [url, init] = request.mock.calls.at(-1)!;
    expect(url).toBe('https://model.example/v1/models');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', signal: expect.any(AbortSignal) });
    expect(init?.body).toBeUndefined();
    expect(init?.headers).toEqual(provider === 'anthropic' ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
      : { Authorization: 'Bearer ' + key });
    expect(report.checks).toMatchObject([{ status: 'fail', code: 'HTTP_403' }]);
    expect(JSON.stringify(report)).not.toContain(key);
  }
});

it('inspects rootless mode and optional image rules without launching containers', async () => {
  const dockerSecurityOptions = vi.fn(async () => '[name=seccomp,profile=builtin name=rootless]');
  const opts = { dockerSecurityOptions, platform: 'linux' as const, env: { DETENT_ALLOWED_LAB_IMAGES:
    'registry.example:5000/lab/,lab:tag,sha256:' + digest } };
  const isolation = { driver: 'auto' as const, checkDocker: true };
  expect((await runPreflight({ isolation }, opts)).checks[0].status).toBe('ok');
  dockerSecurityOptions.mockResolvedValueOnce('[name=not-rootless]');
  expect((await runPreflight({ isolation }, opts)).checks[0].code).toBe('DOCKER_NOT_ROOTLESS');
  expect((await runPreflight({ isolation: { checkDocker: false } }, opts)).checks[0].status).toBe('warn');
  for (const value of ['', 'bad image', 'sha256:abcd', '../lab']) {
    const report = await runPreflight({ isolation }, { ...opts, env: { DETENT_ALLOWED_LAB_IMAGES: value } });
    expect(report.checks[0].code).toBe('INVALID_LAB_IMAGES');
  }
  expect(dockerSecurityOptions).toHaveBeenCalledTimes(2);
});

it('fails before dialing MySQL for missing credentials or disabled production verification', async () => {
  const mysql = { host: 'mysql.example', user: 'reader', passwordEnv: 'DB_PASSWORD' };
  expect((await runPreflight({ mysql }, { env: {} })).checks).toMatchObject([{ status: 'fail', code: 'MISSING_ENV' }]);
  const env = { DB_PASSWORD: randomUUID(), DETENT_STORAGE_PROFILE: 'production' };
  const report = await runPreflight({ mysql: { ...mysql, sslRejectUnauthorized: false } }, { env });
  expect(report.checks).toMatchObject([{ status: 'fail', code: 'MYSQL_TLS_REQUIRED' }]);
  expect(JSON.stringify(report)).not.toContain(env.DB_PASSWORD);
});
