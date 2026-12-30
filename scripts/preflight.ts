import { readFile } from 'node:fs/promises';
import { parse as parseYaml } from 'yaml';
import { keyringConfigSchema } from '../executor/contracts.ts';

export type PreflightCheck = {
  name: string;
  status: 'ok' | 'fail';
  latencyMs: number;
  code?: string;
};

export type PreflightReport = {
  ok: boolean;
  durationMs: number;
  checks: PreflightCheck[];
};

export type PreflightOptions = {
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
};

function isSupportedNode(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!match) return false;
  const [, maj, min, pat] = match.map(Number);
  if (maj === 24) return min > 22 || (min === 22 && pat >= 3);
  if (maj > 26) return true;
  if (maj === 26) return min > 13 || (min === 13 && pat >= 1);
  return false;
}

async function validateKeyring(env: NodeJS.ProcessEnv): Promise<string> {
  const inline = env.DETENT_KEYRING;
  const file = env.DETENT_KEYRING_FILE;
  if (inline === undefined && file === undefined) return 'NOT_CONFIGURED';
  if (inline !== undefined && file !== undefined) throw Error('AMBIGUOUS_KEYRING');
  const raw = inline !== undefined
    ? JSON.parse(inline)
    : parseYaml(await readFile(file!, 'utf8'), { maxAliasCount: 0, logLevel: 'error' });
  const { services } = keyringConfigSchema.parse(raw);
  if (new Set(services.map(s => s.id)).size !== services.length) throw Error('DUPLICATE_SERVICE_ID');
  return 'KEYRING_VALID';
}

function validateMysqlRole(role: 'control' | 'clearinghouse' | 'kill_switch', env: NodeJS.ProcessEnv): string {
  const prefix = `DETENT_${role.toUpperCase()}_MYSQL_`;
  const host = env[prefix + 'HOST'] ?? env.MYSQL_HOST;
  const user = env[prefix + 'USER'] ?? env.MYSQL_USER;
  const database = env[prefix + 'DATABASE'] ?? env.MYSQL_DATABASE;
  if (host === undefined && user === undefined && database === undefined) return 'NOT_CONFIGURED';
  if (!host?.trim() || !user?.trim() || !database?.trim()) throw Error('INVALID_MYSQL_CONFIG');
  return 'CONFIGURED';
}

export async function runPreflight(_config: Record<string, unknown> = {}, opts: PreflightOptions = {}): Promise<PreflightReport> {
  const started = performance.now();
  const env = opts.env ?? process.env;
  const checks: PreflightCheck[] = [];

  async function run(name: string, failureCode: string, fn: () => string | Promise<string>) {
    const start = performance.now();
    try {
      const code = await fn();
      checks.push({ name, status: 'ok', code, latencyMs: Math.round(performance.now() - start) });
    } catch {
      // Never echo parser errors that may contain key material or local paths.
      checks.push({ name, status: 'fail', code: failureCode, latencyMs: Math.round(performance.now() - start) });
    }
  }

  await run('node', 'UNSUPPORTED_NODE_VERSION', () => {
    if (!isSupportedNode(opts.nodeVersion ?? process.versions.node)) throw Error('UNSUPPORTED_NODE_VERSION');
    return 'SUPPORTED';
  });

  await run('keyring', 'INVALID_KEYRING', () => validateKeyring(env));

  for (const role of ['control', 'clearinghouse', 'kill_switch'] as const) {
    await run(`mysql.${role}`, 'INVALID_STORAGE_CONFIG', () => validateMysqlRole(role, env));
  }

  return {
    ok: checks.every(c => c.status === 'ok'),
    durationMs: Math.round(performance.now() - started),
    checks,
  };
}

if (import.meta.main) {
  const report = await runPreflight();
  console.log(JSON.stringify(report));
  process.exitCode = report.ok ? 0 : 1;
}
