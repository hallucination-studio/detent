import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface IsolationSpec {
  workspace: string;
  sessionHome: string;
  tmpDir: string;
  readonlyPaths: string[];
  patches: string[];
  instructions: string;
  skillsDir?: string;
  caCerts?: string[];
}

export interface IsolationLaunch {
  dshBin: string;
  extraPatches: string[];
  envOverrides?: NodeJS.ProcessEnv;
  describe(): string;
  cleanup(): void;
}

export interface IsolationDriver {
  readonly platform: 'darwin' | 'linux';
  prepareLaunch(spec: IsolationSpec): IsolationLaunch;
}

export function readOnlyInputs(spec: IsolationSpec) {
  return [...spec.readonlyPaths, ...spec.patches, spec.instructions,
    ...spec.skillsDir ? [spec.skillsDir] : [], ...spec.caCerts ?? []];
}

// The SDK executes dshBin with Node. Never launch a wrapper from a worker-writable directory.
export function launcher(label: string, shellPlugin: string,
  command: (patch: string) => string[]): IsolationLaunch {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'detent-launch-')));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    const patch = join(dir, 'confined-shell.patch.yml');
    writeFileSync(patch, [
      '- id: bash-sandbox', '  disabled: true', '- insert:', '    - id: lab-bash',
      '      name: ' + JSON.stringify(shellPlugin),
      '      config:', '        timeoutMs: 30000', '        maxTimeoutMs: 600000',
    ].join('\n'), { mode: 0o400 });
    const dshBin = join(dir, 'launch.mjs');
    const cmd = command(patch);
    writeFileSync(dshBin, 'const argv = ' + JSON.stringify(cmd) + ';\n' +
      'process.execve(argv[0], [...argv, ...process.argv.slice(2)], process.env);\n', { mode: 0o400 });
    return { dshBin, extraPatches: [patch], describe: () => label, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
