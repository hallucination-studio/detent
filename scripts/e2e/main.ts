import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { disposeTestDatabases } from '../../storage/tests/mysql-harness.js';
import { loadEnvironment, type Environment } from './environment.js';
import { check, E2eError, E2eStateStore, evidenceSecrets, modes, names, type ScenarioResult } from './evidence.js';
import { BoundedGitLabObserver } from './gitlab-observer.js';
import { boundedAuthority } from './scenarios/bounded-authority.js';
import { openDelivery } from './scenarios/open-delivery.js';
import { parallelUnits } from './scenarios/parallel-units.js';
import { recovery } from './scenarios/recovery.js';
import { release } from './scenarios/release.js';

export function parseCli(args: string[]) {
  const { values } = parseArgs({ args, options: {
    mode: { type: 'string', default: 'fast' }, scenario: { type: 'string', multiple: true },
    resume: { type: 'boolean', default: false }, state: { type: 'string' }, report: { type: 'string' },
  } });
  const mode = modes.parse(values.mode);
  const defaults = names.options.slice(0, { contract: 1, fast: 4, live: 5 }[mode]);
  const selected = values.scenario?.map(s => names.parse(s)) ?? defaults;
  check(selected.every(s => defaults.includes(s)), 'SCENARIO_OUTSIDE_MODE');
  return { mode, scenarios: [...new Set(selected)], resume: values.resume, state: values.state, report: values.report };
}

async function run(scenario: ScenarioResult['scenario'], env: Environment, live: boolean): Promise<ScenarioResult> {
  const start = performance.now();
  let observer: BoundedGitLabObserver | undefined;
  const result: ScenarioResult = { scenario, passed: false, elapsedMs: 0, queryCount: 0, metrics: {} };
  try {
    switch (scenario) {
      case 'recovery': result.metrics = await recovery(env, live); break;
      case 'release': result.metrics = await release(env); break;
      case 'bounded-authority': result.metrics = await boundedAuthority(); break;
      case 'parallel-units':
        observer = new BoundedGitLabObserver(env);
        result.metrics = await parallelUnits(env, observer);
        break;
      case 'open-delivery': result.metrics = openDelivery(); break;
    }
    result.passed = true;
  } catch (error) {
    result.errorCode = error instanceof E2eError ? error.message : 'INTERNAL_ERROR';
  }
  result.elapsedMs = Math.ceil(performance.now() - start);
  result.queryCount = observer?.queryCount ?? 0;
  return result;
}

async function main() {
  const start = performance.now();
  const options = parseCli(process.argv.slice(2));
  const env = loadEnvironment();
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const store = new E2eStateStore({ ...options, headSha, secrets: evidenceSecrets(process.env) });
  const results: ScenarioResult[] = [];
  const budgetMs = options.mode === 'fast' ? 300_000 : null;
  try {
    for (const scenario of options.scenarios) {
      const prior = store.resumed(scenario);
      const result = prior ?? await run(scenario, env, options.mode === 'live');
      if (!prior) store.record(result);
      results.push(result);
      if (!result.passed || (budgetMs && performance.now() - start > budgetMs)) break;
    }
  } finally { await disposeTestDatabases(); }
  const elapsedMs = Math.ceil(performance.now() - start);
  const withinBudget = budgetMs === null || elapsedMs <= budgetMs;
  const passed = withinBudget && results.length === options.scenarios.length && results.every(r => r.passed);
  const summary = store.report({ mode: options.mode, passed, elapsedMs, budgetMs, withinBudget, results });
  console.log(JSON.stringify(summary));
  if (!passed) process.exitCode = 1;
}

if (import.meta.main) {
  main().catch(error => {
    const errorCode = error instanceof E2eError ? error.message : 'E2E_DRIVER_FAILED';
    console.error(JSON.stringify({ passed: false, errorCode }));
    process.exitCode = 1;
  });
}
