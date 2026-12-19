import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExecutionError } from '../execution/types.js';
import { assertZeroExternalSecrets, buildColleagueRuntimeProfile } from './colleague.js';

/**
 * Zone 2 standalone `detent-runtime` bootstrap entrypoint.
 * Verifies zero Zone 1 credentials leaked into env and prepares the isolated
 * explicit-allowlist profile specification with clean empty processCwd.
 */
export function prepareRuntimeBootstrap(env: NodeJS.ProcessEnv = process.env) {
  assertZeroExternalSecrets(env);
  const modelProxyUrl = env.DETENT_MODEL_PROXY_URL?.trim();
  if (!modelProxyUrl) {
    throw new ExecutionError('MISSING_MODEL_PROXY_URL', 'DETENT_MODEL_PROXY_URL is required for detent-runtime');
  }
  if (!env.DETENT_MODEL_SESSION_TOKEN?.trim()) {
    throw new ExecutionError('MISSING_LEASE_CAPABILITY', 'DETENT_MODEL_SESSION_TOKEN is required for detent-runtime');
  }
  return buildColleagueRuntimeProfile({
    modelProxyUrl,
    observeUrl: env.DETENT_OBSERVE_URL?.trim() || undefined,
    workspaceCwd: env.DETENT_LOGICAL_CWD?.trim() || '/workspace/project',
    bundledSkillDir: env.DETENT_BUNDLED_SKILLS_DIR?.trim() || undefined,
    processCwd: env.DETENT_RUNTIME_PROCESS_CWD?.trim() || undefined,
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const spec = prepareRuntimeBootstrap(process.env);
    process.stdout.write(JSON.stringify({ ok: true, logicalCwd: spec.logicalCwd, processCwd: spec.processCwd, pluginCount: spec.allowlistPlugins.length }) + '\n');
  } catch (error) {
    const code = error instanceof ExecutionError ? error.code : 'RUNTIME_STARTUP_FAILED';
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(JSON.stringify({ code, message }) + '\n');
    process.exitCode = 1;
  }
}
