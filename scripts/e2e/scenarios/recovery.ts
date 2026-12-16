import { spawnSync } from 'node:child_process';
import { assertProbeBaselinesRestored, captureProbeBaselines, checkHealthEndpoints, checkMysqlHygiene,
  type Environment } from '../environment.js';
import { check } from '../evidence.js';

export async function recovery(env: Environment, live: boolean) {
  await checkHealthEndpoints([env.controlAUrl, env.p0Url, env.controlBUrl]);
  const mysql = await checkMysqlHygiene();
  const before = await captureProbeBaselines(env.probes, env.probeToken);
  const start = performance.now();
  const smoke = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/contract-smoke.ts', ...live ? ['--live'] : []],
    { stdio: 'ignore' });
  const elapsed = performance.now() - start;
  check(elapsed <= 60_000, 'CONTRACT_DEADLINE_EXCEEDED');
  check(smoke.status === 0, 'CONTRACT_FAILED');
  assertProbeBaselinesRestored(before, await captureProbeBaselines(env.probes, env.probeToken));
  await checkMysqlHygiene();
  return { healthy: 3, probes: 3, mysql, contractMs: Math.ceil(elapsed) };
}
