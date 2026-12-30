import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { labPath, safeNetworkProxies } from '../runtime/colleague.js';
import type { sandboxRunner } from './bwrap.js';

export interface IsolationSpec {
  zone2?: boolean;
  workspace: string;
  sessionHome: string;
  memory?: { history: string; origin: string };
  tmpDir: string;
  readonlyPaths: string[];
  patches: string[];
  instructions: string;
  skillsDir?: string;
  hubDir?: string;
  gatewaySocket?: string;
  detentCliPath?: string;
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
  prepareLaunch(spec: IsolationSpec): IsolationLaunch | Promise<IsolationLaunch>;
}

export function readOnlyInputs(spec: IsolationSpec) {
  return [...spec.readonlyPaths, ...spec.patches, spec.instructions,
    ...spec.memory ? [spec.memory.origin, spec.memory.history] : [], ...spec.skillsDir ? [spec.skillsDir] : [], ...spec.caCerts ?? []];
}

// Stage the shell adapter alongside the Lab inputs, outside the writable workspace.
export function launcher(label: string, shellPlugin: string, dshBin: string, base: string,
  binDir?: string, runner?: ReturnType<typeof sandboxRunner>, containerSandbox = false): IsolationLaunch {
  const dir = realpathSync(mkdtempSync(join(base, 'detent-shell-')));
  const cleanup = () => {
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const patch = join(dir, 'confined-shell.patch.yml');
    const shell = join(dir, 'scrubbed-shell.mjs');
    writeFileSync(shell, [
      'import SandboxBashExecutor from ' + JSON.stringify(shellPlugin) + ';',
      'const keys = ["DETENT_MODEL_SESSION_TOKEN", "DETENT_MODEL_PROXY_URL", "DETENT_MODEL_NAME", "DETENT_MODEL_PROVIDER",',
      '  "DSH_HOME", "DETENT_HISTORY_DIR", "DETENT_ROOM_STORAGE"];',
      'const gateway = Object.fromEntries(["DETENT_GATEWAY_URL", "DETENT_GATEWAY_TOKEN"]',
      '  .filter(key => process.env[key]).map(key => [key, process.env[key]]));',
      'const clean = env => Object.fromEntries(Object.entries(env ?? {}).filter(([key]) => !keys.includes(key) && !key.startsWith("DETENT_MODEL_")));',
      'const argv = command => ["/usr/bin/env", ...keys.flatMap(key => ["-u", key]), "bash", "-c", command];',
      'export default class ScrubbedShell extends SandboxBashExecutor {',
      '  confine(command, policy, signal) {',
      '    return this.ctx.sandbox.confine(argv(command), policy, signal);',
      '  }',
      '  execute(spec) {',
      '    const next = { ...spec, env: clean(spec.env), dshEnv: { ...clean(spec.dshEnv), ...gateway } };',
      '    if (spec.sandboxPolicy?.mode === "danger-full-access") return this.executeArgv(next, argv(spec.command));',
      '    return super.execute(next);',
      '  }',
      '}',
    ].join('\n'), { mode: 0o400 });
    writeFileSync(patch, [
      ...containerSandbox ? ['- id: sandbox-policy', '  config:', '    mode: danger-full-access'] : [],
      ...runner ? ['- id: sandbox', '  config: ' + JSON.stringify(runner)] : [],
      '- id: bash-sandbox', '  disabled: true', '- insert:', '    - id: lab-bash',
      '      name: ' + JSON.stringify(shell),
      '      config:', '        timeoutMs: 30000', '        maxTimeoutMs: 600000',
    ].join('\n'), { mode: 0o400 });
    const envOverrides = { ...safeNetworkProxies(process.env), PATH: labPath(binDir) };
    return { dshBin, extraPatches: [patch], envOverrides, describe: () => label, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
