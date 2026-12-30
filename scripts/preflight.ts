import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { access as checkAccess, constants, lstat, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { hubGovernanceSchema, keyringConfigSchema } from '../executor/contracts.ts';
import { selectIsolationDriver } from '../runtime/src/isolation/index.ts';
import { sandboxRunner } from '../runtime/src/isolation/bwrap.ts';
import { resolveMysqlConfig } from '../storage/src/config.ts';

const httpUrl = z.string().trim().refine(value => {
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.hash;
});
const baseUrl = httpUrl.refine(value => !value.includes('?') && !value.includes('#'));
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/);
const projectId = z.union([z.int().positive(), z.string().trim().min(1).refine(s =>
  s.isWellFormed() && s !== '.' && !s.startsWith('/') && !s.endsWith('/') && !s.includes('..') &&
  !s.includes('?') && !s.includes('#'))]);
const storageProfile = z.enum(['development', 'production']);
const configSchema = z.strictObject({
  profile: storageProfile.optional(),
  webhookHealthUrl: httpUrl.optional(),
  gitlab: z.strictObject({
    baseUrl, tokenEnv: envName, projectIds: z.array(projectId),
    requireHooksAccess: z.boolean().optional(), requireActiveRunner: z.boolean().optional(),
  }).optional(),
  jumpserver: z.strictObject({
    baseUrl, keyIdEnv: envName.optional(), secretEnv: envName.optional(), tokenEnv: envName.optional(),
    assetIds: z.array(z.string().min(1).refine(id => id.isWellFormed() && id !== '.' && id !== '..')).optional(),
    orgId: z.string().regex(/^[\w.-]+$/).optional(), verifyJobLogNote: z.boolean().optional(),
  }).optional(),
  mysql: z.strictObject({
    host: z.string().trim().min(1), port: z.int().min(1).max(65535).optional(), user: z.string().trim().min(1),
    passwordEnv: envName, database: z.string().trim().min(1).optional(), sslRejectUnauthorized: z.boolean().optional(),
  }).optional(),
  isolation: z.strictObject({
    driver: z.enum(['auto', 'linux', 'darwin']).optional(),
    allowedLabImagesEnv: envName.optional(),
  }).optional(),
  model: z.strictObject({
    provider: z.enum(['deepseek-official', 'anthropic', 'openai-compatible']).optional(),
    baseUrl, apiKeyEnv: envName, probeModels: z.boolean().optional(),
  }).optional(),
  probes: z.array(z.strictObject({
    name: z.string().trim().min(1), url: httpUrl, expectStatus: z.int().min(100).max(599).optional(),
  })).optional(),
});

type Config = z.infer<typeof configSchema>;
type Options = {
  env?: NodeJS.ProcessEnv; fetch?: typeof fetch; timeoutMs?: number;
  platform?: NodeJS.Platform;
  probeSandbox?: (platform: 'darwin' | 'linux', timeoutMs: number) => boolean | Promise<boolean>;
};
type Check = { name: string; status: 'ok' | 'warn' | 'fail'; latencyMs: number; code?: string; detail?: string };
type Result = Pick<Check, 'status' | 'code' | 'detail'>;
type RequestOptions = {
  headers?: Record<string, string>;
  expectStatus?: number;
  forbidden?: string;
  inspect?: (body: unknown) => Result;
};

const access = z.object({ access_level: z.int().nonnegative() }).nullish();
const project = z.object({ permissions: z.object({ project_access: access, group_access: access }).nullish() });
const runners = z.array(z.object({
  online: z.boolean().optional(), status: z.string().optional(),
  active: z.boolean().optional(), paused: z.boolean().optional(),
}));
const asset = z.object({ is_active: z.boolean().optional() });

function validate(schema: z.ZodType) {
  return (body: unknown): Result => {
    schema.parse(body);
    return { status: 'ok' };
  };
}
const inspectAccount = validate(z.object({}));
const inspectHooks = validate(z.array(z.unknown()));

function inspectProject(body: unknown): Result {
  const { permissions } = project.parse(body);
  const level = Math.max(permissions?.project_access?.access_level ?? -1, permissions?.group_access?.access_level ?? -1);
  return level < 0 ? { status: 'ok' } : { status: 'ok', detail: 'access_level=' + level };
}

function inspectRunners(body: unknown): Result {
  const available = runners.parse(body).some(runner =>
    (runner.online ?? runner.status === 'online') && runner.active !== false && !runner.paused);
  return available ? { status: 'ok' } : { status: 'fail', code: 'NO_ACTIVE_RUNNER' };
}

function signature(path: string, keyId: string, secret: string) {
  const date = new Date().toUTCString();
  const canonical = `(request-target): get ${path}\naccept: application/json\ndate: ${date}`;
  const mac = createHmac('sha256', secret).update(canonical).digest('base64');
  return {
    Accept: 'application/json', Date: date,
    Authorization: `Signature keyId="${keyId}",algorithm="hmac-sha256",headers="(request-target) accept date",signature="${mac}"`,
  };
}

function invalidConfig() {
  const checks: Check[] = [{ name: 'config', status: 'fail', latencyMs: 0, code: 'INVALID_CONFIG' }];
  return { ok: false, durationMs: 0, checks };
}

async function checkMysql(config: NonNullable<Config['mysql']>, password: string | undefined,
  _production: boolean, timeout: number): Promise<Check> {
  const start = performance.now();
  const finish = (code?: string): Check => ({ name: 'mysql', latencyMs: Math.round(performance.now() - start),
    ...(code ? { status: 'fail', code } : { status: 'ok' }) });
  const { host, port, user, database, sslRejectUnauthorized } = config;
  if (!password?.trim()) return finish('MISSING_ENV');
  const ssl = sslRejectUnauthorized !== undefined
    ? { rejectUnauthorized: sslRejectUnauthorized, verifyIdentity: sslRejectUnauthorized } : undefined;
  try {
    const { createConnection } = await import('mysql2/promise');
    const connection = await createConnection({ host, port, user, password, database, ssl, connectTimeout: timeout });
    try {
      await connection.query({ sql: 'SELECT 1', timeout });
      if (ssl) {
        const [rows] = await connection.query<import('mysql2/promise').RowDataPacket[]>({
          sql: "SHOW SESSION STATUS LIKE 'Ssl_cipher'", timeout,
        });
        if (!rows[0]?.Value) return finish('MYSQL_TLS_REQUIRED');
      }
    } finally { await connection.end(); }
    return finish();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return finish(code === 'HANDSHAKE_NO_SSL_SUPPORT' || code === 'HANDSHAKE_SSL_ERROR'
      ? 'MYSQL_TLS_REQUIRED' : 'MYSQL_CONNECT_FAILED');
  }
}

function validImageRule(raw: string) {
  const rule = raw.trim();
  if (rule.startsWith('sha256:')) return /^sha256:[a-f0-9]{64}$/.test(rule);
  // Image metadata accepts registry, tag and digest prefixes as well as full references.
  return /^[a-z0-9][a-z0-9._-]*(?::\d{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*(?:\/|:[\w.-]{0,128}|@(?:sha256:[a-f0-9]{64})?)?$/i.test(rule);
}

async function probeStockSandbox(platform: 'darwin' | 'linux', timeoutMs: number, env: NodeJS.ProcessEnv): Promise<boolean> {
  const sdk = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-sdk-client/package.json');
  const cli = createRequire(sdk).resolve('@deepseek-ai/dsh/package.json');
  const fromSandbox = createRequire(createRequire(cli).resolve('@deepseek-ai/dsh-sandbox-local'));
  const run = promisify(execFile);
  const options = { timeout: timeoutMs, killSignal: 'SIGKILL' as const, maxBuffer: 65536, env: { PATH: process.env.PATH } };
  if (platform === 'darwin') {
    const seatbelt = '/usr/bin/sandbox-exec';
    await checkAccess(seatbelt, constants.X_OK);
    await run(seatbelt, ['-p', '(version 1)(allow default)(deny file-write* (subpath "/System"))', '--', '/usr/bin/true'], options);
    return true;
  }
  const start = performance.now();
  const runner = sandboxRunner(platform, env);
  try {
    const { bwrapProfileArgs } = fromSandbox('@deepseek-ai/dsh-util-bwrap');
    const args = bwrapProfileArgs({ mode: 'read-only', workspaceRoot: '/' });
    const [program, ...prefix] = runner?.runnerCommand ?? ['bwrap'];
    await run(program, [...prefix, ...args, '--', 'true'], options);
    return true;
  } catch {
    if (runner) return false;
    const { launcherPath, probe } = fromSandbox('@deepseek-ai/node-addon-system/landlock-run');
    const remaining = timeoutMs - Math.ceil(performance.now() - start);
    return remaining > 0 && probe(launcherPath(), { timeoutMs: remaining }) !== 'unusable';
  }
}

async function checkIsolation(config: NonNullable<Config['isolation']>, env: NodeJS.ProcessEnv,
  opts: Options, timeoutMs: number): Promise<Check> {
  const start = performance.now();
  const finish = (status: Check['status'], code?: string): Check =>
    ({ name: 'isolation', latencyMs: Math.round(performance.now() - start), status, code });
  const images = env[config.allowedLabImagesEnv ?? 'DETENT_ALLOWED_LAB_IMAGES'];
  if (images !== undefined && !images.split(',').every(validImageRule)) return finish('fail', 'INVALID_LAB_IMAGES');
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin' && platform !== 'linux') return finish('fail', 'UNSUPPORTED_PLATFORM');
  if (config.driver && config.driver !== 'auto' && config.driver !== platform)
    return finish('fail', 'UNSUPPORTED_ISOLATION_DRIVER');
  try { selectIsolationDriver(platform, env); }
  catch { return finish('fail', 'UNSUPPORTED_ISOLATION_DRIVER'); }
  if (env.DETENT_ISOLATION_DRIVER?.trim() === 'container' && env.DETENT_RUNTIME_MODE?.trim() === 'zone2')
    return finish('ok', 'CONTAINER_ISOLATION');
  const failure = platform === 'darwin' ? 'SEATBELT_UNAVAILABLE' : 'SANDBOX_UNAVAILABLE';
  try {
    const ready = await (opts.probeSandbox ? opts.probeSandbox(platform, timeoutMs) : probeStockSandbox(platform, timeoutMs, env));
    return ready ? finish('ok') : finish('fail', failure);
  } catch { return finish('fail', failure); }
}

export async function runProbes(config: Config, opts: Options = {}) {
  const started = performance.now();
  const parsed = configSchema.safeParse(config);
  const timeout = z.int().positive().max(30_000).safeParse(opts.timeoutMs ?? 5000);
  if (!parsed.success || !timeout.success) return invalidConfig();
  const { webhookHealthUrl, gitlab, jumpserver, probes, mysql, isolation, model, profile } = parsed.data;
  const signal = AbortSignal.timeout(timeout.data);
  const request = opts.fetch ?? fetch;
  const env = opts.env ?? process.env;
  const secrets = new Set<string>();
  function credential(name?: string) {
    const value = name && Object.hasOwn(env, name) ? env[name] : undefined;
    if (value) secrets.add(value);
    return value;
  }
  const checks: (Check | Promise<Check>)[] = [];

  async function get(name: string, url: string, options: RequestOptions = {}): Promise<Check> {
    const start = performance.now();
    const finish = (result: Result): Check => ({ name, latencyMs: Math.round(performance.now() - start), ...result });
    try {
      let page = 1;
      for (;;) {
        signal.throwIfAborted();
        const target = page === 1 ? url : url + '?page=' + page;
        // Probes can verify a redirect status without following it.
        const redirect = options.expectStatus === undefined ? 'error' : 'manual';
        const response = await request(target, { method: 'GET', headers: options.headers, redirect, signal });
        const code = 'HTTP_' + response.status;
        const expected = options.expectStatus === undefined ? response.ok : response.status === options.expectStatus;
        if (!expected || !options.inspect) {
          void response.body?.cancel().catch(() => undefined);
          const detail = response.status === 403 ? options.forbidden : undefined;
          return finish({ status: expected ? 'ok' : 'fail', code, detail });
        }
        const result = options.inspect(await response.json());
        // Only follow a numeric page on the original endpoint, never a server-supplied URL.
        if (result.code !== 'NO_ACTIVE_RUNNER') return finish({ code, ...result });
        const next = Number(response.headers.get('x-next-page'));
        if (!Number.isSafeInteger(next) || next <= page) return finish(result);
        page = next;
      }
    } catch (error) {
      const invalid = error instanceof SyntaxError || error instanceof z.ZodError;
      return finish({ status: 'fail', code: signal.aborted ? 'TIMEOUT' : invalid ? 'INVALID_RESPONSE' : 'NETWORK_ERROR' });
    }
  }

  if (webhookHealthUrl) checks.push(get('webhook', webhookHealthUrl));
  if (gitlab) {
    const token = credential(gitlab.tokenEnv);
    if (!token) checks.push({ name: 'gitlab.user', status: 'fail', latencyMs: 0, code: 'MISSING_ENV' });
    else {
      const headers = { 'PRIVATE-TOKEN': token };
      const api = gitlab.baseUrl.replace(/\/+$/, '') + '/api/v4';
      checks.push(get('gitlab.user', api + '/user', { headers, inspect: inspectAccount }));
      for (const id of gitlab.projectIds) {
        const name = 'gitlab.project.' + id;
        const url = api + '/projects/' + encodeURIComponent(String(id));
        checks.push(get(name, url, { headers, inspect: inspectProject }));
        if (gitlab.requireHooksAccess) checks.push(get(name + '.hooks', url + '/hooks', {
          headers, forbidden: 'missing_hooks_access — Maintainer+ permission required',
          inspect: inspectHooks,
        }));
        if (gitlab.requireActiveRunner)
          checks.push(get(name + '.runners', url + '/runners', { headers, inspect: inspectRunners }));
      }
    }
  }

  if (jumpserver) {
    const token = credential(jumpserver.tokenEnv);
    const keyId = jumpserver.tokenEnv ? undefined : credential(jumpserver.keyIdEnv);
    const secret = jumpserver.tokenEnv ? undefined : credential(jumpserver.secretEnv);
    if (jumpserver.tokenEnv ? !token : !keyId || !secret)
      checks.push({ name: 'jumpserver.profile', status: 'fail', latencyMs: 0, code: 'MISSING_ENV' });
    else if (!token && !/^[\w.-]+$/.test(keyId!))
      checks.push({ name: 'jumpserver.profile', status: 'fail', latencyMs: 0, code: 'INVALID_KEY_ID' });
    else {
      const api = jumpserver.baseUrl.replace(/\/+$/, '') + '/api/v1';
      const check = (name: string, path: string, inspect: RequestOptions['inspect']) => {
        const url = new URL(api + path);
        const headers: Record<string, string> = token ? { Authorization: 'Bearer ' + token }
          : signature(url.pathname, keyId!, secret!);
        if (jumpserver.orgId) headers['X-JMS-ORG'] = jumpserver.orgId;
        checks.push(get(name, url.href, { headers, inspect }));
      };
      check('jumpserver.profile', '/users/profile/', inspectAccount);
      for (const id of jumpserver.assetIds ?? [])
        check('jumpserver.asset.' + id, '/perms/users/self/assets/' + encodeURIComponent(id) + '/', body =>
          asset.parse(body).is_active === false ? { status: 'fail', code: 'INACTIVE_ASSET' } : { status: 'ok' });
    }
    if (jumpserver.verifyJobLogNote !== false) checks.push({
      name: 'jumpserver.jobLog', status: 'warn', latencyMs: 0, code: 'CREATOR_SCOPED',
      detail: 'JumpServer v4 scopes ops/job-execution/task-detail/ to creator=request.user. Reconcile with the job creator credential.',
    });
  }

  if (mysql) checks.push(checkMysql(mysql, credential(mysql.passwordEnv),
    profile === 'production' || env.DETENT_STORAGE_PROFILE === 'production', timeout.data));
  if (isolation) checks.push(checkIsolation(isolation, env, opts, timeout.data));
  if (model) {
    const key = credential(model.apiKeyEnv);
    if (!key?.trim()) checks.push({ name: 'model', status: 'fail', latencyMs: 0, code: 'MISSING_ENV' });
    else if (!model.probeModels) checks.push({ name: 'model', status: 'ok', latencyMs: 0, code: 'KEY_PRESENT' });
    else {
      const api = model.baseUrl.replace(/\/+$/, '');
      const anthropic = model.provider === 'anthropic' ||
        model.provider === 'deepseek-official' && /\/anthropic(?:\/v1)?$/.test(api);
      const headers: Record<string, string> = anthropic
        ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' } : { Authorization: 'Bearer ' + key };
      checks.push(get('model.models', api + '/models', { headers }));
    }
  }

  for (const probe of probes ?? []) checks.push(get(probe.name, probe.url, { expectStatus: probe.expectStatus ?? 200 }));
  if (!checks.length) checks.push({ name: 'config', status: 'warn', latencyMs: 0, code: 'NO_TARGETS' });
  const results = await Promise.all(checks);
  // Probe names and asset identifiers are supplied by the config, never by the remote service.
  for (const check of results) {
    for (const secret of secrets) if (check.name.includes(secret)) check.name = '[redacted]';
  }
  return { ok: results.every(check => check.status !== 'fail'), durationMs: Math.round(performance.now() - started), checks: results };
}

async function checkKeyring(env: NodeJS.ProcessEnv) {
  const inline = env.DETENT_KEYRING;
  const file = env.DETENT_KEYRING_FILE;
  let raw: unknown;
  if (inline !== undefined && file === undefined) raw = JSON.parse(inline);
  else if (file !== undefined && inline === undefined)
    raw = parseYaml(await readFile(file, 'utf8'), { maxAliasCount: 0, logLevel: 'error' });
  else throw Error('KEYRING_SOURCE_REQUIRED');
  const { services } = keyringConfigSchema.parse(raw);
  if (new Set(services.map(service => service.id)).size !== services.length) throw Error('DUPLICATE_SERVICE_ID');
}

// Check a local checkout when present. Only the trusted revision manager can activate it.
async function checkHub(repo?: string) {
  if (!repo) return 'BOOTSTRAP_ALLOWED';
  if (!(await lstat(repo)).isDirectory()) throw Error('INVALID_HUB');
  const path = join(repo, 'governance.yaml');
  const file = await lstat(path).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return undefined;
  });
  if (!file) return 'BOOTSTRAP_ALLOWED';
  if (!file.isFile()) throw Error('INVALID_GOVERNANCE');
  hubGovernanceSchema.parse(parseYaml(await readFile(path, 'utf8'), { maxAliasCount: 0, logLevel: 'error' }));
  return 'GOVERNANCE_VALID';
}

export async function runPreflight(config: Config = {}, opts: Options = {}) {
  const started = performance.now();
  const env = opts.env ?? process.env;
  const checks: Check[] = [];
  async function check(name: string, failure: string, validate: () => void | string | Promise<void | string>) {
    const start = performance.now();
    let result: Result;
    try {
      const code = await validate();
      result = code ? { status: 'ok', code } : { status: 'ok' };
    } catch {
      // Parser errors may contain key material, configuration values or absolute paths.
      result = { status: 'fail', code: failure };
    }
    checks.push({ name, ...result, latencyMs: Math.round(performance.now() - start) });
    return result.status === 'ok';
  }

  const legacy = ['DETENT_CARD_KEY', 'DETENT_CHANGE_KEY', 'DETENT_CONNECTIONS', 'DETENT_CONNECTIONS_FILE', 'DETENT_TARGETS'];
  if (legacy.some(key => env[key])) checks.push({ name: 'legacy_env', status: 'fail', code: 'LEGACY_ENV_KEY', latencyMs: 0 });
  if (env.DETENT_EXECUTOR_URL) await check('remote_executor', 'INVALID_EXECUTOR_CONFIG', () => {
    if (!env.DETENT_EXECUTOR_TOKEN?.trim() || (env.BOT_TURN_KEY?.trim().length ?? 0) < 32)
      throw Error('INVALID_EXECUTOR_CONFIG');
  });
  for (const key of ['DETENT_SIGNING_KEY', 'DETENT_LEDGER_KEY']) {
    const value = env[key]?.trim();
    if (value !== undefined) await check(key, 'INVALID_EXECUTOR_KEY', () => {
      if ((key === 'DETENT_LEDGER_KEY' ? Buffer.byteLength(value) : value.length) < 32) throw Error('INVALID_EXECUTOR_KEY');
    });
  }
  await check('keyring', 'INVALID_KEYRING', () => checkKeyring(env));
  await check('DETENT_ROOT_OWNERS', 'INVALID_ROOT_OWNERS', () => {
    const raw = env.DETENT_ROOT_OWNERS?.trim() ?? '';
    const owners = raw.startsWith('[') ? JSON.parse(raw) : raw.split(',');
    hubGovernanceSchema.shape.rootOwners.unwrap().parse(owners);
  });
  await check('hub', 'INVALID_HUB', () => checkHub(env.DETENT_GIT_REPO));
  const profile = env.DETENT_STORAGE_PROFILE ?? 'development';
  if (await check('DETENT_STORAGE_PROFILE', 'INVALID_STORAGE_PROFILE', () => storageProfile.parse(profile))) {
    for (const role of ['control', 'clearinghouse', 'kill_switch'] as const)
      await check('mysql.' + role, 'INVALID_STORAGE_CONFIG', () => { resolveMysqlConfig(role, env); });
  }
  const images = env.DETENT_ALLOWED_LAB_IMAGES;
  if (images !== undefined)
    await check('DETENT_ALLOWED_LAB_IMAGES', 'INVALID_LAB_IMAGES', () => {
      if (!images.split(',').every(validImageRule)) throw Error('INVALID_LAB_IMAGES');
    });

  // Optional network probes run only after the host configuration passes.
  if (checks.every(c => c.status === 'ok') && Object.keys(config).length)
    checks.push(...(await runProbes(config, opts)).checks);
  return { ok: checks.every(c => c.status !== 'fail'), durationMs: Math.round(performance.now() - started), checks };
}

async function main() {
  try {
    const { values } = parseArgs({ options: { config: { type: 'string' }, 'timeout-ms': { type: 'string', default: '5000' } } });
    const config = values.config === undefined ? {} : JSON.parse(await readFile(values.config, 'utf8'));
    return await runPreflight(config, { timeoutMs: Number(values['timeout-ms']) });
  } catch {
    return invalidConfig();
  }
}

if (import.meta.main) {
  const report = await main();
  console.log(JSON.stringify(report));
  process.exitCode = report.ok ? 0 : 1;
}
