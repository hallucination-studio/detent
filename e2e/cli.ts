import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { orderApi } from './cases/case1-order-api.ts';
import { quotaLedger } from './cases/case2-quota-ledger.ts';
import { captureKernelFreeze, assertKernelUnchanged } from './harness/freeze.ts';
import { LocalDetent, type Suite } from './harness/local-detent.ts';
import { cache, configuration, Stack } from './harness/stack.ts';
import { Verifier } from './harness/verifier.ts';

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
  const externalChecks:object[] = [];
  const save = (data:object) => {
    writeFileSync(report + '.next',JSON.stringify({selection,...data,externalChecks},null,2),{mode:0o600});
    renameSync(report + '.next',report);
  };
  save({status:'running'});
  try {
    verifyFreeze();
    await stack.preflight();
    const suites:Suite[] = ['order_api','quota_ledger'];
    for (const name of suites) {
      if (selection !== 'all' && selection !== name) continue;
      verifyFreeze();
      const h = new LocalDetent(stack,name);
      const v = new Verifier(h);
      let failed = false;
      activeSuite = name;
      console.log('Starting',name,h.group);
      try {
        await h.start();
        if (name === 'order_api') await orderApi(v);
        else await quotaLedger(v);
        await v.step('engineeringInterventions',async () => {
          humanEngineeringInterventions += await v.engineeringInterventions();
          if (humanEngineeringInterventions) throw Error('Unexpected engineering pushes in GitLab audit');
        },120_000);
      } catch (error) {
        failed = true;
        activeStep = v.currentStep;
        try {
          failureDump = await h.dumpFailure(v,error);
          console.error('Failure dump saved to',failureDump);
        } catch (captureError) {
          console.error('Failure dump could not be saved',captureError);
        }
        throw error;
      } finally {
        externalChecks.push({name,group:h.group,checks:v.checks});
        if (!failed) activeStep = 'cleanup';
        try {
          await h.close({keepRemote:failed && process.env.E2E_KEEP_ON_FAILURE === '1'});
        } catch (cleanupError) {
          if (!failed) throw cleanupError;
          console.error('Cleanup also failed',cleanupError);
        } finally { verifyFreeze(); }
      }
      activeSuite = activeStep = undefined;
    }
    const diff = verifyFreeze();
    save({status:'passed',platformLocAdded:diff.addedLoc,platformLocDeleted:diff.deletedLoc,humanEngineeringInterventions});
    console.log('Acceptance passed',report);
  } catch (error) {
    save({status:'failed',failedSuite:activeSuite,failedStep:activeStep,
      errorMessage:error instanceof Error ? error.message : String(error),
      errorStack:error instanceof Error ? error.stack : undefined,...(failureDump && {failureDump})});
    throw error;
  }
}
async function main() {
  const [action,arg,...extra] = process.argv.slice(2);
  if (extra.length || !['up','down','run','status'].includes(action) ||
    action === 'run' && arg && !/^--case=(all|order_api|quota_ledger)$/.test(arg))
    throw Error('Usage: up | down | status | run [--case=all|order_api|quota_ledger]');
  const stack = new Stack(configuration(process.env,action === 'run'),action === 'up');
  if (action === 'down') return stack.down();
  if (action === 'run') return run(stack,arg?.slice(7) || 'all');
  if (action === 'up') await stack.up();
  else await stack.preflight();
  console.log('Ready',stack.c.gitlab);
}
if (import.meta.main) {
  process.umask(0o077);
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,() => { process.exitCode = 1; });
  main().catch(error => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
  });
}
