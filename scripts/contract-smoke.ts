import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import { probeCanary, signJumpServerHeaders } from '../solutions/release/src/http-jumpserver.js';

const start = performance.now();
const seconds = (since: number) => Number(((performance.now() - since) / 1000).toFixed(3));
let failed = false;
async function suite(name: string, check: () => void | Promise<void>) {
  const since = performance.now();
  let passed = false;
  try {
    await check();
    passed = true;
  } catch {
    // Live response bodies and request headers must stay out of diagnostics.
    failed = true;
  }
  console.log(JSON.stringify({ event: 'contract_suite', suite: name, passed, elapsedSeconds: seconds(since) }));
}

const suites = [
  ['jumpserver', 'solutions/release/tests/jumpserver-contract.test.ts'],
  ['cross-grant', 'effects/tests/cross-grant-contract.test.ts'],
  ['projection', 'gitlab/tests/receipt-projection.test.ts'],
  ['runtime', 'runtime/tests/runtime.test.ts', '-t', 'hot-chat contract'],
];
for (const [name, ...args] of suites) {
  await suite(name, () => {
    const test = spawnSync(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', ...args], { stdio: 'inherit' });
    if (test.status !== 0) throw Error('CONTRACT_FAILED');
  });
}

if (process.argv.includes('--live')) {
  const env = process.env;
  const get: typeof fetch = (url, init) => fetch(url, { ...init, method: 'GET', redirect: 'error' });
  if (env.DETENT_PROBE_URL) await suite('probe-live', async () => {
    await probeCanary(env.DETENT_PROBE_URL!, { auth: env.DETENT_PROBE_TOKEN, fetch: get });
  });
  if (env.JUMPSERVER_URL) await suite('jumpserver-live', async () => {
    const path = '/api/v1/ops/job-executions/?limit=1';
    const headers = signJumpServerHeaders({ method: 'GET', path, orgId: env.JUMPSERVER_ORG_ID,
      accessKeyId: env.JUMPSERVER_ACCESS_KEY_ID!, signingKey: env.JUMPSERVER_SIGNING_KEY! });
    const response = await get(new URL(path, env.JUMPSERVER_URL), { headers, signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw Error('LIVE_READ_FAILED');
    const rows = z.array(z.object({ id: z.string().min(1),
      parameters: z.union([z.string(), z.record(z.string(), z.unknown())]).optional() }));
    z.union([rows, z.object({ results: rows })]).parse(await response.json());
  });
}
const passed = !failed && performance.now() - start <= 60_000;
console.log(JSON.stringify({ event: 'contract_total', passed, elapsedSeconds: seconds(start) }));
if (!passed) process.exitCode = 1;
