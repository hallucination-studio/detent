import { execFileSync } from 'node:child_process';
import { realpathSync, writeFileSync } from 'node:fs';
import { createServer, connect, type Server } from 'node:net';
import { join, isAbsolute, normalize } from 'node:path';
import { endpoints, labEnvironment, launcher, readOnlyInputs, type IsolationDriver, type IsolationSpec } from './types.js';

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
  const writable = [spec.workspace, spec.sessionHome, spec.tmpDir, ...spec.memory ? [spec.memory.history] : []];
  if (endpoints(spec).length && proxyNetwork) throw Error('LAB_REQUIRES_NETWORK_NONE');
  // Rootless Docker maps container 0:0 to the unprivileged host launcher UID/GID with zero capabilities,
  // preserving strict 0700 host bind-mount ownership for workspace, sessionHome and cleanup.
  return ['run', '--rm', '-i', '--pull=never', '--read-only', '--user', '0:0', '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true', '--pids-limit=256', '--memory=2g', '--cpus=2',
    '--network=' + (proxyNetwork ?? 'none'), '--workdir', spec.workspace,
    ...writable.flatMap(path => mount(path, false)),
    ...[...new Set(readOnlyInputs(spec))].flatMap(path => mount(path, true)),
    ...labEnvironment.flatMap(key => ['--env', key]), '--entrypoint', 'dsh', image];
}

export class LinuxContainerIsolationDriver implements IsolationDriver {
  readonly platform = 'linux';
  constructor(private readonly config: LinuxContainerConfig = {}) {}

  prepareLaunch(spec: IsolationSpec) {
    if (process.platform !== this.platform) throw Error('LINUX_CONTAINER_REQUIRED');
    const bin = this.config.dockerBin ?? '/usr/bin/docker';
    const socket = 'unix:///run/user/' + process.getuid!() + '/docker.sock';
    const inspect = (...args: string[]) => execFileSync(bin, ['--host', socket, ...args],
      { env: { PATH: '/usr/bin:/bin', HOME: spec.sessionHome }, encoding: 'utf8', timeout: 5000 }).trim();
    if (!inspect('info', '--format', '{{json .SecurityOptions}}').includes('name=rootless'))
      throw Error('ROOTLESS_DOCKER_REQUIRED');
    const network = this.config.proxyNetwork;
    if (network && inspect('network', 'inspect', '--format', '{{.Internal}}', network) !== 'true')
      throw Error('PROXY_NETWORK_REQUIRED');
    // Keep the namespace offline. Each mounted socket has exactly one fixed destination.
    const relays: Server[] = [];
    const shell = '/opt/dsh/node_modules/@deepseek-ai/dsh-bash-local/lib/index.js';
    return launcher('linux-container', shell, (_patch, dir) => {
      const forwards = endpoints(spec).map(({ host, port }, index) => {
        const path = join(dir, 'relay-' + index);
        const relay = createServer(client => {
          const peer = connect(port, host === 'localhost' ? '127.0.0.1' : host);
          peer.on('error', () => client.destroy());
          client.on('error', () => peer.destroy());
          client.pipe(peer).pipe(client);
        });
        relays.push(relay);
        relay.on('error', () => relay.close());
        relay.listen(path);
        return { path, port };
      });
      const args = buildLinuxContainerArgs({ ...spec, readonlyPaths: [...spec.readonlyPaths, dir] }, this.config);
      if (forwards.length) {
        const entry = join(dir, 'entry.mjs');
        writeFileSync(entry, [
          "import { createServer, connect } from 'node:net';",
          "import { spawn } from 'node:child_process';",
          'for (const { path, port } of ' + JSON.stringify(forwards) + ') {',
          '  await new Promise(resolve => createServer(client => {',
          '    const peer = connect(path);',
          '    peer.on("error", () => client.destroy());',
          '    client.on("error", () => peer.destroy());',
          '    client.pipe(peer).pipe(client);',
          '  }).listen(port, "127.0.0.1", resolve));',
          '}',
          'spawn("dsh", process.argv.slice(2), { stdio: "inherit" }).on("exit", code => process.exit(code ?? 1));',
        ].join('\n'), { mode: 0o400 });
        args.splice(-3, 3, '--entrypoint', 'node', args.at(-1)!, entry);
      }
      return [bin, '--host', socket, ...args];
    }, () => relays.forEach(server => server.close()));
  }
}
