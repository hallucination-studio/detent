import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { closeProcessWorkerBroker } from '../../runtime/src/index.ts';
import { Colleague } from '../colleague.ts';
import { configuration } from '../config.ts';
import { cli, localAuthority } from './index.ts';
import { execution } from '../executor.ts';

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    speaker: { type: 'string' }, domain: { type: 'string' }, audience: { type: 'string' }, repo: { type: 'string' },
  } });
  const trusted = execution(localAuthority);
  values.repo ??= process.env.DETENT_GIT_REPO;
  const brain = new Colleague(configuration(values.repo), trusted?.executor);
  try {
    const ask = cli(brain, values, trusted);
    if (positionals.length) console.log(await ask(positionals.join(' ')));
    else {
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      try {
        terminal.prompt();
        for await (const line of terminal) {
          if (line.trim()) console.log(await ask(line, true));
          terminal.prompt();
        }
      } finally { terminal.close(); }
    }
  } finally { await Promise.all([brain.close(), closeProcessWorkerBroker(), trusted?.close()]); }
}
main().catch(() => {
  console.error('未能完成这轮对话。请检查本机隔离、模型入口和只读配置。');
  process.exitCode = 1;
});
