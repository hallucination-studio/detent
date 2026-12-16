import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, realpathSync, rmSync } from 'node:fs';
import type { MysqlClient } from '../storage/src/index.js';
import { createTestDatabase, disposeTestDatabases } from '../storage/tests/mysql-harness.js';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { DshRunner, RUNTIME_MIGRATIONS_DIR, startRuntimeMcpServer } from '../runtime/src/index.js';
import { storageRoot } from '../runtime/src/paths.js';
import { createOrderConfirmationWorld, createRenewalReminderWorld, prepareScenario,
  type TargetWorld } from '../runtime/tests/scenarios/open-delivery-worlds.js';
import { evidencePath, evidenceSecrets, redactEvidence, writePrivateJson } from './e2e/evidence.js';
import { buildDiagnosticTrace } from './live-diagnostics.js';
import { extractInvokedScripts, inspectArchivedPrograms } from './live-programs.js';
import { evaluateRunPass, parseScenarioSelector, scoreExecution } from './live-score.js';

type Scenario = Awaited<ReturnType<typeof prepareScenario>>;
type Telemetry = Awaited<ReturnType<DshRunner['runIsolatedLab']>>;

export function labProxy(env: NodeJS.ProcessEnv) {
  const { DETENT_LAB_PROXY_URL: proxy, DETENT_LAB_TURNS_DIR: dir } = env;
  if (proxy === undefined && dir === undefined) return;
  if (!proxy || !dir) throw Error('LAB_PROXY_PAIR_REQUIRED');
  const url = URL.parse(proxy);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw Error('INVALID_LAB_PROXY');
  if (!isAbsolute(dir) || realpathSync(dir) !== dir || dir.split('/').includes('Downloads'))
    throw Error('INVALID_TURNS_DIR');
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077))
    throw Error('UNSAFE_TURNS_DIR');
  const base = url.href.replace(/\/+$/, '');
  const host = URL.parse(env.DEEPSEEK_BASE_URL ?? '')?.hostname ?? '';
  const compat = z.literal('dashscope').optional().parse(env.BOT_MODEL_COMPAT);
  const dashscope = compat || /(^|\.)dashscope(?:-intl|-us)?\.aliyuncs\.com$/.test(host);
  return { dir: storageRoot(dir), base, env: { ...env, DEEPSEEK_BASE_URL: base + '/v1',
    ...(dashscope ? { BOT_MODEL_COMPAT: 'dashscope' } : {}) } };
}

export async function withLabRoute<T>(proxy: ReturnType<typeof labProxy>,
  endpoint: { url: string; binding: { exp: number }; token: string },
  work: (url: string, env?: NodeJS.ProcessEnv) => Promise<T>) {
  if (!proxy) return work(endpoint.url);
  const id = randomBytes(16).toString('hex');
  const file = join(proxy.dir, id + '.json');
  const port = z.int().positive().parse(Number(new URL(endpoint.url).port));
  const auth = createHash('sha256').update('Bearer ' + endpoint.token).digest('hex');
  writePrivateJson(file, { port, exp: endpoint.binding.exp, pid: process.pid, auth });
  try { return await work(proxy.base + '/turn/' + id + '/mcp', proxy.env); }
  finally { rmSync(file, { force: true }); }
}

async function run(proxy: ReturnType<typeof labProxy>, world: TargetWorld, liquidArchive: MysqlClient, previous?: Set<string>) {
  let scenario: Scenario | undefined;
  try {
    scenario = await prepareScenario(world, liquidArchive);
    const { options, snapshot, sessions } = scenario;
    const server = await startRuntimeMcpServer(options);
    const { trace, endpoint } = server;
    const secrets = [endpoint.token, process.env.DEEPSEEK_API_KEY!];
    const scrub = (s: string) => secrets.reduce((v, key) => v.replaceAll(key, '[redacted]'), s);
    let telemetry: Telemetry | undefined;
    let rawResult: RunResult | undefined;
    const start = Date.now();
    let elapsedMs: number;
    let failure: string | undefined;
    try {
      telemetry = await withLabRoute(proxy, endpoint, (url, env) =>
        new DshRunner(sessions).runIsolatedLab({
          session: options.session, endpoint: { ...endpoint, url }, env, prompt: world.userIntent,
          readonlyPaths: [snapshot], onResult: raw => { rawResult = raw; },
        }));
    } catch (error) {
      failure = scrub(error instanceof Error ? error.message : 'DSH_FAILED').slice(0, 1000);
    } finally {
      elapsedMs = Date.now() - start;
      await server.close();
    }
    const { clearinghouse } = options;
    const { execution, verificationPassed } = scoreExecution({ world, live: scenario.live, trace,
      aggregate: await clearinghouse.buildAggregateReceipt(world.resourceScope),
      receipts: await clearinghouse.listReceipts(world.resourceScope) });
    let diagnostic: ReturnType<typeof buildDiagnosticTrace> | undefined;
    let diagnosticError: string | undefined;
    let invoked: string[] = [];
    if (rawResult) {
      try {
        diagnostic = buildDiagnosticTrace(rawResult, scrub);
        const calls = diagnostic.sessions.flatMap(s => s.steps.flatMap(step => step.tools));
        invoked = extractInvokedScripts(calls, endpoint.workspace);
      } catch { diagnosticError = 'DIAGNOSTIC_PARSE_FAILED'; }
    }
    const { lines, ...archives } = await inspectArchivedPrograms({ options, workspace: endpoint.workspace, trace, invoked,
      receiptDigest: execution.signedReceipts.digest, secrets,
      recover: process.env.DETENT_HOST_RECOVER_ARCHIVE === '1' && execution.exact && verificationPassed });
    const { reuse, passed } = evaluateRunPass({ issueRef: world.issueRef, completed: telemetry?.finishReason === 'completed',
      execution, verificationPassed, ...archives, trace, lines, previous,
      precedentReferences: telemetry?.calls.filter(c => c.referencesPrecedent && c.failed === false).length ?? 0 });
    const result = { issue: world.issueRef, elapsedMs, total: world.total, anomalous: world.observations.length,
      scope: world.resourceScope, telemetry, failure, frictionSummary: diagnostic?.frictionSummary, diagnosticError,
      toolEvidence: trace.map(({ tool, result }) => ({ tool, result })), ...archives, execution, verificationPassed, reuse, passed };
    return {
      lines,
      report: redactEvidence(result, secrets) as typeof result,
      diagnostic: diagnostic ? { issue: world.issueRef, ...diagnostic } : undefined,
    };
  } finally {
    try { await scenario?.close(); }
    finally { world.dispose(); }
  }
}

async function main() {
  const proxy = labProxy(process.env);
  if (!process.env.DEEPSEEK_API_KEY) throw Error('DEEPSEEK_API_KEY_REQUIRED');
  const selected = parseScenarioSelector(process.env.DETENT_LIVE_ONLY);
  const reportPath = evidencePath(process.env.DETENT_LIVE_REPORT_PATH ?? '/tmp/detent-live-open-delivery-report.json');
  const tracePath = evidencePath(process.env.DETENT_LIVE_TRACE_PATH ?? '/tmp/detent-live-open-delivery-trace.json');
  if (reportPath === tracePath) throw Error('DISTINCT_TRACE_PATH_REQUIRED');
  const db = await createTestDatabase([{ domain: 'runtime', dir: RUNTIME_MIGRATIONS_DIR }], { isolated: true });
  const runs = [];
  const traces = [];
  try {
    let firstLines: Set<string> | undefined;
    if (selected.includes('323')) {
      const first = await run(proxy, createOrderConfirmationWorld(), db.client);
      firstLines = first.lines;
      runs.push(first.report);
      if (first.diagnostic) traces.push(first.diagnostic);
    }
    if (selected.includes('324')) {
      const second = await run(proxy, createRenewalReminderWorld(), db.client, firstLines);
      runs.push(second.report);
      if (second.diagnostic) traces.push(second.diagnostic);
    }
  } finally { await db.close(); }
  const report = { model: process.env.model ?? 'deepseek-v4-flash', provider: process.env.provider ?? 'deepseek-official',
    runs, passed: runs.length > 0 && runs.every(r => r.passed),
    elapsedDeltaMs: runs.length >= 2 ? runs[1].elapsedMs - runs[0].elapsedMs : null };
  const secrets = evidenceSecrets(process.env);
  writePrivateJson(reportPath, redactEvidence(report, secrets));
  writePrivateJson(tracePath, redactEvidence({ model: report.model, provider: report.provider, traces }, secrets));
  console.table(runs.map(r => ({ issue: r.issue, passed: r.passed, ms: r.elapsedMs, steps: r.telemetry?.steps,
    input: r.telemetry?.inputTokens, output: r.telemetry?.outputTokens, sends: r.execution.physicalSends,
    precision: r.execution.precision, recall: r.execution.recall, pending: r.execution.pending,
    settled: r.execution.settled, overlap: r.reuse?.exactTrimmedLineFraction })));
  if (!report.passed) process.exitCode = 1;
}

if (import.meta.main) {
  try { await main(); }
  catch { console.error('LIVE_DELIVERY_FAILED'); process.exitCode = 1; }
  finally { await disposeTestDatabases(); }
}
