import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import * as mysql from 'mysql2/promise';
import { expect, it, vi } from 'vitest';
import { localExecutionHost, registerVcsTarget, type VcsTargetRegistration, type VcsTargetRegistry } from '../../channels/executor.ts';
import * as isolate from '../adapters/isolate.ts';
import { callAdapter, inspectAdapterModuleSync } from '../adapters/runner.ts';
import { cliStepSpec, httpStepSpec, pipelineStepSpec, readStepSpec } from '../adapters/schema.ts';
import { executePinnedCli, type CliRunner } from '../exchange/cli.ts';
import { resolveConnection } from '../exchange/envelope.ts';
import { EphemeralSecretStore } from '../exchange/secrets.ts';
import { ExchangeSession } from '../exchange/session.ts';
import { executeSqlRead, getSqlReadDriver, registerSqlReadDriver, type SqlRunner } from '../exchange/sql.ts';
import { loadHubRepository, synthesizeHubRegistrations } from '../hub.ts';
import { digest } from '../seal.ts';
import { moduleSource, readModule } from './adapter-fixture.ts';
import { scratch } from './delivery-fixture.ts';
import { using } from './fixture.ts';
import { repository } from './hub-fixture.ts';

vi.mock('mysql2/promise', async importOriginal => ({
  ...await importOriginal<typeof mysql>(), createConnection: vi.fn(),
}));

const op = { id: 'inspect', resourceType: 'service', effect: 'read' } as const;
const cli = { carrier: 'pinned-cli', binding: 'tool', binary: process.execPath } as const;
const req = { operationId: op.id, resourceType: op.resourceType, effect: op.effect, resourceSlots: {}, args: [],
  responseMode: 'lines' } as const;
const ok = { exitCode: 0, stdout: '', stderr: '', truncated: false };

function issue(secrets: EphemeralSecretStore, token: string) {
  return secrets.issue({ issuerBinding: 'issuer', consumerBinding: cli.binding, operationId: op.id,
    targetId: 'target', purpose: 'http-auth', ttlSeconds: 30 }, { token, username: 'temporary-user', password: 'temporary-pass' });
}

it('splits bounded CLI stdout after redaction and keeps lines out of HTTP modes', async () => {
  const step = { id: 'list', carrier: cli.carrier, binding: cli.binding, operation: op.id, responseMode: 'lines' };
  expect(cliStepSpec.parse(step)).toMatchObject(step);
  expect(readStepSpec.parse(step)).toMatchObject(step);
  expect(httpStepSpec.safeParse({ method: 'GET', path: '/', responseMode: 'lines' }).success).toBe(false);
  expect(readStepSpec.safeParse({ id: 'list', operation: op.id, path: '/', responseMode: 'lines' }).success).toBe(false);
  const c = resolveConnection({ ...cli, maxOutputBytes: 9, operations: [op] }, {},
    { cliRunner: async () => ({ ...ok, stdout: 'one\r\n\ntwo\nthree' }) });
  expect(await executePinnedCli(c, req)).toMatchObject({ data: ['one', 'two'], stdout: 'one\r\n\ntwo', truncated: true });
  const adapter = readModule({ ...op, version: 1, binding: cli.binding, carrier: cli.carrier }, step);
  const session = new ExchangeSession({ connections: new Map([[cli.binding, c]]), secrets: new EphemeralSecretStore() }, adapter, {}, {});
  expect(await session.read()).toEqual(['one', 'two']);
  expect(session.truncated).toBe(true);
});

it('passes a single-use token to the pinned process and redacts stdout, stderr and decoded lines', async () => {
  const secrets = new EphemeralSecretStore(), runtime = { secrets, targetId: 'target' };
  const code = "console.log('first\\r\\n\\n'+process.env.AUTH_VALUE); console.error(process.env.AUTH_VALUE)";
  const args = ['-e', code];
  const c = resolveConnection({ ...cli, operations: [{ ...op, argsTemplate: args, ephemeralEnv: { AUTH_VALUE: 'token' } }] }, {});
  const request = { ...req, args, authFromStep: issue(secrets, randomUUID()) };
  expect(await executePinnedCli(c, request, runtime)).toMatchObject({
    stdout: 'first\r\n\n[redacted]\n', data: ['first', '[redacted]'], stderr: '[redacted]\n', truncated: false,
  });
  await expect(executePinnedCli(c, request, runtime)).rejects.toThrow(/^SECRET_BINDING_MISMATCH$/);
});

it('consumes one handle for both file and environment injection and refuses forbidden or occupied keys', async () => {
  const secrets = new EphemeralSecretStore(), runtime = { secrets, targetId: 'target' };
  const consume = vi.spyOn(secrets, 'consume');
  const token = 'temporary-user-' + randomUUID(), authFromStep = issue(secrets, token);
  const run = vi.fn<CliRunner>(async ({ env }) => ({ ...ok,
    stdout: [env.FRESH, readFileSync(env.AUTH_FILE, 'utf8'), 'temporary-user'].join('\n') }));
  const config = (key: string) => resolveConnection({ ...cli, staticEnv: { STATIC: 'fixed' }, envSecrets: { host: 'HOST_SECRET' },
    operations: [{ ...op, ephemeralEnv: { [key]: 'token' }, envInjections: { INJECTED: 'host' }, secretFiles: { AUTH_FILE: 'file' } }] },
  { HOST_SECRET: randomUUID() }, { cliRunner: run });
  const request = { ...req, authFromStep, env: { EXTRA: 'other' }, secretFileOverrides: { AUTH_FILE: 'password' as const } };
  for (const key of ['NODE_OPTIONS', 'HOME', 'STATIC', 'INJECTED', 'EXTRA', 'AUTH_FILE'])
    await expect(executePinnedCli(config(key), request, runtime)).rejects.toThrow(/^ENV_DENIED$/);
  expect(consume).not.toHaveBeenCalled();
  expect(await executePinnedCli(config('FRESH'), request, runtime)).toMatchObject({ data: Array(3).fill('[redacted]') });
  expect(run.mock.calls[0][0].env.FRESH).toBe(token);
  expect(consume).toHaveBeenCalledTimes(1);
});

it('limits five parallel calls to two per binding, preserving FIFO through a failed call', async () => {
  let active = 0, peak = 0;
  const started: number[] = [], gate = Promise.withResolvers<void>();
  const cliRunner: CliRunner = async ({ env }) => {
    started.push(Number(env.INDEX));
    peak = Math.max(peak, ++active);
    await gate.promise;
    active--;
    if (env.INDEX === '0') throw Error('failed');
    return ok;
  };
  const config = { ...cli, maxConcurrent: 2, operations: [op] };
  const calls = Array.from({ length: 5 }, (_, index) => executePinnedCli(resolveConnection(config, {}, { cliRunner }),
    { ...req, env: { INDEX: String(index) } }));
  await Promise.resolve();
  expect(started).toEqual([0, 1]);
  gate.resolve();
  const results = await Promise.allSettled(calls);
  expect(results.map(r => r.status)).toEqual(['rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
  expect(started).toEqual([0, 1, 2, 3, 4]);
  expect(peak).toBe(2);
  for (const maxConcurrent of [0, 33]) expect(() => resolveConnection({ ...config, maxConcurrent }, {})).toThrow();
});

const db = { carrier: 'sql', binding: 'reports', host: 'db.example', database: 'reports', dialect: 'report_v1',
  readUserEnv: 'DB_USER', readPasswordEnv: 'DB_PASSWORD', requireTls: true } as const;
const dbEnv = { DB_USER: 'reader', DB_PASSWORD: randomUUID() };
const query = { carrier: 'sql', id: 'sample', sql: 'WITH stats AS (SELECT ? AS n FROM reports.items) SELECT n FROM stats', params: [3] };
const meta = { ...op, version: 1, carrier: db.carrier, binding: db.binding };

it('uses a registered driver for read-only CTEs, preserving all query guards and runner precedence', async () => {
  const runner = vi.fn<SqlRunner>(async () => ({ rows: [{ n: 3 }] }));
  for (const name of ['', '1bad', 'UPPER', 'a'.repeat(33)]) expect(() => registerSqlReadDriver(name, runner)).toThrow();
  expect(() => registerSqlReadDriver('other', null as unknown as SqlRunner)).toThrow();
  registerSqlReadDriver(db.dialect, runner);
  expect(getSqlReadDriver(db.dialect)).toBe(runner);
  const c = resolveConnection({ ...db, allowedSchemas: ['reports'] }, dbEnv);
  for (const sql of ['SELECT 1 FOR UPDATE', 'SELECT 1 FOR   SHARE', 'WITH a AS (VALUES (1)) TABLE a',
    'WITH a AS (SELECT 1) DELETE FROM reports.items', query.sql + '; SELECT 2', query.sql + ' /* comment */',
    query.sql.replace('reports.', 'private.')]) await expect(executeSqlRead(c, { sql })).rejects.toThrow();
  expect(runner).not.toHaveBeenCalled();
  expect(await executeSqlRead(c, query)).toEqual({ rows: [{ n: 3 }], truncated: false });
  expect(runner).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true, requireTls: true, sql: query.sql, params: [3] }));
  await executeSqlRead({ ...c, sqlRunner: async () => ({ rows: [] }) }, query);
  expect(runner).toHaveBeenCalledTimes(1);
});

it('requires verified TLS with the default trust store when no custom CA is configured', async () => {
  vi.mocked(mysql.createConnection).mockRejectedValueOnce(Error('offline'));
  await expect(executeSqlRead(resolveConnection({ ...db, dialect: 'mysql' }, dbEnv), query)).rejects.toThrow(/^SQL_READ_FAILED$/);
  expect(mysql.createConnection).toHaveBeenCalledWith(expect.objectContaining({ ssl: { rejectUnauthorized: true } }));
});

it('binds SQL reads and probes, scrubs session rows and denies write and pipeline steps', async () => {
  const { repo, commit } = repository();
  const load = (effect: string) => loadHubRepository(repo, commit({
    'projects/demo.json': JSON.stringify({ id: 'demo', owners: { project: [7] },
      resources: { stats: { binding: db.binding, type: op.resourceType, identity: {}, allowedOperations: [op.id] } } }),
    'adapters/db/stats.mjs': moduleSource({ ...meta, effect },
      'export const reads = () => ' + JSON.stringify([query]) + '; export const verify = () => ({passed:true})'),
  }));
  const runner = vi.fn<SqlRunner>(async ({ password }) => ({ rows: [{ value: password, note: 'private-label', password }, { n: 9 }] }));
  const c = resolveConnection({ ...db, maxRows: 1 }, dbEnv, { sqlRunner: runner });
  const host = { connections: new Map([[db.binding, c]]), stateDir: scratch(), signingKey: randomUUID(),
    domain: 'ops', secrets: new EphemeralSecretStore(), extraSecrets: ['private-label'] };
  const read = synthesizeHubRegistrations(load('read'), host);
  expect(read.readAdapters).toHaveLength(1);
  expect(read.registrations).toHaveLength(0);
  const probe = synthesizeHubRegistrations(load('probe'), host);
  expect(probe.registrations[0]).toMatchObject({ origin: 'sql://db.example:3306', policy: { action: { effect: 'probe' } } });
  const session = new ExchangeSession(host, probe.readAdapters[0].adapter, {}, {});
  await session.read();
  expect(session.ctx.reads).toEqual({ sample: [{ value: '[redacted]', note: '[redacted]' }] });
  expect(session.truncated).toBe(true);
  expect(runner).toHaveBeenCalledTimes(1);
  expect(() => synthesizeHubRegistrations(load('write'), host)).toThrow(/^ADAPTER_BINDING_MISMATCH$/);
  expect(pipelineStepSpec.safeParse(query).success).toBe(false);
  const write = readModule({ ...meta, effect: 'write', carrier: 'pipeline', binding: 'other' }, { ...query, binding: db.binding });
  await expect(new ExchangeSession(host, write, {}, {}).read()).rejects.toThrow(/^OPERATION_DENIED$/);
  expect(runner).toHaveBeenCalledTimes(1);
});

it('pins only transitive static imports, including shared re-exports, and reuses unchanged metadata on reload', async () => {
  const { repo, commit } = repository();
  const source = moduleSource(meta, `
    // import "node:fs";
    import { n } from '../_shared/helper.mjs';
    export const transform = () => ({ n });
  `);
  const helper = "export { n } from './nested/value.mjs'; export const meta = { helper: true }";
  const value = 'export const n = 12';
  const files = { 'adapters/sys/op.mjs': source, 'adapters/sys/unused.mjs': 'export const x = 0',
    'adapters/_shared/helper.mjs': helper, 'adapters/_shared/nested/value.mjs': value };
  const inspect = vi.spyOn(isolate, 'runIsolatedModuleSync');
  const revision = commit(files);
  const hub = loadHubRepository(repo, revision);
  expect(inspect).toHaveBeenCalledTimes(2);
  expect(hub.hubAdapters).toHaveLength(1);
  const adapter = hub.hubAdapters[0];
  expect(adapter.entryPath).toBe('sys/op.mjs');
  expect(adapter.extraFiles).toEqual({ '_shared/helper.mjs': helper, '_shared/nested/value.mjs': value });
  expect(adapter.digest).toBe(digest([adapter.meta, 'sys/op.mjs', [
    ['_shared/helper.mjs', helper], ['_shared/nested/value.mjs', value], ['sys/op.mjs', source],
  ]]));
  expect(await callAdapter(adapter, 'transform', {})).toEqual({ n: 12 });
  adapter.meta.id = 'modified';
  expect(loadHubRepository(repo, revision).hubAdapters[0].meta.id).toBe(op.id);
  expect(inspect).toHaveBeenCalledTimes(2);
  const unrelated = commit({ 'adapters/sys/unused.mjs': 'export const x = 1' });
  expect(loadHubRepository(repo, unrelated).hubAdapters[0].digest).toBe(adapter.digest);
  expect(inspect).toHaveBeenCalledTimes(3);
  const changed = commit({ 'adapters/_shared/nested/value.mjs': 'export const n = 14' });
  const updated = loadHubRepository(repo, changed).hubAdapters[0];
  expect(updated.digest).not.toBe(adapter.digest);
  expect(await callAdapter(updated, 'transform', {})).toEqual({ n: 14 });
  expect(inspect).toHaveBeenCalledTimes(4);
});

it('caches inspections by source, staged files and entry path without sharing mutable descriptions', () => {
  const run = vi.spyOn(isolate, 'runIsolatedModuleSync');
  const source = moduleSource(meta, 'export const test = () => ({})');
  const first = inspectAdapterModuleSync(source);
  first.exports.length = 0;
  expect(inspectAdapterModuleSync(source, {}).exports).toEqual(['test']);
  expect(run).toHaveBeenCalledTimes(1);
  expect(() => inspectAdapterModuleSync(source, {}, 'runner.mjs')).toThrow(/^INVALID_MODULE_PATH$/);
  const files = { 'lib.mjs': 'export const n = 1' };
  inspectAdapterModuleSync(source, files);
  inspectAdapterModuleSync(source, files);
  expect(run).toHaveBeenCalledTimes(3);
});

it('evicts the oldest cached description after 512 distinct inspections', () => {
  const run = vi.spyOn(isolate, 'runIsolatedModuleSync').mockReturnValue({ exports: [] });
  const inspect = (i: number) => inspectAdapterModuleSync('export const sequence = ' + i);
  for (let i = 0; i < 512; i++) inspect(i);
  inspect(0);
  expect(run).toHaveBeenCalledTimes(512);
  inspect(512);
  inspect(1);
  inspect(0);
  expect(run).toHaveBeenCalledTimes(514);
});

it('rejects external, missing, bare and dynamic hub dependencies before inspection', () => {
  const { repo, commit } = repository();
  const run = vi.spyOn(isolate, 'runIsolatedModuleSync');
  for (const statement of ["import '../../policies/sys/check.mjs'", "import 'node:fs'", "export * from 'package'",
    "export { value } from './missing.mjs'", "export const read = () => import('./unused.mjs')"]) {
    const revision = commit({ 'adapters/sys/op.mjs': moduleSource(meta, statement),
      'policies/sys/check.mjs': 'export const value = 1' });
    expect(() => loadHubRepository(repo, revision)).toThrow(/^IMPORT_DENIED$/);
  }
  expect(run).not.toHaveBeenCalled();
});

it('enforces the 256 KiB module limit, reserved paths and exact safe result codes', async () => {
  const source = 'export default () => ({ ok: true })';
  const run = (entryPath: string, extraFiles?: Record<string, string>) =>
    isolate.runIsolatedModuleSync(source, 'default', {}, { entryPath, extraFiles });
  for (const path of ['runner.mjs', '..', '../x.mjs', '.git', '.git/x.mjs', '/x.mjs', 'a\\x.mjs', 'a\0.mjs', 'a.js'])
    expect(() => run(path)).toThrow(/^INVALID_MODULE_PATH$/);
  for (const entry of ['mod.mjs', 'sys/op.mjs']) {
    expect(() => run(entry, { [entry]: '' })).toThrow(/^INVALID_MODULE_PATH$/);
    expect(() => run(entry, { [entry + '/nested.mjs']: '' })).toThrow(/^INVALID_MODULE_PATH$/);
    expect(() => run(entry, { 'runner.mjs': '' })).toThrow(/^INVALID_MODULE_PATH$/);
  }
  const full = source.padEnd(256 * 1024);
  expect(isolate.runIsolatedModuleSync(full, 'default', {})).toEqual({ ok: true });
  await expect(isolate.runIsolatedModule(full + ' ', 'default', {})).rejects.toThrow(/^MODULE_LIMIT$/);
  expect(() => isolate.runIsolatedModuleSync(full, 'default', {}, { extraFiles: { 'x.mjs': ' ' } })).toThrow(/^MODULE_LIMIT$/);
  expect(() => isolate.runIsolatedModuleSync(source, 'default', {}, { timeoutMs: 0 })).toThrow(/^INVALID_OPTIONS$/);
  await expect(isolate.runIsolatedModule('export default () => 42', 'default', {})).rejects.toThrow(/^INVALID_RESULT$/);
  await expect(isolate.runIsolatedModule('export default () => {throw Error("IMPORT_DENIED")}', 'default', {}))
    .rejects.toThrow(/^ISOLATE_FAILED$/);
});

it('copies only plain data in call mode without invoking serialization hooks or replaced intrinsics', async () => {
  const source = `
    Object.prototype.toJSON = Array.prototype.toJSON = () => ({ forged: true });
    JSON.stringify = () => '{"forged":true}';
    Object.getOwnPropertyDescriptor = () => ({ value: 'forged', enumerable: true });
    export default () => ({ ok: true, skipped: undefined, nested: [{ n: 7 }, undefined] });
  `;
  expect(await isolate.runIsolatedModule(source, 'default', {})).toEqual({ ok: true, nested: [{ n: 7 }, null] });
  for (const value of ['{toJSON(){return {ok:true}}}', '{get ok(){return true}}', '{set ok(v){}}',
    '{[Symbol()]:true}', 'new Date()', 'Object.create({ok:true})', 'Object.setPrototypeOf([], {})']) {
    await expect(isolate.runIsolatedModule('export default () => ({nested:' + value + '})', 'default', {}))
      .rejects.toThrow(/^ISOLATE_FAILED$/);
  }
});

it('selects a host-local VCS factory and keeps default and vcs alias routing and identity prefixes', async () => {
  const { repo, commit } = repository();
  const sha = commit({ 'projects/demo.json': JSON.stringify({
    id: 'demo', owners: { project: [7, 'sso:person'] }, repositories: {
      main: { projectId: 11 }, mirror: { projectId: 'team/mirror', binding: 'custom' },
      compat: { projectId: 33, binding: 'vcs' }, missing: { projectId: 44, binding: 'unknown' },
    },
  }) });
  const base = 'https://vcs.example';
  for (const [name, value] of Object.entries({
    DETENT_GIT_REPO: repo, DETENT_GIT_REF: 'HEAD', DETENT_GIT_REMOTE: '', DETENT_TARGETS: '',
    DETENT_CONNECTIONS: '[]', DETENT_CONNECTIONS_FILE: '', DETENT_PERMISSION_DOMAIN: 'ops', DETENT_SOURCE_LEVEL: 'internal',
    DETENT_LEDGER_KEY: randomUUID(), DETENT_CHANGE_KEY: randomUUID(), DETENT_CARD_KEY: randomUUID(),
    DETENT_CHANGE_DIR: scratch(), DETENT_STORAGE_PROFILE: 'development', MYSQL_HOST: '127.0.0.1',
    MYSQL_DATABASE: '', DETENT_CONTROL_MYSQL_DATABASE: '', MYSQL_USER: 'test', MYSQL_PASSWORD: randomUUID(),
    DETENT_CLEARINGHOUSE_MYSQL_DATABASE: 'detent_test', DETENT_KILL_SWITCH_MYSQL_DATABASE: 'detent_test',
    GITLAB_BASE_URL: base, GITLAB_READ_TOKEN: randomUUID(), GITLAB_WRITE_TOKEN: randomUUID(),
  })) vi.stubEnv(name, value);
  const endpoint = { read: vi.fn(), send: vi.fn(), lookup: vi.fn(), healthy: vi.fn() };
  const create = vi.fn<VcsTargetRegistration['create']>(({ projectId }) => ({ origin: 'custom://' + projectId, endpoint }));
  expect(() => registerVcsTarget('', { create })).toThrow(/^INVALID_VCS_TARGET$/);
  const vcsTargets: VcsTargetRegistry = new Map([['custom', { create, identityPrefix: 'custom:' }]]);
  const host = using(localExecutionHost(vi.fn(), { vcsTargets })!);
  expect(await host.refreshHubRevision()).toMatchObject({ ok: true, revision: sha });
  const registrations = host.executor.available({ channel: 'cli', projectId: 11, speakerId: 'uid:1',
    permissionDomain: 'ops', audience: 'internal', internal: false, topic: 'test', threadScope: 'test' });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'team/mirror', signingKey: expect.any(String),
    changeDir: process.env.DETENT_CHANGE_DIR, stop: expect.anything(), artifactStore: host.artifactStore }));
  expect(registrations).toHaveLength(3);
  const target = (role: string) => registrations.find(r => r.policy.operation === 'demo.' + role + '.propose_mr')!;
  expect(target('mirror').endpoint).toBe(endpoint);
  expect(target('mirror').policy.approvers).toEqual(['custom:7', 'sso:person']);
  expect(target('main')).toMatchObject({ origin: base + '/projects/11', policy: { approvers: ['gitlab:7', 'sso:person'] } });
  expect(target('compat').origin).toBe(base + '/projects/33');
});
