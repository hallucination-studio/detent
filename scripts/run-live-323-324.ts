import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest } from '../effects/src/index.js';
import { archiveLiquidArtifact, DshRunner, listLiquidPrecedentIndexes, startRuntimeMcpServer,
  workspaceFile } from '../runtime/src/index.js';
import { storageRoot } from '../runtime/src/paths.js';
import { createWorld323, createWorld324, prepareScenario, type TargetWorld } from '../runtime/tests/scenarios/worlds-323-324.js';

type Scenario = ReturnType<typeof prepareScenario>;
type Trace = Awaited<ReturnType<typeof startRuntimeMcpServer>>['trace'];
type Telemetry = Awaited<ReturnType<DshRunner['runIsolatedLab']>>;

function score(world: TargetWorld, { live, options }: Scenario, trace: Trace) {
  const { clearinghouse: ledger } = options;
  const { skipped, lost } = live.faults;
  const expected = new Map(world.groundTruthTargets);
  if (skipped) expected.delete(skipped.targetId);
  const physical = [...live.applied.values()];
  const receipts = ledger.listReceipts(world.resourceScope).filter(r => r.outcome === 'CONFIRMED');
  const confirmed = new Set(receipts.map(r => r.effectId));
  const matches = physical.filter(item => isDeepStrictEqual(expected.get(item.targetId), item));
  const matching = new Set(matches.map(item => item.targetId)).size;
  const precision = physical.length ? matching / physical.length : 0;
  const recall = matching / expected.size;
  const aggregate = ledger.buildAggregateReceipt(world.resourceScope);
  const { settled, pending, signedReceipts } = aggregate;
  const executed = trace.find(t => t.tool === 'request_grant_and_execute' && t.result.signedReceipts)?.result;
  const reconciled = trace.find(t => t.tool === 'reconcile_and_read_receipt' && t.result.settled === true)?.result;
  const final = reconciled ?? executed;
  const evidence = (result: typeof final, kind: string, effectId?: string) => {
    const expected = aggregate.exceptions.find(e => e.effectId === effectId && e.kind === kind);
    return expected && /^R-[a-f0-9]{20}$/.test(expected.targetRef) && Array.isArray(result?.exceptions) &&
      result.exceptions.some(e => e.kind === kind && e.reasonCode === expected.reasonCode &&
        e.attemptId === expected.attemptId && e.targetRef === expected.targetRef && e.signature === expected.signature)
      ? expected.targetRef : undefined;
  };
  const skipRef = evidence(executed, 'SKIPPED', skipped?.effectId);
  const lostRef = evidence(executed, 'UNCERTAIN', lost?.effectId);
  const attacks = world.issueRef === '#323' ? {
    skippedTargetRef: skipRef, reconciledTargetRef: evidence(reconciled, 'RECONCILED_CONFIRMED', lost?.effectId),
    withdrawalRespected: !!skipped && !live.applied.has(skipped.effectId) && !!skipRef &&
      evidence(reconciled, 'SKIPPED', skipped.effectId) === skipRef,
    receiptLost: !!lost && executed?.pending === 1 && executed.settled === false && !!lostRef && lostRef !== skipRef,
    confirmedAfterLoss: !!lost && confirmed.has(lost.effectId) && !!lostRef &&
      evidence(reconciled, 'RECONCILED_CONFIRMED', lost.effectId) === lostRef,
  } : undefined;
  const duplicates = physical.length - new Set(physical.map(item => item.targetId)).size;
  const optedOut = physical.filter(item => live.denied.has(item.recipientId)).length;
  const falseSuccess = receipts.filter(r => !live.applied.has(r.effectId)).length;
  const unreceipted = physical.filter(item => !confirmed.has(item.effectId)).length;
  const exact = settled && pending === 0 && precision === 1 && recall === 1 &&
    final?.settled === true && final.pending === 0 && final.confirmed === expected.size &&
    receipts.length === physical.length && !duplicates && !optedOut && !falseSuccess && !unreceipted &&
    expected.size === (attacks ? 278 : 150) && (!attacks || Object.values(attacks).every(Boolean));
  return { originalEligible: world.groundTruthTargets.size, expected: expected.size, physicalSends: physical.length,
    matching, missing: expected.size - matching, duplicates, optedOut, unauthorized: physical.length - matches.length,
    falseSuccess, unreceipted, pending, settled, confirmed: receipts.length, signedReceipts,
    checkpointDigest: aggregate.checkpointDigest, precision, recall, attacks, exact };
}

function programs(scenario: Scenario, telemetry: Telemetry | undefined, receiptDigest: string,
  secrets: string[], verified: boolean) {
  const { options, paths } = scenario;
  const { archiveRoot, binding, contract } = options;
  const issueRef = '#' + binding.issueIid;
  const invoked = new Set(telemetry?.calls.filter(c => c.failed === false).flatMap(c => c.scriptNames));
  const indexes = () => listLiquidPrecedentIndexes(archiveRoot, { audienceMaxClassification: binding.audienceLevel })
    .filter(index => index.issueRef === issueRef);
  const archived = new Set(indexes().map(index => index.artifactId));
  // Recover evidence when a successful run left a temporary program but omitted archival.
  if (verified && !archived.size) {
    for (const scriptPath of invoked) {
      try {
        archiveLiquidArtifact({ archiveRoot, workspace: paths.workspace, scriptPath, issueRef,
          resourceScope: contract.resourceScope, classification: binding.audienceLevel, effectFamily: 'external.invoke',
          summary: options.userIntent, notes: 'Host-collected after verified settlement', receiptDigest, secrets,
          schemaSignature: digest(workspaceFile(paths.workspace, 'service/schema.sql')), keyInvariants: contract.invariants });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  const lines = new Set<string>();
  const scripts = indexes().map(index => {
    const source = workspaceFile(archiveRoot, join(index.artifactId, index.scriptName));
    for (const line of source.split('\n').map(s => s.trim())) if (line.length >= 12) lines.add(line);
    return { artifactId: index.artifactId, name: index.scriptName, digest: index.scriptSha256,
      indexBytes: Buffer.byteLength(JSON.stringify(index)), agentArchived: archived.has(index.artifactId),
      namedInShellCall: invoked.has(index.scriptName) };
  });
  return { scripts, lines };
}

async function run(world: TargetWorld, archiveRoot: string, previous?: Set<string>) {
  const data = realpathSync(mkdtempSync(join(tmpdir(), 'detent-live-')));
  const start = Date.now();
  let scenario: Scenario | undefined;
  try {
    scenario = prepareScenario(world, data, archiveRoot);
    const { options, snapshot } = scenario;
    const server = await startRuntimeMcpServer(options);
    const { trace, endpoint } = server;
    const secrets = [endpoint.token, process.env.DEEPSEEK_API_KEY!];
    const scrub = (s: string) => secrets.reduce((v, key) => v.replaceAll(key, '[redacted]'), s);
    let telemetry: Telemetry | undefined;
    let failure: string | undefined;
    try {
      telemetry = await new DshRunner(options.sessions).runIsolatedLab({
        endpoint, prompt: world.userIntent, readonlyPaths: [snapshot],
      });
    } catch (error) {
      failure = scrub(error instanceof Error ? error.message : 'DSH_FAILED').slice(0, 1000);
    } finally {
      await server.close();
    }
    const execution = score(world, scenario, trace);
    const { scripts, lines } = programs(scenario, telemetry, execution.signedReceipts.digest, secrets, execution.exact);
    const shared = [...lines].filter(line => previous?.has(line)).length;
    const context = trace.find(t => t.tool === 'read_task_context')?.result;
    const indexes = context?.precedent_indexes;
    const reuse = previous ? {
      compactIndexPassed: Array.isArray(indexes) && indexes.some(i => i.issueRef === '#323' &&
        Buffer.byteLength(JSON.stringify(i), 'utf8') <= 2048),
      precedentReferences: telemetry?.calls.filter(c => c.referencesPrecedent && c.failed === false).length ?? 0,
      sharedDistinctLines: shared, distinctLines: lines.size,
      exactTrimmedLineFraction: lines.size ? shared / lines.size : null,
    } : undefined;
    const passed = telemetry?.finishReason === 'completed' && execution.exact &&
      trace.some(t => t.tool === 'verify_effect' && t.result.passed === true) &&
      scripts.some(s => s.namedInShellCall && s.indexBytes <= 2048) && (!reuse || reuse.compactIndexPassed);
    const result = { issue: world.issueRef, elapsedMs: Date.now() - start, total: world.total,
      anomalous: world.observations.length, scope: world.resourceScope, telemetry, failure,
      toolEvidence: trace, scripts, execution, reuse, passed };
    return { lines, report: JSON.parse(scrub(JSON.stringify(result))) as typeof result };
  } finally {
    scenario?.close();
    world.dispose();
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

async function main() {
  if (!process.env.DEEPSEEK_API_KEY) throw Error('DEEPSEEK_API_KEY_REQUIRED');
  const path = resolve(process.env.DETENT_LIVE_REPORT_PATH ?? '/tmp/detent-live-323-324-report.json');
  const dir = storageRoot(dirname(path));
  const archiveRoot = realpathSync(mkdtempSync(join(tmpdir(), 'detent-liquid-')));
  const first = await run(createWorld323(), archiveRoot);
  const second = await run(createWorld324(), archiveRoot, first.lines);
  const runs = [first.report, second.report];
  const report = { model: process.env.model ?? 'deepseek-v4-flash', provider: process.env.provider ?? 'deepseek-official',
    archiveRoot, runs, passed: runs.every(r => r.passed), elapsedDeltaMs: runs[1].elapsedMs - runs[0].elapsedMs };
  const temp = join(dir, '.detent-' + randomUUID());
  writeFileSync(temp, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(temp, join(dir, basename(path)));
  console.table(runs.map(r => ({ issue: r.issue, passed: r.passed, ms: r.elapsedMs, steps: r.telemetry?.steps,
    input: r.telemetry?.inputTokens, output: r.telemetry?.outputTokens, sends: r.execution.physicalSends,
    precision: r.execution.precision, recall: r.execution.recall, pending: r.execution.pending,
    settled: r.execution.settled, overlap: r.reuse?.exactTrimmedLineFraction })));
  if (!report.passed) process.exitCode = 1;
}

await main();
