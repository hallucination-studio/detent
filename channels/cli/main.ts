import { parseArgs } from 'node:util';
import { Colleague } from '../colleague.ts';
import { configuration, createGovernanceRepoAccessCheck, createKeyringRepoResolver, openChannelHub, remoteGateway, setting } from '../config.ts';
import { cli, openTerminal, terminalQuestions } from './index.ts';
async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    speaker: { type: 'string' }, domain: { type: 'string' }, audience: { type: 'string' }, repo: { type: 'string' },
  } });
  const gateway = remoteGateway();

  const config = configuration();
  const hub = await openChannelHub(gateway);
  const cardKey = gateway ? setting('BOT_TURN_KEY') : '';
  const secrets = [config.apiKey, process.env.DETENT_EXECUTOR_TOKEN ?? '', cardKey];
  let session = process.stdin.isTTY && process.stdout.isTTY
    ? openTerminal(process.stdin, process.stdout) : undefined;
  if (session) config.onUserQuestion = terminalQuestions(session.terminal, secrets);
  const brain = new Colleague({ ...config, resolveRepoRemote: createKeyringRepoResolver(),
    canAccessRepo: createGovernanceRepoAccessCheck(hub.currentGovernance) }, gateway, hub.currentHub);
  const ask = cli(brain, values, cardKey, secrets);
  try {
    
    if (positionals.length) { console.log(await ask(positionals.join(' ')));  }
    else {
      session ??= openTerminal(process.stdin, process.stdout);
      const { terminal, lines } = session;
      terminal.prompt();
      for await (const line of lines) {
        if (line.trim()) { console.log(await ask(line, true));  }
        terminal.prompt();
      }
    }
  } finally {
    session?.terminal.close();
    await Promise.all([brain.close(), hub.close()]);

  }
}
main().catch(() => {
  console.error('未能完成这轮对话。请检查本机隔离、模型入口和只读配置。');
  process.exitCode = 1;
});
