import { createHash, createHmac, randomUUID } from 'node:crypto';
import { cpSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadConnections } from '../../channels/config.ts';
import { ensureGitLabConnection } from '../../channels/gitlab/connections.ts';
import type { Attempt, Receipt } from '../../clearinghouse/src/index.ts';
import { AdapterObserver, EphemeralSecretStore, Executor, Seals, admitHttpRequest, authorityFromVerifier,
  buildZipArchive, connectionEnvelope, evaluateCapabilityCheck, extractZipArchive, loadHubRepository,
  samePathTemplate, synthesizeHubRegistrations, type HubRepository, type SshRunner } from '../index.ts';
import { ExchangeSession } from '../exchange/session.ts';
import { callAdapter, loadAdapterModule, runInterpret, runVerify } from '../adapters/runner.ts';
import { bounds } from '../connectors/types.ts';
import { digest } from '../seal.ts';
import { scratch, trialLedger } from './delivery-fixture.ts';
import { repository } from './hub-fixture.ts';

const root = join(import.meta.dirname, '../../examples/hub-presets');
const A = 'gitlab-jumpserver-helm-ansible', B = 'gitlab-argocd-gitops';
const room = { channel: 'gitlab', projectId: 101, topic: 'issue/3', threadScope: 'timeline',
  permissionDomain: 'ops', speakerId: '9', audience: 'confidential', internal: false } as const;
const source = 'a'.repeat(40), target = 'b'.repeat(40), merged = 'c'.repeat(40), other = 'd'.repeat(40);
const json = (body: unknown, status = 200) => Response.json(body, { status });
const miss = () => json({}, 404);
const env = {
  GITLAB_BASE_URL: 'https://git.example/api/v4', GITLAB_READ_TOKEN: randomUUID(), GITLAB_WRITE_TOKEN: randomUUID(),
  GITLAB_WEBHOOK_SECRET: randomUUID(), JMS_READ_KEY_ID: 'reader', JMS_WRITE_KEY_ID: 'writer',
  JMS_READ_KEY_SECRET: randomUUID(), JMS_WRITE_KEY_SECRET: randomUUID(), MONITORING_READ_TOKEN: randomUUID(),
  ARGOCD_READ_TOKEN: randomUUID(), ARGOCD_WRITE_TOKEN: randomUUID(),
};
const ephemeral = randomUUID();
function clean(value: unknown) {
  const data = JSON.stringify(value);
  for (const s of [...Object.values(env).filter(v => v.length === 36), ephemeral]) expect(data).not.toContain(s);
}

function assemble(stack: string, template = false) {
  const repo = repository();
  const path = join(root, stack);
  const connections = ensureGitLabConnection(loadConnections({ ...env, DETENT_CONNECTIONS_FILE: join(path, 'connections.example.json') }), env);
  for (const { envelope } of connections.values()) connectionEnvelope.parse(envelope);
  if (!template) cpSync(join(path, 'hub'), repo.repo, { recursive: true });
  for (const pack of ['gitlab', 'monitoring', stack === A ? 'jumpserver' : 'argocd'])
    cpSync(join(root, 'adapters', pack), join(repo.repo, 'adapters', pack), { recursive: true });
  const load = (files: Record<string, string>) => loadHubRepository(repo.repo, repo.commit(files), { connections }, env);
  const hub = load(template ? { 'projects/example.yaml':
    readFileSync(join(root, '../../colleague/skills/hub-onboarding/templates/project.yaml'), 'utf8') } : {});
  const host = { connections, signingKey: randomUUID(), stateDir: scratch(), domain: 'ops', strictConnections: true,
    defaultIdentityPrefix: 'gitlab:', secrets: new EphemeralSecretStore() };
  const register = (current = hub) => synthesizeHubRegistrations(current, { ...host, secrets: new EphemeralSecretStore() });
  return { register, load, hub, host, connections };
}

// Only the ledger transport is replaced. Keep the same attempts, grant and on-disk seals across host restarts.
function accounting() {
  const { ledger, grants } = trialLedger();
  const attempts = new Map<string, Attempt>(), receipts = new Map<string, Receipt>();
  let epoch = 0;
  ledger.getAttempt = async id => attempts.get(id);
  ledger.activeAttempt = async id => [...attempts.values()].find(a => a.effectId === id);
  ledger.latestReceipt = async id => receipts.get(id);
  ledger.reserveAndAcquireEpoch = async (r, a) => {
    const fencingEpoch = ++epoch;
    if (a) attempts.set(a.attemptId, { ...r, ...a, fencingEpoch, totalCount: r.requestedBudget,
      state: 'PREPARED', appliedCount: 0 });
    return fencingEpoch;
  };
  ledger.markMayHaveApplied = async id => {
    const attempt = attempts.get(id)!;
    if (attempt.state !== 'PREPARED') throw Error('REPLAY');
    attempt.state = 'MAY_HAVE_APPLIED';
    attempt.dispatchedAt = new Date().toISOString();
  };
  ledger.settleAttempt = async ({ verifiedOutput, ...s }) => {
    const a = attempts.get(s.attemptId)!;
    const grant = grants.find(g => g.grantId === a.grantId)!;
    const receipt = { ...a, ...s, seq: receipts.size + 1, signature: digest(s), changeDigest: grant.changeDigest,
      authorizedTargetsDigest: grant.authorizedTargetsDigest };
    clean([receipt, verifiedOutput]);
    receipts.set(s.attemptId, receipt);
    Object.assign(a, { state: s.outcome, appliedCount: s.appliedCount, verifiedOutput, outputDigest: s.outputDigest });
    return receipt;
  };
  return { ledger, attempts, grants, receipts };
}

const snapshots = new Map<string, HubRepository>();
type Route = (url: URL, request: Request) => Response | Promise<Response>;
function fixture(stack: string, route: Route, sshRunner?: SshRunner) {
  // Inspect the committed modules once per stack. Each test gets separate policies, connections and seals.
  let snapshot = snapshots.get(stack);
  if (!snapshot) {
    const { hub } = assemble(stack);
    snapshots.set(stack, snapshot = { ...hub, sources: { ...hub.sources, connections: undefined } });
  }
  const hub = structuredClone(snapshot);
  const connections = ensureGitLabConnection(loadConnections({ ...env,
    DETENT_CONNECTIONS_FILE: join(root, stack, 'connections.example.json') }), env);
  hub.sources.connections = connections;
  const host = { connections, signingKey: randomUUID(), stateDir: scratch(), domain: 'ops', strictConnections: true,
    defaultIdentityPrefix: 'gitlab:', secrets: new EphemeralSecretStore() };
  const register = (current = hub) => synthesizeHubRegistrations(current, { ...host, secrets: new EphemeralSecretStore() });
  const { ledger, attempts, receipts, grants } = accounting();
  const dir = scratch(), key = randomUUID(), requests: string[] = [], errors: unknown[] = [];
  for (const c of connections.values()) {
    c.sshRunner = sshRunner;
    c.fetch = async (url, init) => {
      const req = new Request(url, init), u = new URL(req.url);
      requests.push(req.method + ' ' + u.pathname + u.search);
      try {
        expect(req.redirect).toBe('error');
        if (u.hostname === 'git.example')
          expect(req.headers.get('PRIVATE-TOKEN')).toBe(req.method === 'GET' ? env.GITLAB_READ_TOKEN : env.GITLAB_WRITE_TOKEN);
        else if (u.hostname === 'jump.example') {
          const read = req.method === 'GET' || u.pathname.includes('connection-token') &&
            (await req.clone().json()).account === 'auditor';
          const raw = '(request-target): ' + req.method.toLowerCase() + ' ' + u.pathname + u.search +
            '\naccept: application/json\ndate: ' + req.headers.get('date');
          const mac = createHmac('sha256', read ? env.JMS_READ_KEY_SECRET : env.JMS_WRITE_KEY_SECRET).update(raw).digest('base64');
          expect(req.headers.get('Authorization')).toBe('Signature keyId="' + (read ? 'reader' : 'writer') +
            '",algorithm="hmac-sha256",headers="(request-target) accept date",signature="' + mac + '"');
          expect(req.headers.get('accept')).toBe('application/json');
          expect(req.headers.get('X-JMS-ORG')).toBe('00000000-0000-0000-0000-000000000002');
        } else {
          expect(['argo.example', 'metrics.example']).toContain(u.hostname);
          expect(req.headers.get('Authorization')).toBe('Bearer ' + (u.hostname === 'metrics.example' ?
            env.MONITORING_READ_TOKEN : req.method === 'GET' ? env.ARGOCD_READ_TOKEN : env.ARGOCD_WRITE_TOKEN));
        }
        return await route(u, req);
      } catch (e) {
        if (!(e instanceof Error && e.message === 'DROP_REPLY')) errors.push(e);
        throw e;
      }
    };
  }
  function restart() {
    return new Executor(new Seals(dir, key), ledger, { assertNotHeld: async () => 0 }, register().registrations,
      authorityFromVerifier({ async verify({ challengeDigest, source, assurance, audienceId }) {
        return { challengeDigest, approved: source === 'note', approverId: 'gitlab:41', assurance, audienceId };
      } }, { assurance: 'strong', audienceId: 'ops' }));
  }
  const observer = new AdapterObserver(host);
  const select = (key: string, adapter: string) => {
    const a = register().readAdapters.find(a => a.key === 'order_api.' + key && a.adapterId === adapter)!;
    return [a.adapter, a.resourceSlots] as const;
  };
  async function read(key: string, adapter: string, input = {}, limits = {}) {
    const result = await observer.read(...select(key, adapter), input, room.audience, { limits: bounds.parse(limits) });
    expect(errors).toEqual([]);
    clean(result);
    return result;
  }
  async function run(operation: string, input = {}) {
    const executor = restart();
    const c = await executor.prepare(room, 'order_api.' + operation, input);
    executor.bind(c.id, room, 'ops', 1);
    const grant = await executor.authorize(c.id, 'note');
    const result = await executor.commit(c.id, grant);
    expect(errors).toEqual([]);
    clean([result, c]);
    return { c, result };
  }
  async function resume(id: string) {
    const result = await restart().advance(id);
    expect(errors).toEqual([]);
    clean(result);
    return result;
  }
  return { hub, seals: new Seals(dir, key), requests, attempts, receipts, grants, read, run, resume, restart, select, observer, register };
}

it.each([A, B])('assembles %s from one canonical copy and checks the protected Friday policy', async stack => {
  const { register, hub, host: assembleHost } = assemble(stack);
  const { registrations, readAdapters, unconfigured } = register();
  expect(unconfigured).toEqual([]);
  if (stack === A) {
    const job = hub.hubAdapters.find(a => a.meta.id === 'jumpserver.playbook-job')!;
    const session = new ExchangeSession({ connections: assembleHost.connections, secrets: new EphemeralSecretStore() },
      job, { playbookPath: 'site.yml' }, {}, { state: { commitSha: merged }, meta: { effectId: merged } });
    await expect(session.run('node', async () => undefined)).rejects.toThrow('MISSING_RESOURCE_SLOT');
  }
  const ids = new Set([...readAdapters.map(a => a.adapterId),
    ...registrations.map(r => r.policy.action.kind === 'adapter' && r.policy.action.adapterId)]);
  const unbound = hub.hubAdapters.filter(a => !ids.has(a.meta.id)).map(a => a.meta.id);
  expect(unbound).toEqual(['gitlab.create-project']);
  expect(hub.hubAdapters.length).toBe(stack === A ? 32 : 28);
  expect(registrations.some(r => r.policy.operation === 'order_api.helm_repo.gitlab.merge-mr')).toBe(true);
  expect(hub.hubSkills.map(s => s.name)).toEqual(['branch-promotion', 'release']);
  expect(hub.hubAudiences[0].id).toBe('production');
  clean({ ...hub, sources: undefined });
  for (const system of ['argocd', 'monitoring'])
    expect(readdirSync(join(root, 'adapters', system)).every(file => file.endsWith('.mjs'))).toBe(true);
  const policy = (timestampIso: string) => evaluateCapabilityCheck(hub.hubChecks[0].source,
    { operation: 'order_api.helm_repo.gitlab.merge-mr', project: 'order_api', timestampIso });
  expect(await policy('2026-12-18T23:59:59Z')).toMatchObject({ verdict: 'require', minDistinctApprovers: 2 });
  expect(await policy('2026-12-19T00:00:00Z')).toEqual({ verdict: 'pass' });
});
it('loads and binds the onboarding project template', () => {
  const { register } = assemble(A, true);
  expect(register().registrations.some(r => r.policy.operation === 'example.prod.helm.jumpserver.command-job')).toBe(true);
});

it('normalizes only parameter slots and refuses malformed paths', () => {
  const path = '/projects/{resource.projectId}/branches/{input.branch}';
  expect(samePathTemplate(path, '/projects/{resource.projectId}/branches/{read.mr.source_branch}')).toBe(true);
  for (const invalid of ['{input.projectId}', '{resource.other}'])
    expect(samePathTemplate(path, path.replace('{resource.projectId}', invalid))).toBe(false);
  for (const invalid of ['x', '/x//y', '/..', '/a b', '/x\\y', '/x?', '/x#', '/x\n'])
    expect(samePathTemplate(invalid, invalid)).toBe(false);
});

it('shares L1 across projects, never the resource slot or unregistered methods', async () => {
  const { register, load, connections } = assemble(B);
  const envelope = connections.get('argocd')!.envelope;
  const before = digest(envelope);
  const project = (appName: string) => ({ 'projects/billing.yaml': JSON.stringify({ id: 'billing', owners: { project: [7] },
    repositories: { app: { projectId: 201 } }, resources: { prod: { binding: 'argocd', type: 'argocd_app',
      identity: { appName }, allowedOperations: ['argocd.application-sync'] } } }) });
  const both = load(project('billing-prod'));
  const billing = register(both).registrations.find(r => r.policy.operation === 'billing.prod.argocd.application-sync')!;
  expect(billing.policy.action).toMatchObject({ resourceSlots: { appName: 'billing-prod' } });
  expect(billing.policy.callerProjects).toEqual(['201', 'billing']);
  expect(digest(envelope)).toBe(before);
  expect(() => load(project('order-api-prod'))).toThrow('DUPLICATE_RESOURCE_OWNERSHIP');
  const pathTemplate = '/api/v1/applications/{resource.appName}/sync';
  const request = { method: 'POST', operationId: 'sync', pathTemplate, effect: 'write' as const,
    resourceType: 'argocd_app', resourceSlots: { appName: 'billing-prod' } };
  expect(() => admitHttpRequest(envelope, { ...request, templateParams: { appName: 'order-api-prod' } }))
    .toThrow('RESOURCE_SLOT_OVERRIDE');
  for (const [method, path] of [['DELETE', '/api/v1/applications/{resource.appName}'],
    ['POST', '/api/v1/account/password'], ['POST', '/api/v1/applications/{input.appName}/sync']]) {
    expect(() => admitHttpRequest(envelope, { ...request, method, pathTemplate: path })).toThrow('OPERATION_DENIED');
    const next: HubRepository = structuredClone(both);
    const m = next.hubAdapters.find(a => a.meta.id === 'argocd.application-sync')!;
    m.moduleSource = 'export const render = () => ' + JSON.stringify([{ method, path, operation: 'sync' }]);
    const session = new ExchangeSession({ connections, secrets: new EphemeralSecretStore() }, m, request.resourceSlots, {});
    await expect(session.run('billing', async () => undefined)).rejects.toThrow('OPERATION_DENIED');
  }
});

it('limits signed asset reads and one-use KoKo logins, then settles both SSH exits independently', async () => {
  const logins: Parameters<SshRunner>[0][] = [];
  const issued: string[] = [];
  const f = fixture(A, async (url, req) => {
    if (url.pathname.endsWith('/assets/')) {
      expect(url.search).toBe('?limit=100');
      return json({ results: [{ id: 'prod-node-01', name: 'active', password: ephemeral },
        { id: 'prod-node-02', is_active: false }, { id: 'prod-quarantined' }, { id: 'foreign' }] });
    }
    expect(url.pathname).toBe('/api/v1/authentication/connection-token/');
    const body = await req.json();
    expect(body).toMatchObject({ protocol: 'ssh', connect_method: 'ssh_client' });
    issued.push(body.asset);
    return json({ id: body.asset, [body.account === 'auditor' ? 'value' : 'password']: ephemeral });
  }, async args => {
    logins.push(args);
    return { exitCode: args.username.endsWith('02') ? 1 : 0, output: 'load 1 ' + args.password + ' ' + args.username };
  });
  const inspect = (command: string, asset = 'prod-node-01') => f.read('prod.hosts', 'jumpserver.inspect-shell', { asset, command });
  expect((await f.read('prod.hosts', 'jumpserver.list-assets')).data).toMatchObject({ assets: [{ id: 'prod-node-01' }] });
  expect(await inspect('uptime')).toMatchObject({ status: 'ok', data: { exitCode: 0, output: 'load 1 [redacted] [redacted]' } });
  expect(logins[0]).toMatchObject({ username: 'JMS-prod-node-01', password: ephemeral, command: 'uptime', port: 2222 });
  for (const result of [await inspect('uptime; date'), await inspect('id'), await inspect('uptime', 'prod-quarantined')])
    expect(result.status).not.toBe('ok');
  expect(issued).toHaveLength(1);
  const { result } = await f.run('prod.hosts.jumpserver.shell-command');
  expect(result).toMatchObject({ execution: 'partial', receipt: { evidenceSummary: 'PARTIAL_HOSTS', appliedCount: 1, totalCount: 2 } });
  expect(issued.slice(1)).toEqual(['prod-node-01', 'prod-node-02']);
  expect(logins.slice(1).map(x => x.command)).toEqual(['/usr/local/bin/reload-order-api', '/usr/local/bin/reload-order-api']);
});

it('surfaces only safe account error codes from the inspect-shell credential step', async () => {
  let code = 'perm_account_invalid';
  const f = fixture(A, async url => {
    expect(url.pathname).toBe('/api/v1/authentication/connection-token/');
    return json({ code, detail: 'private detail', value: ephemeral }, 400);
  });
  const inspect = () => f.read('prod.hosts', 'jumpserver.inspect-shell', { asset: 'prod-node-01', command: 'uptime' });
  const sample = await inspect();
  expect(sample).toMatchObject({ status: 'unavailable', data: { code } });
  expect(sample.summary).toContain('HTTP_400:perm_account_invalid');
  expect(JSON.stringify(sample)).not.toContain('private detail');
  for (code of [env.JMS_READ_KEY_SECRET, 'glpat-private', 'invalid account']) {
    const rejected = await inspect();
    expect(rejected.summary).toContain('HTTP_400）');
    expect(rejected.data).toBeUndefined();
  }
});

it('recovers only a unique external key after a dropped POST, persists the discovered handle and never retries', async () => {
  let external = '', ambiguous = true, pending = true;
  const f = fixture(A, async (url, req) => {
    if (req.method === 'POST') {
      const body = await req.json();
      expect(body.job).toBe('prod-rollout');
      external = body.parameters.jms_external_key;
      throw Error('DROP_REPLY');
    }
    if (url.pathname.endsWith('/job-executions/')) {
      expect(url.search).toBe('?job=prod-rollout&limit=50');
      const run = { id: 'run-7', parameters: { jms_external_key: external } };
      return json({ results: [run, ambiguous ? { ...run, id: 'run-8' } : { id: 'other' }] });
    }
    expect(url.pathname).toBe('/api/v1/ops/job-execution/task-detail/run-7/');
    return json({ status: { value: pending ? 'running' : 'success' } });
  });
  const { c, result } = await f.run('prod.hosts.jumpserver.template-job');
  expect(result.execution).toBe('unknown');
  expect(external).toBe(c.effectId);
  expect((await f.resume(c.id)).execution).toBe('unknown');
  expect(f.requests.some(r => r.includes('task-detail'))).toBe(false);
  ambiguous = false;
  expect((await f.resume(c.id)).execution).toBe('unknown');
  pending = false;
  expect((await f.resume(c.id)).execution).toBe('confirmed');
  expect(f.requests.filter(r => r.startsWith('POST'))).toHaveLength(1);
  expect(f.requests.filter(r => r.includes('?job='))).toHaveLength(2);
  expect((await f.observer.evaluateWatch(...f.select('prod.hosts', 'jumpserver.job-status'), { taskId: 'run-7' },
    room.audience))).toMatchObject({ terminal: true, state: 'applied' });
});

function jobApi(playbook: boolean, instant = false) {
  const zip = buildZipArchive(new Map(['values/prod.yaml', 'roles/api/tasks/main.yml', 'host_vars/node.yml',
    'group_vars/all.yml', instant ? 'main.yml' : 'playbooks/site.yml'].map(path => ['root/' + path, Buffer.from(path)])));
  const calls: string[] = [], archives: string[] = [];
  let detail: object = { status: 'running' };
  const route: Route = async (url, req) => {
    if (url.hostname === 'git.example') {
      const repo = '/api/v4/projects/' + (playbook ? 103 : 102) + '/repository/';
      if (url.pathname === repo + 'commits/main') return json({ id: merged });
      expect(url.pathname).toBe(repo + 'archive.zip');
      archives.push(url.search);
      return new Response(Uint8Array.from(zip));
    }
    if (req.method === 'GET') {
      expect(url.pathname).toBe('/api/v1/ops/job-execution/task-detail/run-1/');
      return json(detail);
    }
    calls.push(url.pathname);
    if (url.pathname === '/api/v1/ops/playbooks/') {
      const form = await req.formData();
      expect(form.get('scope')).toBe('private');
      const file = form.get('path') as File;
      expect(file.name).toBe('playbook.zip');
      const tree = extractZipArchive(new Uint8Array(await file.arrayBuffer()));
      const body = (path: string) => Buffer.from(tree.get(path)!).toString();
      if (!playbook) {
        expect(body('repo/values/prod.yaml')).toBe('values/prod.yaml');
        expect(body('job.sh')).toMatch(/^#!\/bin\/sh\nset -eu\n(?:export [A-Za-z_][A-Za-z0-9_]*='[^']*'\n)*(helm upgrade|sh scripts)/);
        expect(body('job.sh')).toMatch(/export environment='(?:pre|prod)'\n/);
        expect(JSON.parse(body('main.yml'))[0].tasks[1].block[2]['ansible.builtin.command'].chdir).toContain('/repo');
      } else if (instant) expect(body('main.yml')).toBe('main.yml');
      else {
        expect(JSON.parse(body('main.yml'))).toEqual([{ import_playbook: 'playbooks/site.yml' }]);
        for (const path of ['roles/api/tasks/main.yml', 'host_vars/node.yml', 'group_vars/all.yml'])
          expect(body('playbooks/' + path)).toBe(body(path));
      }
      return json({ id: 'play-1' }, 201);
    }
    const body = await req.json();
    if (url.pathname === '/api/v1/ops/jobs/') {
      expect(body).toMatchObject({ playbook: 'play-1', type: 'playbook', runas: 'ops', instant });
      return json(instant ? { id: 'job-1', task_id: 'run-1' } : { id: 'job-1' });
    }
    expect(body.job).toBe('job-1');
    expect(body.parameters.environment).toBeTruthy();
    return json({ id: 'run-1' });
  };
  return { route, calls, archives, finish(value: object) { detail = value; } };
}
const stages = ['/api/v1/ops/playbooks/', '/api/v1/ops/jobs/', '/api/v1/ops/job-executions/'];
it.each([true, false])('pins the archive and settles a complete 9/10 recap across restart (playbook=%s)', async play => {
  const job = jobApi(play), f = fixture(A, job.route);
  const { result, c } = await f.run(play ? 'prod.ansible.jumpserver.playbook-job' : 'pre.helm.jumpserver.command-job',
    play ? {} : { commitSha: merged });
  expect(result.execution).toBe('unknown');
  expect(job.archives).toEqual(['?sha=' + merged]);
  const ok = Array.from({ length: 9 }, (_, i) => 'inventory-' + i);
  job.finish({ status: 'partial', summary: { ok } });
  expect((await f.resume(c.id)).execution).toBe('unknown');
  job.finish({ status: 'failed', summary: { ok, unreachable: { 'inventory-9': 1 } } });
  expect(await f.resume(c.id)).toMatchObject({ execution: 'partial', delivery: 'blocked',
    receipt: { evidenceSummary: 'PARTIAL_HOSTS', appliedCount: 9, totalCount: 10 } });
  expect(await f.restart().closePartial(c.effectId)).toMatchObject({ execution: 'partial',
    receipt: { outcome: 'CLOSED_WITH_REMAINDER', appliedCount: 9 } });
  expect(job.calls).toEqual(stages);
  expect(job.archives).toHaveLength(1);
});
it('keeps a root entrypoint and saves the instant task without a second execution', async () => {
  const job = jobApi(true, true), f = fixture(A, job.route);
  job.finish({ status: 'success' });
  expect((await f.run('dev.ansible.jumpserver.playbook-job')).result.execution).toBe('confirmed');
  expect(job.calls).toEqual(stages.slice(0, 2));
});

function mergeApi() {
  const state = { writes: 0, base: target, first: target, oldPath: 'values/prod.yaml', green: true, overflow: false, conflict: false,
    downstream: 'success' };
  const route: Route = async (url, req) => {
    const path = url.pathname.replace(/^\/api\/v4\/projects\/102/, '');
    const mr = { iid: 17, state: state.writes ? 'merged' : 'opened', sha: source, source_project_id: 102,
      target_project_id: 102, source_branch: 'detent/release', target_branch: 'main', draft: false,
      has_conflicts: state.conflict, merge_commit_sha: state.writes ? merged : null };
    switch (path) {
      case '/merge_requests/17': return json(mr);
      case '/merge_requests/17/changes': return json({ sha: source, overflow: state.overflow,
        changes: [{ old_path: state.oldPath, new_path: 'values/prod.yaml' }] });
      case '/repository/branches/detent%2Frelease': return json({ commit: { id: source } });
      case '/repository/branches/main': return json({ commit: { id: state.base } });
      case '/pipelines':
        expect(url.searchParams.get('ref')).toBe('detent/release');
        expect(url.searchParams.get('sha')).toBe(source);
        return json([{ id: 88, ref: 'detent/release', sha: source, status: 'success' }]);
      case '/pipelines/88/jobs': return json([{ name: 'lint', status: 'success' },
        { name: 'render', status: state.green ? 'success' : 'failed' }]);
      case '/pipelines/88/bridges': return json([{ name: 'deploy', status: 'success', downstream_pipeline: { status: state.downstream } }]);
      case '/merge_requests/17/merge':
        expect(req.method).toBe('PUT');
        expect(await req.json()).toEqual({ sha: source, should_remove_source_branch: false });
        state.writes++;
        return json({ state: 'merged' });
      case '/repository/commits/' + merged: return json({ id: merged, parent_ids: [state.first, source] });
      default: throw Error('UNEXPECTED_REQUEST ' + path);
    }
  };
  return { route, state };
}
async function mergeConfig(f: ReturnType<typeof fixture>) {
  const { c, result } = await f.run('helm_repo.gitlab.merge-mr', { mrIid: 17,
    expectedSourceSha: source, expectedTargetSha: target });
  expect(result).toMatchObject({ execution: 'confirmed', verifiedOutput: {
    mergeCommitSha: merged, firstParentSha: target, sourceSha: source, targetSha: target } });
  expect(result.outputDigest).toBe(f.receipts.get(c.id)?.outputDigest);
  return { revision: result.verifiedOutput!.mergeCommitSha, since: dispatched(f, c.id) };
}
function dispatched(f: ReturnType<typeof fixture>, id: string) {
  const time = f.attempts.get(id)!.dispatchedAt!;
  expect(Date.parse(time)).toBeGreaterThan(0);
  return time;
}
function preset(system: string, file: string) {
  const read = (name: string) => readFileSync(join(root, 'adapters', system, name + '.mjs'), 'utf8');
  return loadAdapterModule(read(file), system === 'gitlab' ? { 'adapter.mjs': read('adapter') } : {});
}

it('runs release-prod, pins the merge archive, resumes the task and checks the independent business sample', async () => {
  const merge = mergeApi(), job = jobApi(false);
  let version = other, timestamp: string | undefined;
  const f = fixture(A, (url, req) => {
    if (url.hostname === 'metrics.example') {
      expect(url.pathname).toBe('/services/order-api-prod/health');
      return json({ ready: true, version, timestamp: timestamp ?? new Date().toISOString() });
    }
    if (url.hostname === 'jump.example' || url.pathname.endsWith('archive.zip')) return job.route(url, req);
    return merge.route(url, req);
  });
  const { revision } = await mergeConfig(f);
  const { c: jobChange, result } = await f.run('prod.helm.jumpserver.command-job', { commitSha: revision });
  expect(result.execution).toBe('unknown');
  const when = dispatched(f, jobChange.id);
  expect(f.attempts.get(jobChange.id)?.state).toBe('MAY_HAVE_APPLIED');
  expect(f.attempts.size).toBe(2);
  expect(job.archives).toEqual(['?sha=' + merged]);
  expect(job.calls).toEqual(stages);
  job.finish({ status: 'success' });
  expect((await f.resume(jobChange.id)).execution).toBe('confirmed');
  const { c, result: probe } = await f.run('prod.health.monitoring.http-probe', { notBefore: when, expectedRevision: revision });
  expect(probe.execution).toBe('unknown');
  expect(f.grants).toHaveLength(3);
  version = merged;
  timestamp = new Date(Date.parse(when) - 1000).toISOString();
  expect((await f.resume(c.id)).execution).toBe('unknown');
  timestamp = undefined;
  expect(await f.resume(c.id)).toMatchObject({ execution: 'confirmed', delivery: 'done' });
  expect(await f.resume(c.id)).toMatchObject({ execution: 'confirmed', delivery: 'done' });
  expect([merge.state.writes, job.archives.length, f.receipts.size]).toEqual([1, 1, 3]);
  expect(f.requests.some(r => r.includes('commits/main'))).toBe(false);
  expect(job.calls).toEqual(stages);
});

function gitops() {
  const merge = mergeApi();
  const app = { phase: 'Running', health: 'Healthy', sync: 'Synced', revision: merged, reconciledAt: '', syncs: 0 };
  const f = fixture(B, async (url, req) => {
    if (url.hostname === 'git.example') return merge.route(url, req);
    const path = '/api/v1/applications/order-api-prod';
    if (req.method === 'POST') {
      expect(url.pathname).toBe(path + '/sync');
      expect(await req.json()).toEqual({ revision: merged, prune: false });
      app.syncs++;
    } else expect(url.pathname).toBe(path);
    return json({ metadata: { name: 'order-api-prod' }, status: {
      reconciledAt: app.reconciledAt || new Date().toISOString(), operationState: { phase: app.phase },
      sync: { status: app.sync, revision: app.revision }, health: { status: app.health } } }, req.method === 'POST' ? 202 : 200);
  });
  return { f, app, merge: merge.state };
}

it('observes stale Application samples and resumes only the approved, healthy manual sync', async () => {
  const { f, app, merge } = gitops();
  app.reconciledAt = new Date(Date.now() - 121000).toISOString();
  expect(await f.read('prod.app', 'argocd.application-get')).toMatchObject({ stale: true, sampleTime: app.reconciledAt });
  app.reconciledAt = '';
  expect(await f.read('prod.app', 'argocd.application-get')).toMatchObject({ stale: false });
  const { revision } = await mergeConfig(f);
  const { c, result } = await f.run('prod.app.argocd.application-sync', { revision });
  expect(result.execution).toBe('unknown');
  const when = dispatched(f, c.id);
  expect(app.syncs).toBe(1);
  app.phase = 'Succeeded';
  for (const [field, bad] of [['sync', 'OutOfSync'], ['health', 'Degraded'], ['revision', other]] as const) {
    const prior = app[field];
    app[field] = bad;
    expect((await f.resume(c.id)).execution).toBe('unknown');
    expect(f.attempts.size).toBe(2);
    app[field] = prior;
  }
  expect(await f.resume(c.id)).toMatchObject({ execution: 'confirmed', delivery: 'done' });
  const probe = await f.run('prod.app.argocd.application-health', { notBefore: when, expectedRevision: revision });
  expect(probe.result).toMatchObject({ execution: 'confirmed', delivery: 'done' });
  expect(f.attempts.get(c.id)?.verifiedOutput).toMatchObject({ syncedRevision: merged, healthStatus: 'Healthy' });
  expect([merge.writes, app.syncs, f.receipts.size]).toEqual([1, 1, 3]);
});

it('settles a failed operation without continuing to the health probe', async () => {
  const { f, app } = gitops();
  app.phase = 'Failed';
  const { revision } = await mergeConfig(f);
  const { c, result } = await f.run('prod.app.argocd.application-sync', { revision });
  expect(result).toMatchObject({ execution: 'failed', delivery: 'blocked', receipt: { outcome: 'PROVEN_NO_EFFECT' } });
  expect(f.attempts.size).toBe(2);
  expect((await f.resume(c.id)).execution).toBe('failed');
  expect(app.syncs).toBe(1);
});

it('waits for Auto-Sync without POST even after restart, rejecting stale, wrong or unhealthy samples', async () => {
  const { f, app, merge } = gitops();
  app.phase = 'Succeeded';
  app.revision = other;
  const { revision, since } = await mergeConfig(f);
  const { c, result } = await f.run('prod.app.argocd.application-health', { expectedRevision: revision, notBefore: since });
  expect(result.execution).toBe('unknown');
  app.revision = merged;
  app.reconciledAt = new Date(Date.parse(since) - 1000).toISOString();
  expect((await f.resume(c.id)).execution).toBe('unknown');
  app.reconciledAt = '';
  app.health = 'Progressing';
  expect((await f.resume(c.id)).execution).toBe('unknown');
  app.health = 'Healthy';
  expect(await f.resume(c.id)).toMatchObject({ execution: 'confirmed', delivery: 'done' });
  const watch = (notBefore: string) => f.observer.evaluateWatch(...f.select('prod.app', 'argocd.application-health'),
    { expectedRevision: merged, notBefore }, room.audience);
  expect((await watch(new Date(Date.now() + 60000).toISOString())).terminal).toBe(false);
  expect(await watch(since)).toMatchObject({ terminal: true, state: 'applied' });
  expect([merge.writes, app.syncs, f.receipts.size]).toEqual([1, 0, 2]);
  expect(f.requests.filter(r => r.startsWith('POST'))).toHaveLength(0);
});

it('blocks an otherwise green merge when the separate bridges endpoint reports a failed downstream pipeline', async () => {
  const { f, merge } = gitops();
  merge.downstream = 'failed';
  await expect(f.restart().prepare(room, 'order_api.helm_repo.gitlab.merge-mr', { mrIid: 17, expectedSourceSha: source }))
    .rejects.toThrow('PLAN_BLOCKED');
  expect(f.requests.some(r => r.startsWith('GET /api/v4/projects/102/pipelines/88/bridges?'))).toBe(true);
  expect(merge.writes).toBe(0);
});

it('recovers a cold project by saved ID or unique scoped lookup and verifies the extracted fields', async () => {
  const m = preset('gitlab', 'create-project');
  const connections = ensureGitLabConnection(new Map(), env);
  const project = { id: 45, path: 'app', namespace: { id: 7 }, path_with_namespace: 'team/app', default_branch: 'main' };
  const requests: string[] = [];
  let rows = [project, { ...project, id: 46, namespace: { id: 8 } }];
  connections.get('gitlab')!.fetch = async (url, init) => {
    const { pathname, search } = new URL(String(url));
    requests.push(init?.method + ' ' + pathname + search);
    if (init?.method === 'POST') return json(project, 201);
    return json(search ? rows : project);
  };
  const opts = { connections, secrets: new EphemeralSecretStore() };
  const input = { name: 'app', namespaceId: 7, defaultBranch: 'main' };
  const run = new ExchangeSession(opts, m, {}, input);
  let id: string | undefined;
  await run.run('cold', async () => {}, value => { id = value; });
  expect(id).toBe('45');
  const reconcile = async (saved?: string) => {
    const session = new ExchangeSession(opts, m, {}, input, { state: { defaultBranch: 'main' }, ...(saved && { task: { id: saved } }) });
    await session.read('reconcileReads');
    const result = await runInterpret(m, 'reconcile', session.data, session.ctx);
    session.ctx.observed = result.extracted;
    if (result.state === 'applied') expect(await runVerify(m, session.ctx)).toBe(true);
    return result;
  };
  for (const result of [await reconcile(id), await reconcile()])
    expect(result).toMatchObject({ state: 'applied', output: { projectId: 45, pathWithNamespace: 'team/app', defaultBranch: 'main' } });
  expect(requests).toEqual(['POST /api/v4/projects', 'GET /api/v4/projects/45', 'GET /api/v4/projects?search=app']);
  rows = [project, { ...project, id: 47 }];
  expect((await reconcile()).state).toBe('unknown');
  rows = [{ ...project, default_branch: 'dev' }];
  expect((await reconcile()).state).toBe('unknown');
});

it('blocks unsafe merge baselines, then stops at the actual first parent after a concurrent target advance', async () => {
  const { f, app, merge } = gitops();
  const prepare = () => f.restart().prepare(room, 'order_api.helm_repo.gitlab.merge-mr', { mrIid: 17, expectedSourceSha: source });
  merge.oldPath = 'restricted/credentials.yaml';
  await expect(prepare()).rejects.toThrow('PLAN_BLOCKED');
  merge.oldPath = 'values/pre.yaml';
  for (const field of ['overflow', 'conflict', 'green'] as const) {
    merge[field] = !merge[field];
    await expect(prepare()).rejects.toThrow('PLAN_BLOCKED');
    merge[field] = !merge[field];
  }
  expect(merge.writes).toBe(0);
  merge.first = other;
  const { c, result } = await f.run('helm_repo.gitlab.merge-mr', { mrIid: 17, expectedSourceSha: source, expectedTargetSha: target });
  for (const r of [result, await f.resume(c.id)])
    expect(r).toMatchObject({ execution: 'partial', receipt: { evidenceSummary: 'CONCURRENT_TARGET_ADVANCE:' + other } });
  expect([app.syncs, merge.writes, f.attempts.size]).toEqual([0, 1, 1]);
});

it('creates a pinned branch, tag and Release, then opens an MR with both immutable trailers', async () => {
  const posts: string[] = [];
  let tag = false, release = false, description = '';
  const f = fixture(B, async (url, req) => {
    const path = url.pathname.replace('/api/v4/projects/101', '');
    if (req.method === 'POST') {
      posts.push(path);
      const body = await req.json();
      if (path === '/repository/branches') expect(body).toEqual({ branch: 'release/v1', ref: source });
      if (path === '/repository/tags') {
        expect(body).toMatchObject({ tag_name: 'v1', ref: source });
        tag = true;
      }
      if (path === '/releases') {
        expect(body).toMatchObject({ tag_name: 'v1', name: 'v1' });
        release = true;
      }
      if (path === '/merge_requests') {
        expect(body).toMatchObject({ source_branch: 'release/v1', target_branch: 'main' });
        description = body.description;
      }
      return json({}, 201);
    }
    switch (path) {
      case '/repository/commits/main':
      case '/repository/commits/' + source: return json({ id: source });
      case '/repository/branches/release%2Fv1': return json({ name: 'release/v1', commit: { id: source } });
      case '/repository/tags/v1': return tag ? json({ name: 'v1', commit: { id: source } }) : miss();
      case '/releases/v1': return release ? json({ tag_name: 'v1', commit: { id: source } }) : miss();
      case '/merge_requests': return json(description ? [{ state: 'opened', iid: 29, sha: source,
        source_branch: 'release/v1', target_branch: 'main', description }] : []);
      default: throw Error('UNEXPECTED_REQUEST ' + path);
    }
  });
  const branch = 'release/v1';
  expect((await f.run('app_repo.gitlab.create-branch', { branch })).result).toMatchObject({
    execution: 'confirmed', verifiedOutput: { branch, commitSha: source } });
  const tagName = 'v1';
  expect((await f.run('app_repo.gitlab.create-tag-and-release', { ref: source, tagName })).result).toMatchObject({
    execution: 'confirmed', verifiedOutput: { tagName, commitSha: source } });
  release = false;
  expect((await f.run('app_repo.gitlab.create-tag-and-release', { tagName })).result.execution).toBe('confirmed');
  const input = { sourceBranch: branch, expectedSourceSha: source };
  expect((await f.run('app_repo.gitlab.open-mr', input)).result).toMatchObject({
    execution: 'confirmed', verifiedOutput: { mrIid: 29, sourceSha: source } });
  expect(description).toMatch(/detent-effect: [0-9a-f]{64}\ndetent-request: [0-9a-f]{64}$/);
  await expect(f.restart().prepare(room, 'order_api.app_repo.gitlab.open-mr', input)).rejects.toThrow('PLAN_BLOCKED');
  expect(posts).toEqual(['/repository/branches', '/repository/tags', '/releases', '/releases', '/merge_requests']);
});

it('injects the host secret into new and existing hooks and publishes only safe hook fields', async () => {
  let saved: object | undefined;
  const f = fixture(A, async (url, req) => {
    if (req.method === 'GET') return json([{ id: 3, url: 'https://other.example/path?key=hidden#frag',
      custom_headers: [{ value: 'hidden' }], secret: ephemeral }, ...saved ? [saved] : []]);
    const body = await req.json();
    expect(body).toMatchObject({ token: env.GITLAB_WEBHOOK_SECRET, enable_ssl_verification: true, issues_events: true,
      pipeline_events: true, push_events: true, note_events: true, merge_requests_events: true });
    saved = { id: 81, ...body };
    return json(saved);
  });
  for (let i = 0; i < 2; i++) expect((await f.run('app_repo.gitlab.configure-webhook')).result.execution).toBe('confirmed');
  const sample = await f.read('app_repo', 'gitlab.hooks');
  expect(sample.data).toMatchObject([{ id: 3, url: 'https://other.example/path' }, { id: 81, pipeline_events: true }]);
  expect(JSON.stringify(sample)).not.toMatch(/hidden|frag|custom_headers/);
  expect(f.requests.filter(r => !r.startsWith('GET'))).toEqual(['POST /api/v4/projects/101/hooks', 'PUT /api/v4/projects/101/hooks/81']);
});

it('rejects gate weakening and scope escapes, sends a versioned commit and verifies parent and trailers', async () => {
  let message = '', author = 88;
  const branch = 'detent/repair';
  const f = fixture(A, async (url, req) => {
    const path = url.pathname.replace('/api/v4/projects/101', '');
    if (path === '/merge_requests/7') return json({ iid: 7, source_branch: branch, target_branch: 'main',
      sha: source, state: 'opened', source_project_id: 101, author: { id: author }, head_pipeline: { sha: source, status: 'failed' } });
    if (path === '/repository/branches/detent%2Frepair') return json({ commit: { id: source } });
    if (path.startsWith('/repository/files/')) {
      expect(url.searchParams.get('ref')).toBe(source);
      return path.endsWith('new.ts') ? miss() : json({ last_commit_id: target });
    }
    expect(path).toBe('/repository/commits');
    if (req.method === 'GET') {
      expect(url.searchParams.get('ref_name')).toBe(branch);
      return json([{ id: other, parent_ids: [target], message }, { id: merged, parent_ids: [source], message }]);
    }
    const body = await req.json();
    expect(body.start_sha).toBeUndefined();
    expect(body).toMatchObject({ branch, actions: [
      { action: 'update', file_path: '.gitlab-ci.yml', last_commit_id: target },
      { action: 'update', file_path: 'src/blob.bin', content: 'AAH/', encoding: 'base64', execute_filemode: false, last_commit_id: target },
      { action: 'create', file_path: 'src/new.ts', content: 'export {}', execute_filemode: true },
      { action: 'delete', file_path: 'src/old.ts', last_commit_id: target }] });
    message = body.commit_message;
    return json({ id: merged }, 201);
  });
  const op = 'app_repo.gitlab.append-commit', input = { mrIid: 7, expectedSourceSha: source };
  const prepare = (files: object, deleteFiles?: string[]) => f.restart().prepare(room, 'order_api.' + op,
    { ...input, files, ...(deleteFiles && { deleteFiles }) });
  // Human-approved commits may modify CI/tests freely (verifyNoGateWeakening runs only for delegated self-repair).
  const humanCi = await prepare({ '.gitlab-ci.yml': 'job:\n  when: manual\n  script: |\n    echo ok || true\n' });
  expect(humanCi.delegateReady).toBe(false);
  await expect(prepare({ 'private/key': 'x' })).rejects.toThrow('ISOLATE_FAILED');
  expect(f.requests.some(r => r.startsWith('POST'))).toBe(false);
  const binary = { encoding: 'base64', mode: '100644', size: 3, content: 'AAH/',
    sha256: createHash('sha256').update(Buffer.from([0, 1, 255])).digest('hex') };
  const valid = { ...input, files: { 'src/new.ts': 'export {}', '.gitlab-ci.yml': 'test:\n  script: npm test\n  allow_failure: false' },
    fileModes: { 'src/new.ts': '100755' }, binaryFiles: { 'src/blob.bin': binary }, deleteFiles: ['src/old.ts'] };
  await expect(f.restart().prepare(room, 'order_api.' + op, { ...valid,
    binaryFiles: { 'src/blob.bin': { ...binary, sha256: '0'.repeat(64) } } })).rejects.toThrow('PLAN_BLOCKED');
  const { c, result } = await f.run(op, valid);
  expect(result).toMatchObject({ execution: 'confirmed', verifiedOutput: { branch, commitSha: merged } });
  expect(message).toContain('detent-effect: ' + c.effectId);
  expect(message).toMatch(/detent-request: [0-9a-f]{64}$/);
  // Delegated self-repair enforces verifyNoGateWeakening with full YAML support.
  const resource = f.hub.hubProjects[0].resources.app_repo;
  resource.autoApprove = true;
  resource.identity.botId = 88;
  for (const body of [null, 'job:\n  allow_failure: true', 'job:\n  when: manual',
    'job:\n  "when": "manual"', 'job: { allow_failure: true }', '{"test":{"when":"manual"}}', 'job: [broken',
    '.base: &b\n  allow_failure: true\ntest:\n  <<: *b\n  script: npm test'])
    await expect(prepare({ '.gitlab-ci.yml': body })).rejects.toThrow('ISOLATE_FAILED');
  await expect(prepare({}, ['tests/spec.ts'])).rejects.toThrow('ISOLATE_FAILED');
  await expect(prepare({ 'src/check.test.ts': null })).rejects.toThrow('ISOLATE_FAILED');
  const richValidYaml = [
    '.base: &base',
    '  script:',
    '    - npm test',
    'test:',
    '  <<: *base',
    '  script:',
    '    - !reference [.base, script]',
    '    - |',
    '      echo "a > b" || exit 1',
    '  allow_failure: false',
    '  rules:',
    '    - when: on_success',
  ].join('\n');
  const preparedRich = await prepare({ '.gitlab-ci.yml': richValidYaml, 'src/new.ts': 'x' });
  expect(preparedRich.delegateReady).toBe(true);
  expect((preparedRich.payload as { payload?: { mrIid?: number } }).payload?.mrIid).toBe(7);
  author = 7;
  await expect(prepare({ 'src/new.ts': 'x' })).rejects.toThrow('PLAN_BLOCKED');
});

it('supports MR pipelines, downstream bridge checks, squash merge, jumpserver dirs/pagination/extraVars, and cli --dry-run', async () => {
  const { runIsolatedModule } = await import('../adapters/isolate.ts');
  const gitlabMod = readFileSync(join(root, 'adapters/gitlab/adapter.mjs'), 'utf8');
  const jmsMod = readFileSync(join(root, 'adapters/jumpserver/adapter.mjs'), 'utf8');

  const mergeCtx = {
    input: { mrIid: 17, expectedSourceSha: source, removeSourceBranch: false },
    resource: {
      projectId: 102, sourceBranch: 'dev', targetBranch: 'main', promotionOnly: true,
      allowedPaths: ['values/', 'charts/'], requiredJobs: ['lint', 'deploy_bridge'],
    },
    reads: {
      mr: { iid: 17, state: 'opened', sha: source, source_project_id: 102, target_project_id: 102,
        source_branch: 'dev', target_branch: 'main', draft: false, has_conflicts: false,
        head_pipeline: { sha: source, status: 'success', ref: 'refs/merge-requests/17/head' } },
      source: { commit: { id: source } },
      target: { commit: { id: target } },
      lastSource: { commit: { id: source } },
      lastTarget: { commit: { id: target } },
      diff: { overflow: false, sha: source, changes: [{ old_path: 'charts/.helmignore', new_path: 'charts/.helmignore' }] },
      pipelines: [{ id: 99, sha: source, status: 'success', ref: 'refs/merge-requests/17/head' }],
      jobs: [
        { name: 'lint', status: 'success', allow_failure: false },
        { name: 'deploy_bridge', status: 'success', allow_failure: false, downstream_pipeline: { status: 'failed' } },
      ],
    },
  };
  expect(await runIsolatedModule(gitlabMod, 'planMergeMr', mergeCtx)).toMatchObject({ check: false });
  mergeCtx.reads.jobs[1].downstream_pipeline!.status = 'success';
  expect(await runIsolatedModule(gitlabMod, 'planMergeMr', mergeCtx))
    .toMatchObject({ delegateReady: true, version: source + ':' + target });

  // Squash merge commit does not list sourceSha in parent_ids.
  expect(await runIsolatedModule(gitlabMod, 'reconcileMergeMr', {
    resource: { projectId: 102 },
    state: { sourceSha: source, targetSha: target, sourceBranch: 'dev', targetBranch: 'main', mrIid: 17 },
    reads: {
      mr: { state: 'merged', iid: 17, source_project_id: 102, target_project_id: 102,
        source_branch: 'dev', target_branch: 'main', sha: source, squash: true,
        merge_commit_sha: merged, squash_commit_sha: merged },
      commit: { id: merged, parent_ids: [target] },
    },
  })).toMatchObject({ state: 'applied', output: { mergeCommitSha: merged, firstParentSha: target, sourceSha: source } });

  // JumpServer dirs, extraVars safe quoting, and pagination arrays/envelopes.
  const pb = await runIsolatedModule(jmsMod, 'planPlaybookJob', {
    resource: { assetIds: ['a1'], account: 'ops', allowedAssets: ['a1'], blockedAssets: [], playbookPath: 'playbooks/site.yml' },
    input: { commitSha: source },
    reads: {},
  }) as { state: { copy: { dirs: string[] } } };
  expect(pb.state.copy.dirs).toEqual(
    expect.arrayContaining(['roles', 'group_vars', 'host_vars', 'collections', 'templates', 'files', 'vars', 'inventory', 'requirements.yml']),
  );
  const cmd = await runIsolatedModule(jmsMod, 'planCommandJob', {
    resource: {
      assetIds: ['a1'], account: 'ops', allowedAssets: ['a1'], blockedAssets: [],
      command: 'printenv GREETING', extraVars: { GREETING: "it's $(safe)" },
    },
    input: { commitSha: source },
    reads: {},
  }) as { state: { generatedFiles: Record<string, string> } };
  expect(cmd.state.generatedFiles['job.sh']).toContain("export GREETING='it'\\''s $(safe)'\n");
  for (const dangerous of ['PATH', 'IFS', 'ENV', 'BASH_ENV', 'LD_PRELOAD', 'DYLD_INSERT_LIBRARIES']) {
    await expect(runIsolatedModule(jmsMod, 'planCommandJob', {
      resource: {
        assetIds: ['a1'], account: 'ops', allowedAssets: ['a1'], blockedAssets: [],
        command: 'printenv', extraVars: { [dangerous]: '/evil' },
      },
      input: { commitSha: source },
      reads: {},
    })).rejects.toThrow('ISOLATE_FAILED');
  }
  expect(await runIsolatedModule(jmsMod, 'filterAssets', {
    data: [{ id: 'a1', is_active: true }],
    resource: { allowedAssets: ['a1'], blockedAssets: [], inspectCommands: ['uptime'] },
  })).toMatchObject({ assets: [{ id: 'a1' }], incomplete: false });
  expect(await runIsolatedModule(jmsMod, 'reconcileTemplateJob', {
    reads: { search: [{ id: 't-1', parameters: { jms_external_key: 'eff-1' } }] },
    meta: { effectId: 'eff-1' },
  })).toEqual({ state: 'accepted', taskId: 't-1' });

  const createProj = preset('gitlab', 'create-project');
  const ctx = { resource: {}, input: { name: 'app' } };
  expect(await callAdapter(createProj, 'reads', ctx, true)).toEqual([]);
  expect(await callAdapter(createProj, 'reconcileReads', ctx, true)).toMatchObject([{ id: 'lookup' }]);
  const svcDeploy = preset('pinned-cli', 'service-deploy');
  expect(await callAdapter(svcDeploy, 'render', { input: { releaseTag: 'v2', dryRun: true },
    resource: { service: 'svc', namespace: 'dev' } }, true)).toMatchObject([{ args: expect.arrayContaining(['--dry-run=true']) }]);
  const cliConn = JSON.parse(readFileSync(join(root, 'adapters/pinned-cli/connections.example.json'), 'utf8'));
  expect(cliConn[0].operations.find((o: { id: string }) => o.id === 'apply').argsTemplate).toContain('--dry-run={input.dryRun}');
});

it('checks the empty repository before initialization and omits the optional start SHA', async () => {
  let empty = false, message = '';
  const f = fixture(B, async (url, req) => {
    if (url.pathname.endsWith('/101')) return json({ empty_repo: empty });
    if (req.method === 'POST') {
      const body = await req.json();
      expect(body).not.toHaveProperty('start_sha');
      expect(body.actions).toEqual([{ action: 'create', file_path: 'README.md', content: 'hello' }]);
      message = body.commit_message;
      return json({ id: source });
    }
    return json({ commit: { id: source, message } });
  });
  const op = 'app_repo.gitlab.init-empty-repo';
  const input = { files: { 'README.md': 'hello' } };
  await expect(f.run(op, input)).rejects.toThrow('PLAN_BLOCKED');
  empty = true;
  await expect(f.run(op, { files: { 'README.md': null } })).rejects.toThrow('ISOLATE_FAILED');
  expect((await f.run(op, input)).result).toMatchObject({ execution: 'confirmed', verifiedOutput: { branch: 'main', commitSha: source } });
});

it('prioritizes mandatory failures across pages, redacts a bounded streaming tail and interprets watch states', async () => {
  let status = 'pending';
  const f = fixture(B, url => {
    if (url.pathname.endsWith('/jobs')) {
      return url.searchParams.get('page') === '1' ? Response.json([{ id: 1, status: 'success' },
        { id: 2, status: 'failed', allow_failure: true }], { headers: { 'x-next-page': '2' } }) : json([{ id: 3, status: 'failed' }]);
    }
    if (url.pathname.endsWith('/trace')) return new Response(new ReadableStream({ start(controller) {
      for (const s of ['x'.repeat(180000), env.GITLAB_READ_TOKEN.slice(0, 16), env.GITLAB_READ_TOKEN.slice(16) + ' final failure'])
        controller.enqueue(Buffer.from(s));
      controller.close();
    } }));
    return json({ id: 42, sha: source, status });
  });
  expect(await f.read('app_repo', 'gitlab.pipeline-jobs', { pipelineId: 42 }, { maxRows: 1 }))
    .toMatchObject({ truncated: true, data: [{ id: 3 }] });
  const trace = await f.read('app_repo', 'gitlab.job-trace', { jobId: 3 }, { maxBytes: 64 });
  expect(trace.truncated).toBe(true);
  expect(trace.data).toMatch(/\[redacted\] final failure$/);
  expect(Buffer.byteLength(String(trace.data))).toBeLessThanOrEqual(64);
  const watch = () => f.observer.evaluateWatch(...f.select('app_repo', 'gitlab.pipeline'), { pipelineId: 42 }, room.audience);
  expect(await watch()).toMatchObject({ terminal: false, state: 'accepted' });
  status = 'failed';
  expect(await watch()).toMatchObject({ terminal: true, state: 'rejected' });
  status = 'success';
  expect(await watch()).toMatchObject({ terminal: true, state: 'applied' });
});

it('pins stable atomic effects to the live baseline', async () => {
  const merge = mergeApi();
  const f = fixture(B, merge.route);
  const getId = async () => (await f.restart().prepare(room, 'order_api.helm_repo.gitlab.merge-mr', { mrIid: 17 })).effectId;
  const id = await getId();
  expect(await getId()).toEqual(id);
  merge.state.base = other;
  expect(await getId()).not.toBe(id);
});

it('accepts a single typed render hook and the mounted create_project operation without widening L1', async () => {
  const connections = ensureGitLabConnection(new Map(), env);
  const m = loadAdapterModule(`export const meta = { id: 'create_project', binding: 'gitlab', resourceType: 'project', version: 1,
    carrier: 'http', effect: 'write' };
    export function render({resource}) { return [{ method:"POST", path:"/projects",
      json:{namespace_id:resource.namespace, path:"example", visibility:"private"} }] }`);
  const session = new ExchangeSession({ connections, secrets: new EphemeralSecretStore() }, m, { namespace: 12 }, {});
  connections.get('gitlab')!.fetch = async (url, init) => {
    expect(String(url)).toBe('https://git.example/api/v4/projects');
    expect(JSON.parse(String(init?.body))).toEqual({ namespace_id: 12, path: 'example', visibility: 'private' });
    expect(new Headers(init?.headers).get('PRIVATE-TOKEN')).toBe(env.GITLAB_WRITE_TOKEN);
    return json({ id: 101 }, 201);
  };
  expect(await session.run('project', async () => undefined)).toMatchObject({ ok: true, data: { id: 101 } });
});

it('does not claim zero effects or replay a tag when only the release POST is refused', async () => {
  const writes: string[] = [];
  const f = fixture(A, (url, req) => {
    if (req.method === 'POST') {
      writes.push(url.pathname);
      return url.pathname.endsWith('/tags') ? json({ name: 'v1' }, 201) : json({}, 422);
    }
    if (url.pathname.endsWith('/commits/main')) return json({ id: source });
    if (writes.length && url.pathname.endsWith('/tags/v1')) return json({ commit: { id: source } });
    return miss();
  });
  const { c, result } = await f.run('app_repo.gitlab.create-tag-and-release', { tagName: 'v1' });
  expect(result.execution).toBe('unknown');
  expect((await f.resume(c.id)).execution).toBe('unknown');
  expect(f.receipts.size).toBe(0);
  expect(writes).toEqual(['/api/v4/projects/101/repository/tags', '/api/v4/projects/101/releases']);
});
