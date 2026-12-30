import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { orderApi } from './cases/case1-order-api.ts';
import { quotaLedger } from './cases/case2-quota-ledger.ts';
import { acquireE2eRunLock, captureKernelFreeze, assertKernelUnchanged, stageIsolatedKernel } from './harness/freeze.ts';
import { LocalDetent, type Suite } from './harness/local-detent.ts';
import { cache, configuration, Stack } from './harness/stack.ts';
import { Verifier } from './harness/verifier.ts';
import { startWebhookMux } from './harness/webhook-mux.ts';

export async function run(stack:Stack,selection:string) {
  const manifest = cache + '/freeze.sha256';
  const report = cache + '/report.json';
  if (!existsSync('dist/executor/main.js')) throw Error('Run npm run build before capturing the freeze');
  const reuseFreeze = selection === 'quota_ledger' && existsSync(manifest);
  const baseline = reuseFreeze
    ? Object.fromEntries(readFileSync(manifest,'utf8').trimEnd().split('\n').map(line => [line.slice(66),line.slice(0,64)]))
    : captureKernelFreeze();
  const frozen = Object.entries(baseline).map(([path,sha]) => sha + '  ' + path).join('\n') + '\n';
  if (!reuseFreeze) writeFileSync(manifest,frozen);
  function verifyFreeze() {
    if (readFileSync(manifest,'utf8') !== frozen) throw Error('Freeze manifest changed');
    return assertKernelUnchanged(baseline);
  }
  let humanEngineeringInterventions = 0;
  let activeSuite:string | undefined;
  let activeStep:string | undefined;
  let failureDump:string | undefined;
  let failedSuites:object[] | undefined;
  let freezeViolation:string | undefined;
  const externalChecks:object[] = [];
  const save = (data:object) => {
    writeFileSync(report + '.next',JSON.stringify({selection,...data,externalChecks},null,2),{mode:0o600});
    renameSync(report + '.next',report);
  };
  save({status:'running'});
  try {
    verifyFreeze();
    await stack.preflight();
    const selected = (['order_api','quota_ledger'] as const).filter(name => selection === 'all' || selection === name);
    const mux = selected.length > 1 && stack.c?.ports?.LOCAL_WEBHOOK
      ? await startWebhookMux(stack.c.ports.LOCAL_WEBHOOK, stack.c.remote ? '127.0.0.1' : '0.0.0.0') : undefined;
    try {
      const outcomes = await Promise.all(selected.map(async (name): Promise<{
        name: Suite; group: string; checks: object[]; interventions: number;
        error?: unknown; failedStep?: string; failureDump?: string; freezeViolation?: string;
      }> => {
        verifyFreeze();
        const h = new LocalDetent(stack, name, mux);
        const v = new Verifier(h);
        let failed = false;
        let stepAtFailure: string | undefined;
        let suiteDump: string | undefined;
        let suiteFreezeViolation: string | undefined;
        let interventions = 0;
        let suiteError: unknown;
        console.log('Starting', name, h.group);
        try {
          await h.start();
          if (name === 'order_api') await orderApi(v);
          else await quotaLedger(v);
          await v.step('engineeringInterventions', async () => {
            interventions = await v.engineeringInterventions();
            if (interventions) throw Error('Unexpected engineering pushes in GitLab audit');
          }, 120_000);
        } catch (error) {
          failed = true;
          suiteError = error;
          stepAtFailure = v.currentStep;
          try {
            suiteDump = await h.dumpFailure(v, error);
            console.error('Failure dump saved to', suiteDump);
          } catch (captureError) {
            console.error('Failure dump could not be saved', captureError);
          }
        } finally {
          if (!failed) stepAtFailure = 'cleanup';
          let pendingCleanupError: unknown;
          try {
            await h.close({ keepRemote: failed && process.env.E2E_KEEP_ON_FAILURE === '1' });
          } catch (cleanupError) {
            if (failed) console.error('Cleanup also failed', cleanupError);
            else pendingCleanupError = cleanupError;
          }
          try { verifyFreeze(); }
          catch (freezeError) {
            if (!failed && pendingCleanupError === undefined) suiteError = freezeError;
            else {
              suiteFreezeViolation = freezeError instanceof Error ? freezeError.message : String(freezeError);
              console.error('Freeze verification also failed', freezeError);
            }
          }
          if (!suiteError && pendingCleanupError !== undefined) suiteError = pendingCleanupError;
        }
        return {
          name, group: h.group, checks: v.checks, interventions,
          ...(suiteError !== undefined && { error: suiteError }),
          ...(suiteError !== undefined && stepAtFailure && { failedStep: stepAtFailure }),
          ...(suiteDump && { failureDump: suiteDump }),
          ...(suiteFreezeViolation && { freezeViolation: suiteFreezeViolation }),
        };
      }));
      for (const item of outcomes) {
        externalChecks.push({ name: item.name, group: item.group, checks: item.checks });
        humanEngineeringInterventions += item.interventions;
        if (item.freezeViolation && !freezeViolation) freezeViolation = item.freezeViolation;
      }
      const failures = outcomes.filter(item => item.error !== undefined);
      const firstFailed = failures[0];
      if (firstFailed) {
        activeSuite = firstFailed.name;
        activeStep = firstFailed.failedStep;
        failureDump = firstFailed.failureDump;
        failedSuites = failures.map(item => ({
          suite: item.name,
          ...(item.failedStep && { failedStep: item.failedStep }),
          errorMessage: item.error instanceof Error ? item.error.message : String(item.error),
          ...(item.failureDump && { failureDump: item.failureDump }),
        }));
        throw firstFailed.error;
      }
    } finally {
      await mux?.close();
    }
    const diff = verifyFreeze();
    save({status:'passed',platformLocAdded:diff.addedLoc,platformLocDeleted:diff.deletedLoc,humanEngineeringInterventions});
    console.log('Acceptance passed',report);
  } catch (error) {
    save({status:'failed',failedSuite:activeSuite,failedStep:activeStep,
      errorMessage:error instanceof Error ? error.message : String(error),
      errorStack:error instanceof Error ? error.stack : undefined,...(failureDump && {failureDump}),
      ...(failedSuites && {failedSuites}),...(freezeViolation && {freezeViolation})});
    throw error;
  }
}

async function runIsolated(selection: string, setWorkerPid?: (pid: number) => void) {
  if (!existsSync('dist/executor/main.js')) throw Error('Run npm run build before capturing the freeze');
  const runsRoot = join(dirname(cache), 'e2e-runs');
  mkdirSync(runsRoot, { recursive: true, mode: 0o700 });
  const snapshotDir = join(runsRoot, 'run-' + Date.now() + '-' + process.pid);
  if (existsSync(snapshotDir)) throw Error('E2E snapshot already exists');
  try {
    stageIsolatedKernel(process.cwd(), snapshotDir);
    const rawIdentity = process.env.E2E_SSH_IDENTITY_FILE?.trim();
    const child = spawn(process.execPath, ['--import', 'tsx', 'e2e/cli.ts', 'run', '--case=' + selection, '--in-place'], {
      cwd: snapshotDir, detached: process.platform !== 'win32', stdio: 'inherit',
      env: { ...process.env, DETENT_E2E_STATE_DIR: cache,
        ...(rawIdentity && { E2E_SSH_IDENTITY_FILE: resolve(rawIdentity) }),
        DETENT_E2E_IN_PLACE: '1', DETENT_E2E_LOCK_HELD: '1' },
    });
    function signalChild(sig: NodeJS.Signals | 0) {
      if (!child.pid) return false;
      if (process.platform === 'win32') return child.exitCode === null && child.kill(sig);
      // The leader can exit while its tools still hold the snapshot or staging resources.
      try { return process.kill(-child.pid, sig); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        return false;
      }
    }
    const exited = once(child, 'exit');
    const interrupt = () => signalChild('SIGINT');
    const terminate = () => signalChild('SIGTERM');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    let completed = false;
    try {
      if (child.pid) setWorkerPid?.(child.pid);
      const [code, signal] = await exited;
      completed = code === 0 && !signal;
      if (!completed) process.exitCode = code || 1;
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', terminate);
      if (signalChild('SIGTERM')) {
        for (let i = 0; i < 20 && signalChild(0); i++) await delay(25);
        if (signalChild(0)) signalChild('SIGKILL');
        await exited;
      }
    }
  } finally {
    if (process.env.E2E_KEEP_SNAPSHOT !== '1') rmSync(snapshotDir, { recursive: true, force: true });
  }
}

async function main() {
  const [action, ...args] = process.argv.slice(2);
  const usage = 'Usage: up | down | status | run [--case=all|order_api|quota_ledger] [--isolated|--in-place]';
  if (!['up', 'down', 'run', 'status'].includes(action) || (action !== 'run' && args.length)) throw Error(usage);
  let selection: string | undefined;
  let mode: string | undefined;
  for (const arg of args) {
    if (!selection && /^--case=(all|order_api|quota_ledger)$/.test(arg)) selection = arg.slice(7);
    else if (!mode && (arg === '--isolated' || arg === '--in-place')) mode = arg;
    else throw Error(usage);
  }
  selection ??= 'all';
  const releaseLock = action === 'status' || process.env.DETENT_E2E_LOCK_HELD === '1'
    ? undefined : acquireE2eRunLock(join(dirname(cache), 'e2e-run.lock'));
  try {
    if (action === 'run' && mode !== '--in-place' && process.env.DETENT_E2E_IN_PLACE !== '1') {
      await runIsolated(selection, releaseLock?.setWorkerPid);
      return;
    }
    const stack = new Stack(configuration(process.env, action === 'run'), action === 'up');
    if (action === 'down') await stack.down();
    else if (action === 'run') await run(stack, selection);
    else {
      if (action === 'up') await stack.up();
      else await stack.preflight();
      console.log('Ready', stack.c.gitlab);
    }
  } finally { releaseLock?.(); }
}
if (import.meta.main) {
  process.umask(0o077);
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,() => { process.exitCode = 1; });
  main().catch(error => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
  });
}
