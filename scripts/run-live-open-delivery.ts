import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DshRunner, startRuntimeMcpServer } from '../runtime/src/index.js';
import { storageRoot } from '../runtime/src/paths.js';
import { createOrderConfirmationWorld, createRenewalReminderWorld, prepareScenario,
  type TargetWorld } from '../runtime/tests/scenarios/open-delivery-worlds.js';
import { buildDiagnosticTrace } from './live-diagnostics.js';
import { extractInvokedScripts, inspectArchivedPrograms } from './live-programs.js';
import { evaluateRunPass, parseScenarioSelector, scoreExecution } from './live-score.js';

type Scenario = ReturnType<typeof prepareScenario>;
type Telemetry = Awaited<ReturnType<DshRunner['runIsolatedLab']>>;

async function run(world: TargetWorld, archiveRoot: string, previous?: Set<string>) {
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'detent-live-')));
  const keepSession = process.env.DETENT_KEEP_SESSION === '1';
  let scenario: Scenario | undefined;
  try {
    scenario = prepareScenario(world, data, archiveRoot);
    const { options, snapshot } = scenario;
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
      telemetry = await new DshRunner(options.sessions).runIsolatedLab({
        endpoint, prompt: world.userIntent, readonlyPaths: [snapshot],
        onResult: raw => { rawResult = raw; },
      });
    } catch (error) {
      failure = scrub(error instanceof Error ? error.message : 'DSH_FAILED').slice(0, 1000);
    } finally {
      elapsedMs = Date.now() - start;
      await server.close();
    }
    const { clearinghouse } = options;
    const { execution, verificationPassed } = scoreExecution({ world, live: scenario.live, trace,
      aggregate: clearinghouse.buildAggregateReceipt(world.resourceScope),
      receipts: clearinghouse.listReceipts(world.resourceScope) });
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
    const { lines, ...archives } = inspectArchivedPrograms({ options, workspace: endpoint.workspace, trace, invoked,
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
      report: JSON.parse(scrub(JSON.stringify(result))) as typeof result,
      diagnostic: diagnostic ? { issue: world.issueRef, sessionDataDir: keepSession ? data : undefined, ...diagnostic } : undefined,
    };
  } finally {
    scenario?.close();
    world.dispose();
    if (!keepSession) {
      // Materialized directories have no write bits. Avoid following any worker-created symlinks.
      const dirs = [data];
      for (const dir of dirs) {
        chmodSync(dir, 0o700);
        for (const entry of readdirSync(dir, { withFileTypes: true }))
          if (entry.isDirectory()) dirs.push(join(dir, entry.name));
      }
      rmSync(data, { recursive: true, force: true });
    }
  }
}

function outputPath(file: string) {
  const path = resolve(file);
  return join(storageRoot(dirname(path)), basename(path));
}

function writeAtomic(path: string, payload: unknown) {
  const dir = dirname(path);
  const temp = join(dir, '.detent-' + randomUUID());
  writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(temp, path);
}

async function main() {
  if (!process.env.DEEPSEEK_API_KEY) throw Error('DEEPSEEK_API_KEY_REQUIRED');
  const selected = parseScenarioSelector(process.env.DETENT_LIVE_ONLY);
  const reportPath = outputPath(process.env.DETENT_LIVE_REPORT_PATH ?? '/tmp/detent-live-open-delivery-report.json');
  const tracePath = outputPath(process.env.DETENT_LIVE_TRACE_PATH ?? '/tmp/detent-live-open-delivery-trace.json');
  if (reportPath === tracePath) throw Error('DISTINCT_TRACE_PATH_REQUIRED');
  const archiveRoot = realpathSync(mkdtempSync(join(tmpdir(), 'detent-liquid-')));
  const runs = [];
  const traces = [];
  let firstLines: Set<string> | undefined;
  if (selected.includes('323')) {
    const first = await run(createOrderConfirmationWorld(), archiveRoot);
    firstLines = first.lines;
    runs.push(first.report);
    if (first.diagnostic) traces.push(first.diagnostic);
  }
  if (selected.includes('324')) {
    const second = await run(createRenewalReminderWorld(), archiveRoot, firstLines);
    runs.push(second.report);
    if (second.diagnostic) traces.push(second.diagnostic);
  }
  const report = { model: process.env.model ?? 'deepseek-v4-flash', provider: process.env.provider ?? 'deepseek-official',
    archiveRoot, runs, passed: runs.length > 0 && runs.every(r => r.passed),
    elapsedDeltaMs: runs.length >= 2 ? runs[1].elapsedMs - runs[0].elapsedMs : null };
  writeAtomic(reportPath, report);
  writeAtomic(tracePath, { model: report.model, provider: report.provider, traces });
  console.table(runs.map(r => ({ issue: r.issue, passed: r.passed, ms: r.elapsedMs, steps: r.telemetry?.steps,
    input: r.telemetry?.inputTokens, output: r.telemetry?.outputTokens, sends: r.execution.physicalSends,
    precision: r.execution.precision, recall: r.execution.recall, pending: r.execution.pending,
    settled: r.execution.settled, overlap: r.reuse?.exactTrimmedLineFraction })));
  if (!report.passed) process.exitCode = 1;
}

await main();
