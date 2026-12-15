import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { launcher, readOnlyInputs, type IsolationDriver, type IsolationSpec } from './types.js';

export interface MicroVMDriverConfig {
  runtime: 'firecracker' | 'kata';
  image: string;
  vcpus: number;
  memoryMiB: number;
}

export interface LinuxContainerConfig {
  dockerBin?: string;
  image?: string;
  // An operator-provisioned internal network with only the MCP and inference proxies.
  proxyNetwork?: string;
}

function mount(path: string, readonly: boolean) {
  const invalid = (p: string) => !isAbsolute(p) || normalize(p) === '/' || /[,"\r\n\0]/.test(p) ||
    p.split('/').some(part => part === '..' || part === '.git');
  if (invalid(path)) throw Error('UNSAFE_MOUNT');
  const source = realpathSync(path);
  if (invalid(source) || source !== path) throw Error('UNSAFE_MOUNT');
  return ['--mount', 'type=bind,src=' + source + ',dst=' + path + ',bind-recursive=disabled' +
    (readonly ? ',readonly' : '')];
}

export function buildLinuxContainerArgs(spec: IsolationSpec, config: LinuxContainerConfig = {}) {
  const { image = 'detent-dsh:0.2.3-alpha.4', proxyNetwork } = config;
  if (!/^[\w][\w./:@-]*$/.test(image) || (proxyNetwork !== undefined &&
      (!/^[\w][\w.-]*$/.test(proxyNetwork) || ['host', 'bridge', 'default'].includes(proxyNetwork))))
    throw Error('UNSAFE_CONTAINER_CONFIG');
  const writable = [spec.workspace, spec.sessionHome, spec.tmpDir];
  const env = ['HOME', 'TMPDIR', 'LANG', 'DSH_HOME', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
    'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'model', 'BOT_SKILLS_DIR', 'BOT_REASONING_EFFORT',
    'BOT_MAX_TOKENS', 'BOT_THINKING_FORMAT', 'BOT_THINKING_BUDGET_FIELD', 'BOT_MAX_TOKENS_FIELD',
    'BOT_MODEL_COMPAT', 'BOT_MCP_URL', 'BOT_TURN_TOKEN'];
  // Rootless Docker maps container 0:0 to the unprivileged host launcher UID/GID with zero capabilities,
  // preserving strict 0700 host bind-mount ownership for workspace, sessionHome and cleanup.
  return ['run', '--rm', '-i', '--pull=never', '--read-only', '--user', '0:0', '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true', '--pids-limit=256', '--memory=2g', '--cpus=2',
    '--network=' + (proxyNetwork ?? 'none'), '--workdir', spec.workspace,
    ...writable.flatMap(path => mount(path, false)),
    ...[...new Set(readOnlyInputs(spec))].flatMap(path => mount(path, true)),
    ...env.flatMap(key => ['--env', key]), '--entrypoint', 'dsh', image];
}

export class LinuxContainerIsolationDriver implements IsolationDriver {
  readonly platform = 'linux';
  constructor(private readonly config: LinuxContainerConfig = {}) {}

  prepareLaunch(spec: IsolationSpec) {
    if (process.platform !== this.platform) throw Error('LINUX_CONTAINER_REQUIRED');
    const bin = this.config.dockerBin ?? '/usr/bin/docker';
    const socket = 'unix:///run/user/' + process.getuid!() + '/docker.sock';
    const inspect = (...args: string[]) => execFileSync(bin, ['--host', socket, ...args],
      { encoding: 'utf8', timeout: 5000 }).trim();
    if (!inspect('info', '--format', '{{json .SecurityOptions}}').includes('name=rootless'))
      throw Error('ROOTLESS_DOCKER_REQUIRED');
    const network = this.config.proxyNetwork;
    if (network && inspect('network', 'inspect', '--format', '{{.Internal}}', network) !== 'true')
      throw Error('PROXY_NETWORK_REQUIRED');
    return launcher('linux-container', '@deepseek-ai/dsh-bash-local', patch =>
      [bin, '--host', socket, ...buildLinuxContainerArgs({ ...spec, patches: [...spec.patches, patch] }, this.config)]);
  }
}
