import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { Colleague } from '../colleague.ts';
import { configuration, createGovernanceRepoAccessCheck, createKeyringRepoResolver, openChannelHub, remoteGateway, setting } from '../config.ts';
import { settleProposalAndContinue } from '../engine.ts';
import { checkLiveWatch } from '../gitlab/automation.ts';
import { cli } from './index.ts';
import { createRoleMysqlClient } from '../../storage/src/index.ts';
import { RelayStore } from '../../executor/relay/store.ts';
import { ReconcileQueue, SessionWriterLeaseStore } from '../../executor/relay/control-plane.ts';

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    speaker: { type: 'string' }, domain: { type: 'string' }, audience: { type: 'string' }, repo: { type: 'string' },
  } });
  const gateway = remoteGateway();
  const control = gateway && createRoleMysqlClient('control');
  const config = configuration();
  const hub = await openChannelHub(gateway);
  const trusted = control && { cardKey: setting('BOT_TURN_KEY'), relay: new RelayStore(control),
    reconcileQueue: new ReconcileQueue(control), secrets: [config.apiKey, setting('DETENT_EXECUTOR_TOKEN'), setting('BOT_TURN_KEY')] };
  const brain = new Colleague(config, gateway, trusted?.relay, watch => checkLiveWatch(watch, { gateway }), {
    review: { enabled: true, maxRejections: 2, timeoutMs: 180_000, maxModelRequests: 64 },
    onDispatchReceipt: trusted && ((p, r) => settleProposalAndContinue(p, r, trusted)),
    currentHub: hub.currentHub, resolveProjectConfig: hub.resolveProjectConfig,
    resolveRepoRemote: createKeyringRepoResolver(), canAccessRepo: createGovernanceRepoAccessCheck(hub.currentGovernance),
    sessionLeases: control && new SessionWriterLeaseStore(control),
  });
  const ask = cli(brain, values, trusted);
  try {
    await ask.resume();
    if (positionals.length) { console.log(await ask(positionals.join(' '))); await ask.resume(); }
    else {
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      try {
        terminal.prompt();
        for await (const line of terminal) {
          if (line.trim()) { console.log(await ask(line, true)); await ask.resume(); }
          terminal.prompt();
        }
      } finally { terminal.close(); }
    }
  } finally { await Promise.all([ask.close(), brain.close(), hub.close()]); await control?.close(); }
}
main().catch(() => {
  console.error('未能完成这轮对话。请检查本机隔离、模型入口和只读配置。');
  process.exitCode = 1;
});
