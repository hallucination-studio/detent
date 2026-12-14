import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { launcher, readOnlyInputs, type IsolationDriver, type IsolationSpec } from './types.js';

// Resolve the CLI and its local shell from the installed SDK's own dependency tree.
const sdk = createRequire(import.meta.url).resolve('@deepseek-ai/dsh-sdk-client/package.json');
const fromSdk = createRequire(sdk);
const paths = (items: string[]) => items.map(p => '(subpath ' + JSON.stringify(p) + ')').join(' ');

export class MacosSeatbeltIsolationDriver implements IsolationDriver {
  readonly platform = 'darwin';
  prepareLaunch(spec: IsolationSpec) {
    if (process.platform !== this.platform) throw Error('MACOS_SANDBOX_REQUIRED');
    const manifest = fromSdk.resolve('@deepseek-ai/dsh/package.json');
    const cli = fromSdk(manifest);
    if (cli.version !== fromSdk(sdk).version) throw Error('DSH_VERSION_MISMATCH');
    const bin = join(dirname(manifest), cli.bin.dsh);
    const repo = join(dirname(sdk), '../../..');
    const writable = [spec.workspace, spec.sessionHome, spec.tmpDir].map(p => realpathSync(p));
    if (writable.includes('/')) throw Error('UNSAFE_MOUNT');
    writable.push('/dev/null');
    const inputs = readOnlyInputs(spec).map(p => realpathSync(p));
    const shell = createRequire(manifest).resolve('@deepseek-ai/dsh-bash-local');
    return launcher('macos-seatbelt', shell, patch => {
      const readable = [...writable, '/dev', '/bin', '/usr', '/System', '/Library', '/opt/homebrew',
        '/private/etc', '/private/var/db/timezone', '/private/var/db/dyld', '/private/preboot',
        join(repo, 'node_modules'), join(repo, 'package.json'), ...inputs, patch];
      const policy = [
        '(version 1)', '(allow default)', '(deny file-read-data file-write*)',
        '(allow file-read-data (literal "/") ' + paths(readable) + ')',
        '(allow file-write* ' + paths(writable) + ')',
        '(deny file-write* ' + paths([...inputs, join(spec.workspace, 'AGENTS.md')]) + ')',
        '(deny process-info* (target others))',
      ].join('\n');
      return ['/usr/bin/sandbox-exec', '-p', policy, '--', process.execPath, bin];
    });
  }
}
