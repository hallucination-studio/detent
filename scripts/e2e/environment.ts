import { existsSync } from 'node:fs';
import { z } from 'zod';
import { createRoleMysqlClient } from '../../storage/src/index.js';
import { gitSha, probeCanary, type LiveProbeSnapshot } from '../../solutions/release/src/index.js';
import { check } from './evidence.js';

const endpoint = z.url({ protocol: /^https?$/ }).refine(raw => {
  const url = new URL(raw);
  return !url.username && !url.password && !url.search && !url.hash;
}).transform(raw => raw.replace(/\/+$/, ''));
const id = z.coerce.number().int().positive();
const targets = ['dev', 'staging', 'prod'] as const;
const required = z.string().refine(value => !!value.trim());
const probe = (target: string) => endpoint.refine(url => new URL(url).pathname === '/probe/orders/' + target);
const probeUrls = z.object({ dev: probe('dev'), staging: probe('staging'), prod: probe('prod') });
type Probes = z.infer<typeof probeUrls>;
type Baselines = Record<keyof Probes, LiveProbeSnapshot>;

export function loadEnvironment(env?: NodeJS.ProcessEnv) {
  if (!env && existsSync('.env')) process.loadEnvFile('.env');
  const e = env ?? process.env;
  // Validate each service when selected so isolated scenarios need no unrelated credentials.
  return {
    controlAUrl: endpoint.parse(e.DETENT_E2E_CONTROL_A_URL ?? 'http://127.0.0.1:3000'),
    controlBUrl: endpoint.parse(e.DETENT_E2E_CONTROL_B_URL ?? 'http://127.0.0.1:3002'),
    p0Url: endpoint.parse(e.DETENT_E2E_P0_URL ?? 'http://127.0.0.1:3001'),
    get gitlabUrl() { return endpoint.parse(e.GITLAB_URL); },
    projectId: id.parse(e.DETENT_PROJECT_ID ?? 1),
    botUserId: id.parse(e.GITLAB_BOT_ID ?? 9),
    get gitlabReadToken() { return required.parse(e.GITLAB_READ_TOKEN ?? e.GITLAB_TOKEN); },
    get gitlabHumanToken() { return required.parse(e.DETENT_E2E_HUMAN_TOKEN); },
    get callbackSecret() { return required.parse(e.DETENT_CALLBACK_SECRET); },
    jumpserver(target: keyof Probes) {
      const scoped = targets.some(t => e['JUMPSERVER_JOB_ID_' + t.toUpperCase()] !== undefined);
      const jobId = scoped ? e['JUMPSERVER_JOB_ID_' + target.toUpperCase()] : e.JUMPSERVER_JOB_ID;
      return { baseUrl: endpoint.parse(e.JUMPSERVER_URL), accessKeyId: required.parse(e.JUMPSERVER_ACCESS_KEY_ID),
        signingKey: required.parse(e.JUMPSERVER_SIGNING_KEY), jobId: z.uuid().parse(jobId),
        // JumpServer's default organization ID uses zero version and variant bits.
        orgId: z.guid().optional().parse(e.JUMPSERVER_ORG_ID) };
    },
    get probes() {
      return probeUrls.parse({ dev: e.DETENT_E2E_DEV_PROBE_URL, staging: e.DETENT_E2E_STAGING_PROBE_URL,
        prod: e.DETENT_E2E_PROD_PROBE_URL });
    },
    get probeToken() { return required.parse(e.DETENT_PROBE_TOKEN ?? e.PROBE_TOKEN); },
    faultEnv: z.enum(targets).parse(e.DETENT_E2E_FAULT_ENV ?? 'dev'),
    targetSha: gitSha.optional().parse(e.DETENT_E2E_TARGET_SHA),
    targetImageDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/).optional().parse(e.DETENT_E2E_TARGET_IMAGE_DIGEST),
  };
}
export type Environment = ReturnType<typeof loadEnvironment>;

export async function checkHealthEndpoints(urls: readonly string[]) {
  await Promise.all(urls.map(async url => {
    const res = await fetch(endpoint.parse(url) + '/healthz', { redirect: 'error', signal: AbortSignal.timeout(5000) });
    await res.body?.cancel();
    check(res.status === 200, 'HEALTH_CHECK_FAILED');
  }));
}

export async function checkMysqlHygiene(env: NodeJS.ProcessEnv = process.env) {
  const ledger = Object.keys(env).some(k => k.startsWith('DETENT_CLEARINGHOUSE_MYSQL_'));
  for (const role of ['control', 'clearinghouse'] as const) {
    if (role === 'clearinghouse' && !ledger) continue;
    const db = createRoleMysqlClient(role, env);
    try {
      const [durability] = await db.query('SELECT @@innodb_flush_log_at_trx_commit AS flush_log, @@sync_binlog AS sync_log');
      check(Number(durability.flush_log) === 1 && Number(durability.sync_log) === 1, 'MYSQL_DURABILITY');
      const [tls] = await db.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
      check(typeof tls?.Value === 'string' && tls.Value.length > 0, 'MYSQL_TLS_REQUIRED');
      const [leaks] = await db.query("SELECT COUNT(*) AS n FROM information_schema.SCHEMATA WHERE LEFT(SCHEMA_NAME,12)='detent_test_'");
      check(Number(leaks.n) === 0, 'MYSQL_TEST_DATABASES_LEAKED');
      if (role === 'clearinghouse') {
        const [pending] = await db.query("SELECT COUNT(*) AS n FROM effect_attempts WHERE state IN ('MAY_HAVE_APPLIED','PARTIAL')");
        check(Number(pending.n) === 0, 'MYSQL_PENDING_ATTEMPTS');
      }
    } finally { await db.close(); }
  }
  return { durable: true, tls: true, leaked: 0, pending: ledger ? 0 : null };
}

export const noRedirect: typeof fetch = (url, init) => fetch(url, { ...init, redirect: 'error' });

export async function captureProbeBaselines(probes: Probes, probeToken: string): Promise<Baselines> {
  const [dev, staging, prod] = await Promise.all(targets.map(target =>
    probeCanary(probes[target], { auth: probeToken, fetch: noRedirect })));
  check([dev, staging, prod].every(p => p.ready && p.gitSha && p.imageDigest), 'UNAVAILABLE_PROBE_BASELINE');
  return { dev, staging, prod };
}

export function assertProbeBaselinesRestored(before: Baselines, after: Baselines) {
  for (const target of targets) {
    const a = before[target], b = after[target];
    check(a.gitSha && a.imageDigest && a.gitSha === b.gitSha && a.imageDigest === b.imageDigest &&
      a.stepPercent === b.stepPercent && a.ready && b.ready && a.errorRate === b.errorRate &&
      a.restarts === b.restarts, 'PROBE_BASELINE_DRIFT');
  }
}

const fault = z.strictObject({
  ready: z.boolean().optional(), restarts: z.int().nonnegative().optional(),
  error_rate: z.number().min(0).max(1).optional(), p99_ms: z.number().nonnegative().optional(),
});
export async function setTargetFault(probeUrl: string, probeToken: string, payload: z.infer<typeof fault>) {
  const url = new URL(endpoint.parse(probeUrl));
  check(/^\/probe\/orders\/(dev|staging|prod)$/.test(url.pathname), 'INVALID_FAULT_TARGET');
  url.pathname = url.pathname.replace('/probe/', '/fault/');
  const token = required.parse(probeToken);
  const res = await noRedirect(url, { method: 'POST', signal: AbortSignal.timeout(5000),
    headers: { Authorization: 'Bearer ' + token, 'X-Probe-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify(fault.parse(payload)) });
  await res.body?.cancel();
  check(res.status === 200, 'FAULT_REQUEST_FAILED');
}
