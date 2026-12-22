import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface IsolationSpec {
  zone2?: boolean;
  workspace: string;
  sessionHome: string;
  memory?: { root: string; history: string; origin: string };
  tmpDir: string;
  readonlyPaths: string[];
  patches: string[];
  instructions: string;
  skillsDir?: string;
  hubDir?: string;
  gatewaySocket?: string;
  detentCliPath?: string;
  caCerts?: string[];
  /** Optional validated per-project toolchain image used by Linux rootless container execution. */
  labImage?: string;
  labResources?: { cpus: number; memoryMb: number; pidsLimit: number };
  /** Optional host Unix domain socket relayed read-only as a single fixed destination for internal package mirrors. */
  artifactProxySocket?: string;
  allowedEndpoints?: readonly { host: string; port: number }[];
}

export interface IsolationLaunch {
  dshBin: string;
  extraPatches: string[];
  envOverrides?: NodeJS.ProcessEnv;
  syncContext?: (content: string) => Promise<void>;
  syncHistory?: (beforePublish: () => Promise<void>) => Promise<void>;
  describe(): string;
  cleanup(): void;
}

export interface IsolationDriver {
  readonly platform: 'darwin' | 'linux';
  prepareLaunch(spec: IsolationSpec): IsolationLaunch | Promise<IsolationLaunch>;
}

export const labEnvironment = ['HOME', 'TMPDIR', 'LANG', 'DSH_HOME', 'DSH_TELEMETRY_DISABLED',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'DETENT_MODEL_PROXY_URL', 'DETENT_MODEL_SESSION_TOKEN',
  'DETENT_MODEL_PROVIDER', 'DETENT_MODEL_NAME',
  'DETENT_GATEWAY_URL', 'DETENT_GATEWAY_TOKEN', 'DETENT_CONTEXT_FILE', 'DETENT_SKILLS_DIR',
  'DETENT_HISTORY_DIR', 'DETENT_SHARED_EXPERIENCE_DIR', 'DETENT_EXPERIENCE_ALLOWED_SCOPES',
  'DETENT_ROOM_STORAGE', 'DETENT_ROOM_SKILLS'];

export function endpoints(spec: IsolationSpec) {
  return (spec.allowedEndpoints ?? []).map(({ host, port }) => {
    if (!['localhost', '127.0.0.1', '::1'].includes(host) || !Number.isInteger(port) || port < 1 || port > 65535)
      throw Error('INVALID_LAB_ENDPOINT');
    return { host, port };
  });
}

export function readOnlyInputs(spec: IsolationSpec) {
  return [...spec.readonlyPaths, ...spec.patches, spec.instructions,
    ...spec.memory ? [spec.memory.origin] : [], ...spec.skillsDir ? [spec.skillsDir] : [], ...spec.caCerts ?? []];
}

// The SDK executes dshBin with Node. Never launch a wrapper from a worker-writable directory.
export function launcher(label: string, shellPlugin: string,
  command: (patch: string, dir: string) => string[], dispose?: () => void, binDir?: string): IsolationLaunch {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'detent-launch-')));
  const cleanup = () => {
    dispose?.();
    rmSync(dir, { recursive: true, force: true });
  };
  try {
    const patch = join(dir, 'confined-shell.patch.yml');
    const shell = join(dir, 'scrubbed-shell.mjs');
    writeFileSync(shell, [
      'import { LocalBashExecutor } from ' + JSON.stringify(shellPlugin) + ';',
      'const keys = ["DETENT_MODEL_SESSION_TOKEN", "DETENT_MODEL_PROXY_URL"];',
      'const gateway = Object.fromEntries(["DETENT_GATEWAY_URL", "DETENT_GATEWAY_TOKEN"]',
      '  .filter(key => process.env[key]).map(key => [key, process.env[key]]));',
      'const clean = env => Object.fromEntries(Object.entries(env ?? {}).filter(([key]) => !keys.includes(key)));',
      'export default class ScrubbedShell extends LocalBashExecutor {',
      '  execute(spec) {',
      '    return this.executeArgv({ ...spec, env: clean(spec.env), dshEnv: { ...clean(spec.dshEnv), ...gateway } },',
      '      ["/usr/bin/env", ...keys.flatMap(key => ["-u", key]), "bash", "-c", spec.command]);',
      '  }',
      '}',
    ].join('\n'), { mode: 0o400 });
    writeFileSync(patch, [
      '- id: bash-sandbox', '  disabled: true', '- insert:', '    - id: lab-bash',
      '      name: ' + JSON.stringify(shell),
      '      config:', '        timeoutMs: 30000', '        maxTimeoutMs: 600000',
    ].join('\n'), { mode: 0o400 });
    const dshBin = join(dir, 'launch.mjs');
    const cmd = command(patch, dir);
    const path = label === 'macos-seatbelt'
      ? '/opt/homebrew/bin:/usr/local/bin:/Library/Developer/CommandLineTools/usr/bin:/usr/bin:/bin:/usr/sbin:/sbin'
      : '/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin';
    writeFileSync(dshBin, 'const argv = ' + JSON.stringify(cmd) + ';\n' +
      'const allowed = new Set(' + JSON.stringify(labEnvironment) + ');\n' +
      'const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => allowed.has(k)));\n' +
      'env.PATH = ' + JSON.stringify(binDir ? binDir + ':' + path : path) + ';\n' +
      'process.execve(argv[0], [...argv, ...process.argv.slice(2)], env);\n', { mode: 0o400 });
    return { dshBin, extraPatches: [patch], describe: () => label, cleanup };
  } catch (error) {
    cleanup();
    throw error;
  }
}
